import { afterEach, describe, expect, it, vi } from "vitest";

import { albumPreviewQueue, createSiteAudio, firstAlbumPreview } from "./site-audio";

function track(id: string, flags = {}) {
  return { id, previewUrl: `https://example.test/${id}.mp3`, highlight: false, spotifyLiked: false, ...flags };
}

class TestAudio extends EventTarget {
  paused = true;
  ended = false;
  error = null;
  currentTime = 0;
  muted = false;
  volume = 1;
  src = "";
  getAttribute = () => this.src || null;
  hasAttribute = () => Boolean(this.src);
  removeAttribute = () => { this.src = ""; };
  load = vi.fn();
  pause = vi.fn(() => { this.paused = true; });
  play = vi.fn(async () => {
    this.paused = false;
    this.ended = false;
  });

  finish() {
    this.paused = true;
    this.ended = true;
    this.dispatchEvent(new Event("ended"));
  }
}

function setup() {
  const items = new Map<string, string>();
  vi.stubGlobal("window", { localStorage: {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => items.set(key, value),
  } });
  const audio = new TestAudio();
  const controller = createSiteAudio();
  controller.attach(audio as unknown as HTMLAudioElement);
  return { audio, controller };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("album preview playback", () => {
  it("picks the first playable highlight, then the first liked track, then the first playable track", () => {
    const first = track("first", { previewUrl: "/api/previews/d36ba941-c2c2-48df-9287-2bb57be2d52d.webm" });
    const liked = track("liked", { spotifyLiked: true });
    const highlight = track("highlight", { highlight: true });
    const invalid = track("invalid", { highlight: true, spotifyLiked: true, previewUrl: "javascript:alert(1)" });
    const missing = track("missing", { spotifyLiked: true, previewUrl: null });
    expect(firstAlbumPreview(albumPreviewQueue([invalid, first, liked, highlight, track("other", { highlight: true })]))?.id)
      .toBe("highlight");
    expect(firstAlbumPreview(albumPreviewQueue([invalid, first, missing, liked, track("other", { spotifyLiked: true })]))?.id)
      .toBe("liked");
    expect(firstAlbumPreview(albumPreviewQueue([missing, first, track("other")]))?.id).toBe("first");
    expect(firstAlbumPreview(albumPreviewQueue([invalid, missing]))).toBeUndefined();
  });

  it("advances in tracklist order and wraps, skipping unavailable previews", () => {
    const { audio, controller } = setup();
    const queue = albumPreviewQueue([track("first"), track("missing", { previewUrl: null }), track("second"), track("third")]);
    controller.play("album", queue[1], queue);
    for (const expected of ["third", "first", "second"]) {
      audio.finish();
      expect(controller.getSnapshot().clip?.id).toBe(expected);
      expect(audio.src).toBe(`https://example.test/${expected}.mp3`);
    }
    controller.release("album");
    expect(audio.paused).toBe(true);
    expect(audio.src).toBe("");
  });

  it("mutes without pausing or seeking, advances muted, and remembers mute for the next visit", () => {
    const { audio, controller } = setup();
    const queue = albumPreviewQueue([track("first"), track("second")]);
    expect(audio.muted).toBe(false);
    controller.play("album", queue[0], queue);
    audio.pause.mockClear();
    audio.currentTime = 12;

    controller.setMuted(true);
    expect(audio.muted).toBe(true);
    expect(audio.paused).toBe(false);
    expect(audio.currentTime).toBe(12);
    expect(audio.pause).not.toHaveBeenCalled();
    audio.finish();
    expect(controller.getSnapshot().clip?.id).toBe("second");
    expect(audio.muted).toBe(true);
    controller.setMuted(false);
    expect(audio.paused).toBe(false);
    expect(audio.pause).not.toHaveBeenCalled();

    controller.setMuted(true);
    const nextVisit = new TestAudio();
    createSiteAudio().attach(nextVisit as unknown as HTMLAudioElement);
    expect(nextVisit.muted).toBe(true);
  });

  it("lets a new player take over and keeps stale releases from stopping it", () => {
    const { audio, controller } = setup();
    const [first, second] = albumPreviewQueue([track("first"), track("second")]);
    controller.play("live", first);
    audio.pause.mockClear();
    controller.play("recap", second);
    expect(audio.pause).toHaveBeenCalledOnce();
    controller.release("live");
    expect(audio.paused).toBe(false);
    expect(controller.getSnapshot()).toMatchObject({ owner: "recap", clip: second });
  });

  it("fades in over 250 ms after the preview starts playing", () => {
    const { audio, controller } = setup();
    const [clip] = albumPreviewQueue([track("first")]);
    const requestFrame = vi.fn<(callback: FrameRequestCallback) => number>(() => 1);
    vi.stubGlobal("requestAnimationFrame", requestFrame);
    vi.spyOn(performance, "now").mockReturnValue(1000);

    controller.play("album", clip);
    expect(audio.volume).toBe(0);
    expect(requestFrame).not.toHaveBeenCalled();
    audio.dispatchEvent(new Event("playing"));
    requestFrame.mock.lastCall?.[0](1125);
    expect(audio.volume).toBeCloseTo(0.325);
    requestFrame.mock.lastCall?.[0](1250);
    expect(audio.volume).toBe(0.65);
  });

  it("keeps a blocked preview ready for a click", async () => {
    const { audio, controller } = setup();
    const [first] = albumPreviewQueue([track("first")]);
    audio.play.mockRejectedValueOnce(new DOMException("Autoplay blocked", "NotAllowedError"));
    controller.play("album", first);
    await Promise.resolve();
    expect(controller.getSnapshot()).toMatchObject({ clip: first, status: "blocked" });
    controller.play("album", first);
    expect(audio.paused).toBe(false);
  });
});
