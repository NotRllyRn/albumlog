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
type AudioSnapshot = { owner: string | null; clip: AudioClip | null; status: AudioStatus; muted: boolean; playbackRate: number };

export const initialAudio: AudioSnapshot = { owner: null, clip: null, status: "idle", muted: false, playbackRate: 1 };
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
  let volumeMutable = true;
  let activeIndex: 0 | 1 = 0;
  let queue: readonly AudioClip[] = [];
  let playbackAttempt = 0;
  let frame = 0;
  let fadingOutOwner: string | null = null;
  let fadingOutKeepOwner = false;
  let pendingCrossfade: { outgoing: HTMLAudioElement | null; durationMs: number } | null = null;
  let preloadedNextUrl: string | null = null;
  const listeners = new Set<() => void>();

  const activeDeck = () => decks[activeIndex];
  const standbyDeck = () => (volumeMutable ? decks[activeIndex === 0 ? 1 : 0] : null);

  function detectVolumeSupport(deck: HTMLAudioElement) {
    const prev = deck.volume;
    const probe = prev > 0.5 ? 0.25 : 0.75;
    try {
      deck.volume = probe;
      const supported = Math.abs(deck.volume - probe) < 0.05;
      deck.volume = prev;
      return supported;
    } catch {
      return false;
    }
  }

  function update(fields: Partial<AudioSnapshot>) {
    snapshot = { ...snapshot, ...fields };
    for (const listener of listeners) listener();
  }

  function cancelFade() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    fadingOutOwner = null;
    fadingOutKeepOwner = false;
    pendingCrossfade = null;
  }

  function ramp(durationMs: number, mix: (progress: number) => void, finished: () => void) {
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
    element.pause();
    element.volume = 0;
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
    cancelFade();
    preloadedNextUrl = null;
    stopElement(decks[0], !volumeMutable);
    stopElement(decks[1], !volumeMutable);
    applyDeckRate(decks[0], 1);
    applyDeckRate(decks[1], 1);
    activeIndex = 0;
    queue = [];
    update({ owner, clip: null, status: "idle", playbackRate: 1 });
  }

  function claim(owner: string) {
    if (snapshot.owner !== owner) clear(owner);
  }

  function unlockDecks(owner: string) {
    clear(owner);
    const targets = volumeMutable ? decks : [decks[0]];
    for (const deck of targets) {
      if (!deck) continue;
      deck.volume = 0;
      deck.src = silence;
      void deck.play().then(() => {
        // A ticket can start its first real track before either prime promise settles.
        if (deck.getAttribute("src") === silence) {
          deck.pause();
          if (volumeMutable) deck.removeAttribute("src");
          applyPreload();
        }
      }, () => { /* The actual clip reports a blocked attempt through the normal controls. */ });
    }
  }

  function fail(status: "blocked" | "paused" | "error") {
    playbackAttempt++;
    stopElement(pendingCrossfade?.outgoing ?? null);
    cancelFade();
    update({ status });
    activeDeck()?.pause();
  }

  function startPlayback(
    owner: string,
    clip: AudioClip,
    playlist: readonly AudioClip[],
    durationMs: number,
    preloadUrl?: string | null,
    startTime?: number,
  ) {
    claim(owner);
    const current = activeDeck();
    if (!current) return;
    queue = playlist;
    preloadedNextUrl = preloadUrl === undefined ? nextPreview(queue, clip.id)?.url ?? null : preloadUrl;

    const sameClip = snapshot.clip?.id === clip.id && snapshot.clip.url === clip.url;
    if (sameClip && isAudioPlaying(snapshot.status) && !current.ended && !fadingOutOwner) {
      applyPreload();
      return;
    }

    // On a quick third selection, keep the louder of the two live records underneath it.
    // Ease the quieter deck down before reusing it. Neither gain jumps when the old fade is interrupted.
    const other = standbyDeck();
    const otherIsUnlocking = other?.getAttribute("src") === silence;
    const mix = durationMs > 0 && snapshot.clip && !sameClip && other && !otherIsUnlocking && (!current.paused || current.ended || pendingCrossfade);
    const keepOther = mix && !other.paused && other.getAttribute("src") !== clip.url
      && (current.paused || other.volume > current.volume);
    const outgoing = mix ? (keepOther ? other : current) : null;
    const target = mix && !keepOther ? other : current;
    const attempt = ++playbackAttempt;
    cancelFade();
    if (target !== current) activeIndex = activeIndex === 0 ? 1 : 0;
    if (!mix && other && !other.paused && !otherIsUnlocking) stopElement(other);

    pendingCrossfade = { outgoing, durationMs: mix ? durationMs : defaultFadeMs };
    update({ clip, status: "loading" });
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
      const changing = target.getAttribute("src") !== clip.url || target.error;
      if (changing) {
        target.volume = 0;
        target.src = clip.url;
        if (seekTarget !== null) {
          target.addEventListener("loadedmetadata", () => applySeek(true), { once: true });
        }
      } else if (target.ended || (target.paused && !sameClip)) {
        target.currentTime = seekTarget ?? 0;
      } else if (seekTarget !== null && target.paused) {
        applySeek(false);
      }
      if (target.paused) target.volume = 0;
      target.muted = snapshot.muted;
      applyDeckRate(target, snapshot.playbackRate);
      // A quick reversal can select a deck that is already playing this URL.
      if (!changing && !target.paused && !target.ended) beginFade(target);
      else void target.play().catch((error: unknown) => {
        if (attempt !== playbackAttempt) return;
        const name = error instanceof DOMException ? error.name : "";
        fail(name === "NotAllowedError" ? "blocked" : name === "AbortError" ? "paused" : "error");
      });
    };

    if (volumeMutable && outgoing && !target.paused && target.volume > 0 && target.getAttribute("src") !== clip.url) {
      const retireGain = target.volume;
      const keepGain = outgoing.volume;
      ramp(70, (progress) => {
        target.volume = retireGain * Math.cos(progress * halfPi);
        outgoing.volume = Math.min(targetVolume, Math.hypot(keepGain, retireGain * Math.sin(progress * halfPi)));
      }, start);
    } else start();
  }

  function beginFade(element: HTMLAudioElement) {
    const fade = pendingCrossfade;
    if (!fade || frame || snapshot.status !== "loading" || element.paused) return;
    update({ status: "playing" });
    const { outgoing, durationMs } = fade;
    if (!volumeMutable) {
      stopElement(outgoing, true);
      pendingCrossfade = null;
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
    options?: { durationMs?: number; preloadUrl?: string | null; playlist?: readonly AudioClip[]; startTime?: number; startTimeSec?: number },
  ) {
    startPlayback(
      owner,
      clip,
      options?.playlist ?? [],
      options?.durationMs ?? defaultCrossfadeMs,
      options?.preloadUrl,
      options?.startTime ?? options?.startTimeSec,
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

  function pause(owner: string, fadeMs = 0) {
    if (snapshot.owner !== owner || !isAudioPlaying(snapshot.status)) return;
    playbackAttempt++;
    cancelFade();
    const playing = volumeMutable && fadeMs > 0
      ? decks.flatMap((deck) => (deck && !deck.paused && deck.getAttribute("src") !== silence ? [{ deck, volume: deck.volume }] : []))
      : [];
    update({ status: "paused" });
    if (playing.length) {
      ramp(fadeMs, (progress) => {
        for (const { deck, volume } of playing) deck.volume = volume * Math.cos(progress * halfPi);
      }, () => {
        for (const { deck } of playing) {
          deck.pause();
          deck.volume = 0;
        }
        applyPreload();
      });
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
    const keepOwner = Boolean(options?.keepOwner);
    const playing = decks.flatMap(deck => deck && !deck.paused ? [{ deck, volume: deck.volume }] : []);
    if (!playing.length || !volumeMutable || durationMs <= 0) { clear(keepOwner ? owner : null); return; }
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
      if (isCurrent()) beginFade(deck);
    }
    function onPause() {
      if (isCurrent() && snapshot.status === "playing" && deck.paused && !deck.ended && snapshot.owner) pause(snapshot.owner);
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

    deck.addEventListener("playing", onPlaying);
    deck.addEventListener("pause", onPause);
    deck.addEventListener("ended", advance);
    deck.addEventListener("timeupdate", onTimeUpdate);
    deck.addEventListener("error", onError);
    return () => {
      deck.removeEventListener("playing", onPlaying);
      deck.removeEventListener("pause", onPause);
      deck.removeEventListener("ended", advance);
      deck.removeEventListener("timeupdate", onTimeUpdate);
      deck.removeEventListener("error", onError);
      if (slot === 0) clear(null);
      else stopElement(deck);
      decks[slot] = null;
    };
  }

  function release(owner: string) {
    if (snapshot.owner !== owner) return;
    if (fadingOutOwner === owner) {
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
