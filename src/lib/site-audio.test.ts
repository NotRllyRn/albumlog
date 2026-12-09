import { afterEach, describe, expect, it, vi } from "vitest";

import { albumPreviewQueue, createSiteAudio, firstAlbumPreview } from "./site-audio";

function track(id: string, flags = {}) {
  return { id, previewUrl: `https://example.test/${id}.mp3`, highlight: false, spotifyLiked: false, ...flags };
}

class TestAudio extends EventTarget {
  paused = true;
  ended = false;
  error: MediaError | null = null;
  duration = 30;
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

  it("equal-power crossfades between dual decks, syncs mute, and fades out cleanly", () => {
    const { audio: deckA, controller } = setup();
    const deckB = new TestAudio();
    controller.attachSecondary(deckB as unknown as HTMLAudioElement);
    const [first, second] = albumPreviewQueue([track("first"), track("second")]);
    const requestFrame = vi.fn<(callback: FrameRequestCallback) => number>(() => 1);
    vi.stubGlobal("requestAnimationFrame", requestFrame);
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    vi.spyOn(performance, "now").mockReturnValue(1000);

    controller.crossfade("recap", first, { durationMs: 700, preloadUrl: second.url });
    deckA.dispatchEvent(new Event("playing"));
    requestFrame.mock.lastCall?.[0](1250);
    expect(deckA.volume).toBe(0.65);
    expect(deckB.src).toBe(second.url);

    vi.spyOn(performance, "now").mockReturnValue(2000);
    controller.crossfade("recap", second, { durationMs: 700 });
    expect(deckB.paused).toBe(false);
    expect(deckA.paused).toBe(false);
    deckB.dispatchEvent(new Event("playing"));

    // Midpoint equal-power gain: sin(pi/4) = cos(pi/4) ~= 0.7071
    requestFrame.mock.lastCall?.[0](2350);
    expect(deckB.volume).toBeCloseTo(0.65 * Math.SQRT1_2, 2);
    expect(deckA.volume).toBeCloseTo(0.65 * Math.SQRT1_2, 2);

    controller.setMuted(true);
    expect(deckA.muted).toBe(true);
    expect(deckB.muted).toBe(true);

    requestFrame.mock.lastCall?.[0](2700);
    expect(deckB.volume).toBe(0.65);
    expect(deckA.paused).toBe(true);
    expect(deckA.src).toBe("");

    vi.spyOn(performance, "now").mockReturnValue(3000);
    controller.fadeOut("recap", 300);
    requestFrame.mock.lastCall?.[0](3150);
    expect(deckB.volume).toBeCloseTo(0.65 * Math.SQRT1_2, 2);
    requestFrame.mock.lastCall?.[0](3300);
    expect(deckB.paused).toBe(true);
    expect(controller.getSnapshot().owner).toBeNull();
  });
});

function setupMixer() {
  const { audio: a, controller } = setup();
  const b = new TestAudio();
  controller.attachSecondary(b as unknown as HTMLAudioElement);
  let now = 1000;
  let frameId = 0;
  const pending = new Map<number, FrameRequestCallback>();
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    pending.set(++frameId, cb);
    return frameId;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => pending.delete(id));
  const tick = (ms: number) => {
    now += ms;
    const frames = [...pending.values()];
    pending.clear();
    frames.forEach(cb => cb(now));
  };
  const clips = albumPreviewQueue(["a", "b", "c"].map(id => track(id)));
  const cue = (index: number) => controller.crossfade("room", clips[index], {
    durationMs: 700, preloadUrl: clips[index + 1]?.url,
  });
  const playing = (deck: TestAudio) => deck.dispatchEvent(new Event("playing"));
  return { controller, a, b, clips, cue, playing, tick };
}

