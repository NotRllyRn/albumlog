import { playablePreviewUrl } from "@/lib/preview-url";

export type AudioClip = { id: string; url: string };
type PreviewTrack = { id: string; previewUrl: string | null; highlight: boolean; spotifyLiked: boolean };

export function albumPreviewQueue(tracks: readonly PreviewTrack[]) {
  return tracks.flatMap(({ id, previewUrl, highlight, spotifyLiked }) => {
    const url = playablePreviewUrl(previewUrl);
    return url ? [{ id, url, highlight, spotifyLiked }] : [];
  });
}

export function firstAlbumPreview(queue: ReturnType<typeof albumPreviewQueue>) {
  return queue.find((track) => track.highlight) ?? queue.find((track) => track.spotifyLiked) ?? queue[0];
}

function nextPreview(queue: readonly AudioClip[], id: string) {
  return queue[queue.findIndex((clip) => clip.id === id) + 1] ?? queue[0];
}

export type AudioStatus = "idle" | "loading" | "playing" | "paused" | "ended" | "blocked" | "error";
type AudioSnapshot = {
  owner: string | null;
  clip: AudioClip | null;
  status: AudioStatus;
  errorKind?: "media" | "timeout" | null;
  muted: boolean;
  playbackRate: number;
};

export const initialAudio: AudioSnapshot = { owner: null, clip: null, status: "idle", errorKind: null, muted: false, playbackRate: 1 };
export const isAudioPlaying = (status: AudioStatus) => status === "loading" || status === "playing";
export const rpm45Ratio = 45 / (33 + 1 / 3);

const muteKey = "albumlog_audio_muted";
const targetVolume = 0.65;
const defaultFadeMs = 250;
const defaultCrossfadeMs = 700;
const halfPi = Math.PI / 2;

// Eight milliseconds of silent PCM. Both play() calls must start inside the entry gesture.
const silence = "data:audio/wav;base64,UklGRmQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YUAAAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICA";

