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

type AudioStatus = "idle" | "loading" | "playing" | "paused" | "ended" | "blocked" | "error";
type AudioSnapshot = { owner: string | null; clip: AudioClip | null; status: AudioStatus; muted: boolean };

export const initialAudio: AudioSnapshot = { owner: null, clip: null, status: "idle", muted: false };
export const isAudioPlaying = (status: AudioStatus) => status === "loading" || status === "playing";

const muteKey = "albumlog_audio_muted";
const volume = 0.65;
const fadeMs = 250;

export function createSiteAudio() {
  let snapshot = initialAudio;
  let audio: HTMLAudioElement | null = null;
  let queue: readonly AudioClip[] = [];
  let playbackAttempt = 0;
  let frame = 0;
  const listeners = new Set<() => void>();

  function update(fields: Partial<AudioSnapshot>) {
    snapshot = { ...snapshot, ...fields };
    for (const listener of listeners) listener();
  }

  function cancelFade() {
    if (!frame) return;
    cancelAnimationFrame(frame);
    frame = 0;
  }

  function clear(owner: string | null) {
    playbackAttempt++;
    cancelFade();
    if (audio) {
      audio.pause();
      if (audio.hasAttribute("src")) {
        audio.removeAttribute("src");
        audio.load();
      }
    }
    queue = [];
    update({ owner, clip: null, status: "idle" });
  }

  function claim(owner: string) {
    if (snapshot.owner !== owner) clear(owner);
  }

  function play(owner: string, clip: AudioClip, playlist: readonly AudioClip[] = []) {
    const element = audio;
    if (!element) return;
    claim(owner);
    queue = playlist;
    if (element.getAttribute("src") !== clip.url || element.error) element.src = clip.url;
    else if (element.ended || snapshot.clip?.id !== clip.id) element.currentTime = 0;
    if (snapshot.clip?.id === clip.id && snapshot.clip.url === clip.url && !element.paused && isAudioPlaying(snapshot.status)) return;

    cancelFade();
    const attempt = ++playbackAttempt;
    element.volume = 0;
    update({ clip, status: "loading" });
    void element.play().catch((error: unknown) => {
      if (attempt !== playbackAttempt) return;
      const name = error instanceof DOMException ? error.name : "";
      update({ status: name === "NotAllowedError" ? "blocked" : name === "AbortError" ? "paused" : "error" });
    });
  }

  function attach(element: HTMLAudioElement | null) {
    if (!element) return;
    audio = element;
    try { element.muted = window.localStorage.getItem(muteKey) === "1"; }
    catch { element.muted = snapshot.muted; }
    if (element.muted !== snapshot.muted) update({ muted: element.muted });

    function onPlaying() {
      if (!element || element.paused || !snapshot.clip || snapshot.status === "playing") return;
      update({ status: "playing" });
      cancelFade();
      element.volume = 0;
      const startedAt = performance.now();
      const fade = (now: number) => {
        const progress = Math.max(0, Math.min(1, (now - startedAt) / fadeMs));
        element.volume = volume * progress;
        frame = progress < 1 ? requestAnimationFrame(fade) : 0;
      };
      frame = requestAnimationFrame(fade);
    }

    function onPause() {
      if (element?.paused && !element.ended && isAudioPlaying(snapshot.status)) {
        cancelFade();
        update({ status: "paused" });
      }
    }

    function onEnded() {
      if (!element?.ended || !snapshot.owner || !snapshot.clip || !isAudioPlaying(snapshot.status)) return;
      const next = nextPreview(queue, snapshot.clip.id);
      if (next) play(snapshot.owner, next, queue);
      else {
        cancelFade();
        update({ status: "ended" });
      }
    }

    function onError() {
      if (element?.error && snapshot.clip) {
        cancelFade();
        update({ status: "error" });
      }
    }

    element.addEventListener("playing", onPlaying);
    element.addEventListener("pause", onPause);
    element.addEventListener("ended", onEnded);
    element.addEventListener("error", onError);
    return () => {
      element.removeEventListener("playing", onPlaying);
      element.removeEventListener("pause", onPause);
      element.removeEventListener("ended", onEnded);
      element.removeEventListener("error", onError);
      clear(null);
      audio = null;
    };
  }

  return {
    attach, claim, play,
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    pause(owner: string) {
      if (snapshot.owner !== owner || !isAudioPlaying(snapshot.status)) return;
      playbackAttempt++;
      cancelFade();
      audio?.pause();
      update({ status: "paused" });
    },
    clear(owner: string) {
      if (snapshot.owner === owner && snapshot.clip) clear(owner);
    },
    release(owner: string) {
      if (snapshot.owner === owner) clear(null);
    },
    setMuted(muted: boolean) {
      if (audio) audio.muted = muted;
      if (snapshot.muted !== muted) update({ muted });
      try { window.localStorage.setItem(muteKey, muted ? "1" : "0"); }
      catch { /* Mute still works when storage is blocked. */ }
    },
  };
}