describe("listening room mixer", () => {
  it("primes both elements synchronously without changing persisted mute or pausing a newer real clip", async () => {
    const { controller, a, b, clips, cue } = setupMixer();
    controller.setMuted(true);
    controller.unlockDecks("room");
    for (const deck of [a, b]) {
      expect(deck.play).toHaveBeenCalledOnce();
      expect(deck.src).toMatch(/^data:audio\/wav/);
      expect(deck.volume).toBe(0);
    }
    expect(controller.getSnapshot()).toMatchObject({ status: "idle", clip: null, muted: true });
    cue(0);
    await Promise.resolve();
    expect(a.src).toBe(clips[0].url);
    expect(a.paused).toBe(false);
    expect(b.paused).toBe(true);
    expect(a.muted && b.muted).toBe(true);
  });

  it.each([false, true])("retires the outgoing deck on incoming error (fade started: %s)", started => {
    const { controller, a, b, cue, playing, tick } = setupMixer();
    cue(0);
    playing(a);
    tick(250);
    cue(1);
    if (started) { playing(b); tick(200); }
    b.error = { code: 3 } as MediaError;
    b.dispatchEvent(new Event("error"));
    expect(a.paused).toBe(true);
    expect(a.src).toBe("");
    expect(controller.getSnapshot().status).toBe("error");
    tick(1000);
    expect(a.volume).toBe(0);
  });

  it("preserves the standby preload on pause and resumes the active clip in place", () => {
    const { controller, a, b, clips, cue, playing, tick } = setupMixer();
    cue(0);
    playing(a);
    tick(250);
    a.currentTime = 12;
    b.load.mockClear();
    controller.pause("room");
    expect(b.src).toBe(clips[1].url);
    cue(0);
    playing(a);
    tick(250);
    expect(a.currentTime).toBe(12);
    expect(b.load).not.toHaveBeenCalled();
    expect(b.src).toBe(clips[1].url);
  });

  it.each([0, 175, 525])("retargets A→B→C from live gains at %i ms, preserving mute and retiring exactly one deck", elapsed => {
    const { controller, a, b, clips, cue, playing, tick } = setupMixer();
    cue(0);
    playing(a);
    tick(250);
    cue(1);
    playing(b);
    tick(elapsed);
    controller.setMuted(true);
    const gains = [a.volume, b.volume];
    cue(2);
    expect([a.volume, b.volume]).toEqual(gains);
    const keeper = a.volume >= b.volume ? a : b;
    const incoming = keeper === a ? b : a;
    tick(70);
    expect(incoming.src).toBe(clips[2].url);
    expect(incoming.volume).toBeCloseTo(0);
    const keepGain = keeper.volume;
    playing(incoming);
    tick(350);
    expect(keeper.volume).toBeCloseTo(keepGain * Math.SQRT1_2);
    expect(incoming.volume).toBeCloseTo(.65 * Math.SQRT1_2);
    tick(350);
    expect(controller.getSnapshot()).toMatchObject({ status: "playing", clip: clips[2], muted: true });
    expect(keeper.paused).toBe(true);
    expect(incoming.paused).toBe(false);
    expect(a.muted && b.muted).toBe(true);
  });

  it("starts the next preloaded track before the end and handles a late ended event on the standby deck", () => {
    const { controller, a, b, clips, playing, tick } = setupMixer();
    controller.play("room", clips[0], clips);
    playing(a);
    tick(250);
    a.currentTime = 29.5;
    a.dispatchEvent(new Event("timeupdate"));
    playing(b);
    tick(250);
    expect(a.volume).toBeCloseTo(.65 * Math.SQRT1_2);
    expect(b.volume).toBeCloseTo(.65 * Math.SQRT1_2);
    a.finish();
    expect(controller.getSnapshot().clip).toEqual(clips[1]);
    tick(250);
    b.finish();
    expect(a.src).toBe(clips[2].url);
    expect(a.paused).toBe(false);
    expect(a.volume).toBe(0);
  });

  it("captures playhead time, seeks back on crossfade restore, hands over via adopt, and keeps owner on fadeOut", () => {
    const { controller, a, b, clips, playing, tick } = setupMixer();
    controller.play("album-modal", clips[0], clips);
    playing(a);
    tick(250);
    a.currentTime = 14.5;
    expect(controller.getCurrentTime("album-modal")).toBe(14.5);

    const audition = { id: "similar:next", url: clips[1].url };
    controller.crossfade("album-modal", audition, { durationMs: 320, playlist: [audition], preloadUrl: null });
    playing(b);
    tick(320);
    expect(a.paused).toBe(true);
    expect(b.paused).toBe(false);

    // Restore main track at its saved playhead
    controller.crossfade("album-modal", clips[0], { durationMs: 400, playlist: clips, startTime: 14.5 });
    expect(a.currentTime).toBe(14.5);
    playing(a);
    tick(400);
    expect(a.volume).toBe(0.65);

    // Audition again, then click-to-open handover via adopt without pausing or seeking
    controller.crossfade("album-modal", audition, { durationMs: 320, playlist: [audition], preloadUrl: null });
    playing(b);
    tick(320);
    b.currentTime = 7.25;
    b.pause.mockClear();
    b.play.mockClear();
    const adopted = controller.adopt("album-modal", clips[1], clips);
    expect(adopted).toBe(true);
    expect(controller.getSnapshot()).toMatchObject({ owner: "album-modal", clip: clips[1], status: "playing" });
    expect(b.currentTime).toBe(7.25);
    expect(b.pause).not.toHaveBeenCalled();
    expect(b.play).not.toHaveBeenCalled();
    expect(a.src).toBe(clips[2].url);

    // Fade out keeping modal ownership
    controller.fadeOut("album-modal", 200, { keepOwner: true });
    tick(200);
    expect(controller.getSnapshot()).toMatchObject({ owner: "album-modal", clip: null, status: "idle" });

    // Releasing during an active keepOwner fadeOut clears ownership once complete
    controller.play("album-modal", clips[0], clips);
    playing(a);
    tick(250);
    controller.fadeOut("album-modal", 200, { keepOwner: true });
    controller.release("album-modal");
    tick(200);
    expect(controller.getSnapshot()).toMatchObject({ owner: null, clip: null, status: "idle" });
  });

  it("reuses a single unlocked deck without rAF delays or src resets when volume is read-only (iOS WebKit)", () => {
    const items = new Map<string, string>();
    vi.stubGlobal("window", { localStorage: {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => items.set(key, value),
    } });
    const makeIosDeck = () => {
      const deck = new TestAudio();
      Object.defineProperty(deck, "volume", { get: () => 1, set: () => {} });
      return deck;
    };
    const primary = makeIosDeck();
    const secondary = makeIosDeck();
    const controller = createSiteAudio();
    controller.attach(primary as unknown as HTMLAudioElement);
    controller.attachSecondary(secondary as unknown as HTMLAudioElement);

    const [a, b] = albumPreviewQueue([track("a"), track("b")]);
    controller.crossfade("recap", a, { durationMs: 700, preloadUrl: b.url });
    expect(primary.src).toBe(a.url);
    expect(primary.paused).toBe(false);
    expect(secondary.play).not.toHaveBeenCalled();
    expect(secondary.src).toBe("");
    primary.dispatchEvent(new Event("playing"));
    expect(controller.getSnapshot().status).toBe("playing");

    // Switching albums reuses primary immediately (no standby deck swap, no load() reset)
    controller.crossfade("recap", b, { durationMs: 700 });
    expect(primary.src).toBe(b.url);
    expect(primary.paused).toBe(false);
    expect(secondary.play).not.toHaveBeenCalled();
    expect(primary.load).not.toHaveBeenCalled();
  });

  it("downgrades to single deck when volume reverts asynchronously on next task", async () => {
    const items = new Map<string, string>();
    vi.stubGlobal("window", { localStorage: {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => items.set(key, value),
    } });
    const makeAsyncRevertDeck = () => {
      const deck = new TestAudio();
      let vol = 1;
      Object.defineProperty(deck, "volume", {
        get: () => vol,
        set: (next: number) => {
          vol = next;
          queueMicrotask(() => { vol = 1; });
        },
      });
      return deck;
    };
    const primary = makeAsyncRevertDeck();
    const secondary = makeAsyncRevertDeck();
    const controller = createSiteAudio();
    controller.attach(primary as unknown as HTMLAudioElement);
    controller.attachSecondary(secondary as unknown as HTMLAudioElement);
    await new Promise((resolve) => setTimeout(resolve, 10));

    const [a, b] = albumPreviewQueue([track("a"), track("b")]);
    controller.crossfade("recap", a, { durationMs: 700, unlockStandby: true });
    controller.crossfade("recap", b, { durationMs: 700 });
    expect(primary.src).toBe(b.url);
    expect(secondary.play).not.toHaveBeenCalled();
  });

  it("unlocks standby deck during entry gesture on dual-deck browsers and recovers interrupted loading", async () => {
    const { controller, a, b, clips } = setupMixer();
    controller.crossfade("recap", clips[0], { durationMs: 700, unlockStandby: true });
    expect(a.src).toBe(clips[0].url);
    expect(b.src).toMatch(/^data:audio\/wav/);
    expect(b.play).toHaveBeenCalledOnce();

    // Simulate interruption before playing event: play() fulfills while paused
    a.play.mockImplementationOnce(async () => { a.paused = true; });
    controller.crossfade("recap", clips[1], { durationMs: 0 });
    await Promise.resolve();
    expect(controller.getSnapshot().status).toBe("paused");
    // Retrying the same clip from paused state restarts cleanly
    controller.crossfade("recap", clips[1], { durationMs: 0 });
    expect(a.paused).toBe(false);
  });

  it("keeps volume audible in single-deck mode even when volume is writable (iOS UA)", () => {
    const items = new Map<string, string>();
    vi.stubGlobal("window", { localStorage: {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => items.set(key, value),
    } });
    vi.stubGlobal("navigator", {
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15",
      platform: "iPhone",
      maxTouchPoints: 5,
    });
    const primary = new TestAudio();
    const secondary = new TestAudio();
    const controller = createSiteAudio();
    controller.attach(primary as unknown as HTMLAudioElement);
    controller.attachSecondary(secondary as unknown as HTMLAudioElement);

    const [a] = albumPreviewQueue([track("a")]);
    controller.crossfade("recap", a, { durationMs: 700 });
    primary.dispatchEvent(new Event("playing"));
    expect(controller.getSnapshot().status).toBe("playing");
    expect(primary.volume).toBe(1);
    expect(secondary.play).not.toHaveBeenCalled();
  });
});