export function createSiteAudio() {
  let snapshot = initialAudio;
  const decks: [HTMLAudioElement | null, HTMLAudioElement | null] = [null, null];
  const unlockedDecks = new WeakSet<HTMLAudioElement>();
  const blockedDecks = new WeakSet<HTMLAudioElement>();
  const playingDecks = new WeakSet<HTMLAudioElement>();
  const lastProgressByDeck = new WeakMap<HTMLAudioElement, number>();
  let volumeMutable = true;
  let activeIndex: 0 | 1 = 0;
  let queue: readonly AudioClip[] = [];
  let playbackAttempt = 0;
  let frame = 0;
  let fadingOutOwner: string | null = null;
  let fadingOutKeepOwner = false;
  let nativeInterrupted = false;
  let retriedInterruptUrl: string | null = null;
  let pendingPauseDecks: HTMLAudioElement[] = [];
  let pendingMetadataCleanup: (() => void) | null = null;
  let pendingStart: (() => void) | null = null;
  let loadingTimer: ReturnType<typeof setTimeout> | null = null;
  let nativePauseRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingCrossfade: { outgoing: HTMLAudioElement | null; durationMs: number } | null = null;
  let preloadedNextUrl: string | null = null;
  const listeners = new Set<() => void>();

  const activeDeck = () => decks[activeIndex];
  const standbyDeck = () => (volumeMutable ? decks[activeIndex === 0 ? 1 : 0] : null);
  let volumeProbeTimer: ReturnType<typeof setTimeout> | null = null;

  function isIosWebKit() {
    if (typeof navigator === "undefined") return false;
    const ua = navigator.userAgent || "";
    const platform = navigator.platform || "";
    return /iPhone|iPad|iPod/i.test(ua) || (platform === "MacIntel" && (navigator.maxTouchPoints ?? 0) > 1);
  }

  function downgradeToSingleDeck() {
    if (!volumeMutable) return;
    volumeMutable = false;
    const other = decks[activeIndex === 0 ? 1 : 0];
    if (other) {
      other.pause();
    }
    if (activeIndex === 1 && decks[0]) {
      // Keep the currently playing deck as slot 0 so activeDeck() never hops.
      const prev0 = decks[0];
      decks[0] = decks[1];
      decks[1] = prev0;
      activeIndex = 0;
    }
  }

  function detectVolumeSupport(deck: HTMLAudioElement) {
    if (isIosWebKit()) return false;
    const prev = deck.volume;
    const probe = prev > 0.5 ? 0.25 : 0.75;
    try {
      deck.volume = probe;
      const supported = Math.abs(deck.volume - probe) < 0.05;
      if (!supported) {
        deck.volume = prev;
        return false;
      }
      // iOS WebKit can report the written value synchronously and revert on the next task.
      if (typeof setTimeout === "function") {
        if (volumeProbeTimer) clearTimeout(volumeProbeTimer);
        volumeProbeTimer = setTimeout(() => {
          volumeProbeTimer = null;
          if (!deck.paused || deck.hasAttribute("src")) return;
          const reverted = Math.abs(deck.volume - probe) >= 0.05;
          deck.volume = prev;
          if (reverted) downgradeToSingleDeck();
        }, 0);
      } else {
        deck.volume = prev;
      }
      return true;
    } catch {
      return false;
    }
  }

  function update(fields: Partial<AudioSnapshot>) {
    snapshot = { ...snapshot, ...fields };
    for (const listener of listeners) listener();
  }

  function clearMetadataListener() {
    pendingMetadataCleanup?.();
    pendingMetadataCleanup = null;
  }

  function clearLoadingTimer() {
    if (loadingTimer) {
      clearTimeout(loadingTimer);
      loadingTimer = null;
    }
  }

  function clearNativePauseRetry() {
    if (nativePauseRetryTimer) {
      clearTimeout(nativePauseRetryTimer);
      nativePauseRetryTimer = null;
    }
  }

  function finishPendingPause() {
    if (!pendingPauseDecks.length) return;
    const toPause = pendingPauseDecks;
    pendingPauseDecks = [];
    for (const deck of toPause) {
      deck.pause();
      if (volumeMutable) deck.volume = 0;
    }
    applyPreload();
  }

  function cancelFade() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    fadingOutOwner = null;
    fadingOutKeepOwner = false;
    pendingPauseDecks = [];
    pendingStart = null;
    pendingCrossfade = null;
  }

  function ramp(durationMs: number, mix: (progress: number) => void, finished: () => void) {
    if (typeof requestAnimationFrame !== "function") {
      mix(1);
      finished();
      return;
    }
    const start = performance.now();
    const step = (now: number) => {
      const progress = Math.max(0, Math.min(1, (now - start) / durationMs));
      mix(progress);
      if (progress < 1) frame = requestAnimationFrame(step);
      else {
        frame = 0;
        finished();
      }
    };
    frame = requestAnimationFrame(step);
  }

  function stopElement(element: HTMLAudioElement | null, keepUnlock = false) {
    if (!element) return;
    playingDecks.delete(element);
    element.pause();
    if (volumeMutable) element.volume = 0;
    if (!keepUnlock && element.hasAttribute("src")) {
      element.removeAttribute("src");
      element.load();
    }
  }

  function applyPreload() {
    const standby = standbyDeck();
    if (!standby?.paused || frame || pendingCrossfade || !preloadedNextUrl) return;
    if (preloadedNextUrl === activeDeck()?.getAttribute("src")) return;
    if (standby.getAttribute("src") !== preloadedNextUrl) {
      standby.preload = "auto";
      standby.src = preloadedNextUrl;
      standby.load();
    }
  }

  function applyDeckRate(deck: HTMLAudioElement | null, rate: number) {
    if (!deck) return;
    deck.playbackRate = rate;
    const preserve = rate === 1;
    const pitchDeck = deck as HTMLAudioElement & { preservesPitch?: boolean; webkitPreservesPitch?: boolean };
    if ("preservesPitch" in pitchDeck) pitchDeck.preservesPitch = preserve;
    if ("webkitPreservesPitch" in pitchDeck) pitchDeck.webkitPreservesPitch = preserve;
  }

  function clear(owner: string | null) {
    playbackAttempt++;
    nativeInterrupted = false;
    retriedInterruptUrl = null;
    clearLoadingTimer();
    clearNativePauseRetry();
    clearMetadataListener();
    cancelFade();
    preloadedNextUrl = null;
    stopElement(decks[0], !volumeMutable);
    stopElement(decks[1], !volumeMutable);
    applyDeckRate(decks[0], 1);
    applyDeckRate(decks[1], 1);
    activeIndex = 0;
    queue = [];
    update({ owner, clip: null, status: "idle", errorKind: null, playbackRate: 1 });
  }

  function claim(owner: string) {
    if (snapshot.owner !== owner) clear(owner);
  }

  function unlockDecks(owner: string) {
    clear(owner);
    const targets = volumeMutable ? decks : [decks[0]];
    for (const deck of targets) {
      if (!deck) continue;
      if (volumeMutable) deck.volume = 0;
      deck.src = silence;
      void deck.play().then(() => {
        unlockedDecks.add(deck);
        blockedDecks.delete(deck);
        // A ticket can start its first real track before either prime promise settles.
        if (deck.getAttribute("src") === silence) {
          deck.pause();
          if (volumeMutable) deck.removeAttribute("src");
          applyPreload();
        }
      }, () => {
        blockedDecks.add(deck);
      });
    }
  }

  function fail(status: "blocked" | "paused" | "error", errorKind: "media" | "timeout" | null = null, keepNativeInterrupt = false) {
    playbackAttempt++;
    if (!keepNativeInterrupt) nativeInterrupted = false;
    clearLoadingTimer();
    clearNativePauseRetry();
    clearMetadataListener();
    cancelFade();
    stopElement(decks[0], !volumeMutable);
    stopElement(decks[1], !volumeMutable);
    update({ status, errorKind: status === "error" ? (errorKind ?? "media") : null });
  }

  function startPlayback(
    owner: string,
    clip: AudioClip,
    playlist: readonly AudioClip[],
    durationMs: number,
    preloadUrl?: string | null,
    startTime?: number,
    unlockStandby = false,
    immediate = false,
    forceReload = false,
  ) {
    nativeInterrupted = false;
    clearNativePauseRetry();
    claim(owner);
    const current = activeDeck();
    if (!current) return;
    queue = playlist;
    preloadedNextUrl = preloadUrl === undefined ? nextPreview(queue, clip.id)?.url ?? null : preloadUrl;

    const sameClip = snapshot.clip?.id === clip.id && snapshot.clip.url === clip.url;
    const hadError = sameClip && snapshot.status === "error";
    if (
      sameClip
      && !forceReload
      && !fadingOutOwner
      && (
        (pendingStart && snapshot.status === "loading")
        || (isAudioPlaying(snapshot.status) && current.getAttribute("src") === clip.url && !current.paused && !current.ended)
      )
    ) {
      applyPreload();
      return;
    }

    // On a quick third selection, keep the louder of the two live records underneath it.
    // Ease the quieter deck down before reusing it. Neither gain jumps when the old fade is interrupted.
    const other = standbyDeck();
    const otherIsUnlocking = other?.getAttribute("src") === silence;
    const otherBlockedForAuto = !immediate && Boolean(other && blockedDecks.has(other));
    const mix = durationMs > 0 && snapshot.clip && !sameClip && other && !otherIsUnlocking && !otherBlockedForAuto
      && (!current.paused || current.ended || pendingCrossfade);
    const keepOther = mix && !other.paused && other.getAttribute("src") !== clip.url
      && (current.paused || other.volume > current.volume);
    const outgoing = mix ? (keepOther ? other : current) : null;
    const target = mix && !keepOther ? other : current;
    const attempt = ++playbackAttempt;
    cancelFade();
    if (target !== current) activeIndex = activeIndex === 0 ? 1 : 0;
    if (!mix && other && !other.paused && !otherIsUnlocking) stopElement(other);

    // On dual-deck browsers (e.g. desktop Safari), prime the standby deck inside the entry gesture
    // so subsequent automatic crossfades are never blocked by per-element autoplay policy.
    if (unlockStandby && volumeMutable) {
      const standby = standbyDeck();
      if (standby && standby !== target && standby.paused && standby.getAttribute("src") !== silence) {
        standby.volume = 0;
        standby.src = silence;
        void standby.play().then(() => {
          unlockedDecks.add(standby);
          blockedDecks.delete(standby);
          if (standby.getAttribute("src") === silence) {
            standby.pause();
            standby.removeAttribute("src");
            applyPreload();
          }
        }, () => {
          blockedDecks.add(standby);
        });
      }
    }

    pendingCrossfade = { outgoing, durationMs: mix ? durationMs : defaultFadeMs };
    update({ clip, status: "loading", errorKind: null });
    const seekTarget = startTime !== undefined && Number.isFinite(startTime) && startTime > 0 ? startTime : null;
    const applySeek = (onlyIfAtStart: boolean) => {
      if (attempt !== playbackAttempt || seekTarget === null) return;
      const clamped = Number.isFinite(target.duration) && target.duration > 0
        ? Math.min(seekTarget, Math.max(0, target.duration - 0.25))
        : seekTarget;
      if (onlyIfAtStart && target.currentTime >= 0.5) return;
      if (Math.abs(target.currentTime - clamped) > 0.05) {
        try { target.currentTime = clamped; } catch { /* wait for loadedmetadata */ }
      }
    };
    const start = () => {
      pendingStart = null;
      clearMetadataListener();
      const changing = target.getAttribute("src") !== clip.url || Boolean(target.error) || forceReload || hadError;
      if (changing) {
        playingDecks.delete(target);
        lastProgressByDeck.delete(target);
        if (volumeMutable) target.volume = 0;
        target.src = clip.url;
        if (seekTarget !== null) {
          const onLoadedMetadata = () => {
            if (pendingMetadataCleanup === cleanup) pendingMetadataCleanup = null;
            applySeek(true);
          };
          const cleanup = () => target.removeEventListener("loadedmetadata", onLoadedMetadata);
          target.addEventListener("loadedmetadata", onLoadedMetadata, { once: true });
          pendingMetadataCleanup = cleanup;
        }
      } else if (target.ended || (target.paused && !sameClip)) {
        target.currentTime = seekTarget ?? 0;
      } else if (seekTarget !== null && target.paused) {
        applySeek(false);
      }
      if (volumeMutable && target.paused) target.volume = 0;
      target.muted = snapshot.muted;
      applyDeckRate(target, snapshot.playbackRate);
      // A quick reversal can select a deck that is already audibly playing this URL.
      if (!changing && !target.paused && !target.ended && playingDecks.has(target)) beginFade(target);
      else {
        clearLoadingTimer();
        if (typeof setTimeout === "function") {
          loadingTimer = setTimeout(() => {
            loadingTimer = null;
            if (attempt === playbackAttempt && snapshot.status === "loading") fail("error", "timeout");
          }, 4_000);
        }
        const handleInterrupted = () => {
          const isVisible = typeof document !== "undefined" && document.visibilityState === "visible";
          if (isVisible && retriedInterruptUrl !== clip.url) {
            retriedInterruptUrl = clip.url;
            startPlayback(owner, clip, playlist, 0, preloadUrl, seekTarget ?? undefined);
            return;
          }
          nativeInterrupted = true;
          fail("paused", null, true);
        };
        void target.play().then(() => {
          unlockedDecks.add(target);
          blockedDecks.delete(target);
          if (attempt !== playbackAttempt) return;
          if (target.paused) handleInterrupted();
          else beginFade(target);
        }, (error: unknown) => {
          if (attempt !== playbackAttempt) return;
          const name = error instanceof DOMException ? error.name : "";
          if (name === "NotAllowedError") blockedDecks.add(target);
          // If the standby deck was rejected by per-element autoplay policy while the outgoing deck is already
          // unlocked, fall back once to the unlocked outgoing deck instead of silencing all later chapters.
          if (name === "NotAllowedError" && outgoing && outgoing !== target && unlockedDecks.has(outgoing)) {
            clearMetadataListener();
            stopElement(target, !volumeMutable);
            activeIndex = outgoing === decks[0] ? 0 : 1;
            pendingCrossfade = { outgoing: null, durationMs: defaultFadeMs };
            outgoing.src = clip.url;
            if (seekTarget !== null) {
              const onLoadedMetadata = () => {
                if (pendingMetadataCleanup === cleanup) pendingMetadataCleanup = null;
                if (attempt !== playbackAttempt) return;
                const clamped = Number.isFinite(outgoing.duration) && outgoing.duration > 0
                  ? Math.min(seekTarget, Math.max(0, outgoing.duration - 0.25))
                  : seekTarget;
                if (outgoing.currentTime < 0.5 && Math.abs(outgoing.currentTime - clamped) > 0.05) {
                  try { outgoing.currentTime = clamped; } catch { /* ignore */ }
                }
              };
              const cleanup = () => outgoing.removeEventListener("loadedmetadata", onLoadedMetadata);
              outgoing.addEventListener("loadedmetadata", onLoadedMetadata, { once: true });
              pendingMetadataCleanup = cleanup;
            }
            if (volumeMutable) outgoing.volume = 0;
            outgoing.muted = snapshot.muted;
            applyDeckRate(outgoing, snapshot.playbackRate);
            void outgoing.play().then(() => {
              unlockedDecks.add(outgoing);
              blockedDecks.delete(outgoing);
              if (attempt !== playbackAttempt) return;
              if (outgoing.paused) handleInterrupted();
              else beginFade(outgoing);
            }, (retryErr: unknown) => {
              if (attempt !== playbackAttempt) return;
              const retryName = retryErr instanceof DOMException ? retryErr.name : "";
              if (retryName === "AbortError") handleInterrupted();
              else fail(retryName === "NotAllowedError" ? "blocked" : "error");
            });
            return;
          }
          if (name === "AbortError") handleInterrupted();
          else fail(name === "NotAllowedError" ? "blocked" : "error");
        });
      }
    };

    const needsGestureStart = immediate && !unlockedDecks.has(target);
    if (!needsGestureStart && volumeMutable && outgoing && !target.paused && target.volume > 0 && target.getAttribute("src") !== clip.url) {
      const retireGain = target.volume;
      const keepGain = outgoing.volume;
      pendingStart = start;
      ramp(70, (progress) => {
        target.volume = retireGain * Math.cos(progress * halfPi);
        outgoing.volume = Math.min(targetVolume, Math.hypot(keepGain, retireGain * Math.sin(progress * halfPi)));
      }, start);
    } else start();
  }

  function beginFade(element: HTMLAudioElement) {
    const fade = pendingCrossfade;
    if (!fade || frame || snapshot.status !== "loading" || element.paused) return;
    clearLoadingTimer();
    update({ status: "playing" });
    const { outgoing, durationMs } = fade;
    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    if (!volumeMutable || hidden) {
      if (volumeMutable) element.volume = targetVolume;
      stopElement(outgoing, !volumeMutable);
      pendingCrossfade = null;
      if (volumeMutable) applyPreload();
      return;
    }
    const outgoingStart = outgoing?.volume ?? 0;
    const incomingStart = element.volume;
    ramp(durationMs, (progress) => {
      if (outgoing) {
        const angle = progress * halfPi;
        element.volume = Math.hypot(incomingStart * Math.cos(angle), targetVolume * Math.sin(angle));
        outgoing.volume = outgoingStart * Math.cos(angle);
      } else element.volume = incomingStart + (targetVolume - incomingStart) * progress;
    }, () => {
      element.volume = targetVolume;
      stopElement(outgoing);
      pendingCrossfade = null;
      applyPreload();
    });
  }

  function play(owner: string, clip: AudioClip, playlist: readonly AudioClip[] = []) {
    startPlayback(owner, clip, playlist, 0);
  }

  function crossfade(
    owner: string,
    clip: AudioClip,
    options?: {
      durationMs?: number;
      preloadUrl?: string | null;
      playlist?: readonly AudioClip[];
      startTime?: number;
      startTimeSec?: number;
      unlockStandby?: boolean;
      immediate?: boolean;
      forceReload?: boolean;
    },
  ) {
    startPlayback(
      owner,
      clip,
      options?.playlist ?? [],
      options?.durationMs ?? defaultCrossfadeMs,
      options?.preloadUrl,
      options?.startTime ?? options?.startTimeSec,
      options?.unlockStandby ?? false,
      options?.immediate ?? false,
      options?.forceReload ?? false,
    );
  }

  function adopt(owner: string, clip: AudioClip, playlist: readonly AudioClip[] = []) {
    if (snapshot.owner !== owner || !snapshot.clip || snapshot.clip.url !== clip.url || fadingOutOwner || !isAudioPlaying(snapshot.status)) {
      return false;
    }
    queue = playlist;
    preloadedNextUrl = nextPreview(queue, clip.id)?.url ?? null;
    if (snapshot.clip.id !== clip.id) update({ clip });
    applyPreload();
    return true;
  }

  function getCurrentTime(owner: string) {
    if (snapshot.owner !== owner || !snapshot.clip) return null;
    const deck = activeDeck();
    if (!deck || deck.getAttribute("src") !== snapshot.clip.url) return null;
    return Number.isFinite(deck.currentTime) ? deck.currentTime : null;
  }

  function getPlaybackTiming(owner: string) {
    if (snapshot.owner !== owner || !snapshot.clip) return null;
    const deck = activeDeck();
    if (!deck || deck.getAttribute("src") !== snapshot.clip.url) return null;
    const currentTime = Number.isFinite(deck.currentTime) ? deck.currentTime : 0;
    const duration = Number.isFinite(deck.duration) && deck.duration > 0 ? deck.duration : 0;
    return { currentTime, duration };
  }

  function seek(owner: string, timeSec: number) {
    if (snapshot.owner !== owner || !snapshot.clip || !Number.isFinite(timeSec)) return;
    const deck = activeDeck();
    if (!deck || deck.getAttribute("src") !== snapshot.clip.url) return;
    const max = Number.isFinite(deck.duration) && deck.duration > 0 ? Math.max(0, deck.duration - 0.15) : timeSec;
    const target = Math.max(0, Math.min(timeSec, max));
    try {
      deck.currentTime = target;
    } catch {
      /* ignore seek before metadata */
    }
  }

  function pause(owner: string, fadeMs = 0, isNative = false) {
    if (snapshot.owner !== owner) return;
    if (!isNative) {
      nativeInterrupted = false;
      clearNativePauseRetry();
    }
    if (!isAudioPlaying(snapshot.status)) return;
    playbackAttempt++;
    nativeInterrupted = isNative;
    clearLoadingTimer();
    clearMetadataListener();
    cancelFade();
    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    const playing = volumeMutable && !hidden && fadeMs > 0
      ? decks.flatMap((deck) => (deck && !deck.paused && deck.getAttribute("src") !== silence ? [{ deck, volume: deck.volume }] : []))
      : [];
    update({ status: "paused" });
    if (playing.length) {
      pendingPauseDecks = playing.map(({ deck }) => deck);
      ramp(fadeMs, (progress) => {
        for (const { deck, volume } of playing) deck.volume = volume * Math.cos(progress * halfPi);
      }, finishPendingPause);
      return;
    }
    activeDeck()?.pause();
    standbyDeck()?.pause();
    applyPreload();
  }

  function setPlaybackRate(owner: string, rate: number) {
    if (snapshot.owner !== owner) return;
    const clamped = Math.max(0.5, Math.min(2, Number.isFinite(rate) ? rate : 1));
    applyDeckRate(decks[0], clamped);
    applyDeckRate(decks[1], clamped);
    if (snapshot.playbackRate !== clamped) update({ playbackRate: clamped });
  }

  function fadeOut(owner: string, durationMs = 250, options?: { keepOwner?: boolean }) {
    if (snapshot.owner !== owner) return;
    clearNativePauseRetry();
    const keepOwner = Boolean(options?.keepOwner);
    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    const playing = decks.flatMap(deck => deck && !deck.paused ? [{ deck, volume: deck.volume }] : []);
    if (!playing.length || !volumeMutable || hidden || durationMs <= 0) { clear(keepOwner ? owner : null); return; }
    playbackAttempt++;
    cancelFade();
    fadingOutOwner = owner;
    fadingOutKeepOwner = keepOwner;
    ramp(durationMs, (progress) => {
      for (const { deck, volume } of playing) deck.volume = volume * Math.cos(progress * halfPi);
    }, () => clear(fadingOutKeepOwner ? owner : null));
  }

  function bindDeck(slot: 0 | 1, element: HTMLAudioElement | null) {
    if (!element) return;
    const deck = element;
    decks[slot] = deck;
    if (slot === 0) {
      volumeMutable = detectVolumeSupport(deck);
      try { deck.muted = window.localStorage.getItem(muteKey) === "1"; }
      catch { deck.muted = snapshot.muted; }
      if (deck.muted !== snapshot.muted) update({ muted: deck.muted });
    } else deck.muted = snapshot.muted;

    const isCurrent = () => activeDeck() === deck && snapshot.clip?.url === deck.getAttribute("src") && !fadingOutOwner;
    function onPlaying() {
      playingDecks.add(deck);
      retriedInterruptUrl = null;
      lastProgressByDeck.set(deck, deck.currentTime);
      if (isCurrent()) {
        clearLoadingTimer();
        beginFade(deck);
      }
    }
    function onWaiting() {
      if (!isCurrent() || snapshot.status !== "playing" || deck.paused || typeof setTimeout !== "function") return;
      const attempt = playbackAttempt;
      lastProgressByDeck.set(deck, deck.currentTime);
      clearLoadingTimer();
      loadingTimer = setTimeout(() => {
        loadingTimer = null;
        if (attempt === playbackAttempt && isCurrent() && snapshot.status === "playing") fail("error", "timeout");
      }, 4_000);
    }
    function onPause() {
      playingDecks.delete(deck);
      if (isCurrent() && snapshot.status === "playing" && deck.paused && !deck.ended && snapshot.owner) {
        const interruptedOwner = snapshot.owner;
        const interruptedClip = snapshot.clip;
        pause(interruptedOwner, 0, true);
        const isVisible = typeof document !== "undefined" && document.visibilityState === "visible";
        if (
          isVisible
          && interruptedClip
          && retriedInterruptUrl !== interruptedClip.url
          && typeof setTimeout === "function"
        ) {
          clearNativePauseRetry();
          nativePauseRetryTimer = setTimeout(() => {
            nativePauseRetryTimer = null;
            if (
              nativeInterrupted
              && snapshot.owner === interruptedOwner
              && snapshot.status === "paused"
              && snapshot.clip?.url === interruptedClip.url
              && typeof document !== "undefined"
              && document.visibilityState === "visible"
            ) {
              retriedInterruptUrl = interruptedClip.url;
              nativeInterrupted = false;
              startPlayback(interruptedOwner, interruptedClip, queue, 0, preloadedNextUrl);
            }
          }, 150);
        }
      }
    }
    function advance() {
      if (!isCurrent() || !deck.ended || !snapshot.owner || !snapshot.clip || !isAudioPlaying(snapshot.status)) return;
      const next = nextPreview(queue, snapshot.clip.id);
      if (next) crossfade(snapshot.owner, next, { playlist: queue });
      else {
        stopElement(pendingCrossfade?.outgoing ?? null);
        cancelFade();
        update({ status: "ended" });
      }
    }
    function onTimeUpdate() {
      if (isCurrent() && !deck.paused) {
        const prev = lastProgressByDeck.get(deck) ?? -1;
        if (deck.currentTime > prev + 0.01) {
          lastProgressByDeck.set(deck, deck.currentTime);
          clearLoadingTimer();
        }
      }
      // Overlap while the outgoing track still has samples. 'ended' handles late events and single-deck players.
      if (!standbyDeck() || !isCurrent() || !snapshot.clip || snapshot.status !== "playing" || pendingCrossfade) return;
      const left = (deck.duration - deck.currentTime) * 1000;
      const next = nextPreview(queue, snapshot.clip.id);
      if (next && snapshot.owner && next.url !== snapshot.clip.url && left > 0 && left <= defaultCrossfadeMs) {
        crossfade(snapshot.owner, next, { durationMs: left, playlist: queue });
      }
    }
    function onError() {
      if (isCurrent() && deck.error) fail("error");
    }

    function onVisibilityChange() {
      if (document.visibilityState === "visible") {
        const current = activeDeck();
        const interruptedWhilePlaying = Boolean(
          snapshot.owner && snapshot.clip && snapshot.status === "playing"
          && current && current.paused && !current.ended && current.getAttribute("src") === snapshot.clip.url,
        );
        if (snapshot.owner && snapshot.clip && ((nativeInterrupted && snapshot.status === "paused") || interruptedWhilePlaying)) {
          nativeInterrupted = false;
          startPlayback(snapshot.owner, snapshot.clip, queue, 0, preloadedNextUrl);
        }
        return;
      }
      if (document.visibilityState !== "hidden") return;
      if (fadingOutOwner) {
        clear(fadingOutKeepOwner ? fadingOutOwner : null);
      } else if (pendingPauseDecks.length) {
        const toPause = pendingPauseDecks;
        cancelFade();
        for (const d of toPause) {
          d.pause();
          if (volumeMutable) d.volume = 0;
        }
        applyPreload();
      } else if (pendingStart) {
        const run = pendingStart;
        const fade = pendingCrossfade;
        cancelFade();
        pendingCrossfade = fade;
        run();
      } else if (pendingCrossfade && snapshot.status === "playing") {
        const outgoing = pendingCrossfade.outgoing;
        const incoming = activeDeck();
        cancelFade();
        if (incoming && volumeMutable && !incoming.paused) incoming.volume = targetVolume;
        stopElement(outgoing, !volumeMutable);
        applyPreload();
      }
    }

    deck.addEventListener("playing", onPlaying);
    deck.addEventListener("waiting", onWaiting);
    deck.addEventListener("pause", onPause);
    deck.addEventListener("ended", advance);
    deck.addEventListener("timeupdate", onTimeUpdate);
    deck.addEventListener("error", onError);
    if (slot === 0 && typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    return () => {
      deck.removeEventListener("playing", onPlaying);
      deck.removeEventListener("waiting", onWaiting);
      deck.removeEventListener("pause", onPause);
      deck.removeEventListener("ended", advance);
      deck.removeEventListener("timeupdate", onTimeUpdate);
      deck.removeEventListener("error", onError);
      if (slot === 0 && typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      if (slot === 0 && volumeProbeTimer) {
        clearTimeout(volumeProbeTimer);
        volumeProbeTimer = null;
      }
      if (slot === 0) clear(null);
      else stopElement(deck);
      decks[slot] = null;
    };
  }

  function release(owner: string) {
    if (snapshot.owner !== owner) return;
    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    if (fadingOutOwner === owner && !hidden) {
      fadingOutKeepOwner = false;
      return;
    }
    clear(null);
  }

  return {
    attach: (element: HTMLAudioElement | null) => bindDeck(0, element),
    attachSecondary: (element: HTMLAudioElement | null) => bindDeck(1, element),
    unlockDecks,
    claim,
    play,
    crossfade,
    adopt,
    getCurrentTime,
    getPlaybackTiming,
    seek,
    isFadingOut: (owner?: string) => (owner ? fadingOutOwner === owner : Boolean(fadingOutOwner)),
    pause,
    setPlaybackRate,
    preload(owner: string, url: string | null) {
      if (snapshot.owner !== owner) return;
      preloadedNextUrl = url;
      applyPreload();
    },
    fadeOut,
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    clear(owner: string) {
      if (snapshot.owner === owner && snapshot.clip) clear(owner);
    },
    release,
    setMuted(muted: boolean) {
      for (const deck of decks) if (deck) deck.muted = muted;
      if (snapshot.muted !== muted) update({ muted });
      try { window.localStorage.setItem(muteKey, muted ? "1" : "0"); }
      catch { /* Mute still works when storage is blocked. */ }
    },
  };
}
