"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Playback, startScene } from "./turntable/player";

/**
 * WebGL listening room. Nothing renders until the first frame lands, so a reload never flashes stand-in art.
 * `fallback` (the plain sleeve) shows only once WebGL or the model has failed.
 */
export function NowPlaying3D({ checked, trackKey, cover, fallback }: {
  checked: boolean; trackKey: string | null; cover: string | null; fallback: ReactNode;
}) {
  const [failed, setFailed] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const scene = useRef<ReturnType<typeof startScene> | null>(null);
  const latest = useRef<Playback>({ checked, key: trackKey, cover });
  useEffect(() => {
    latest.current = { checked, key: trackKey, cover };
    scene.current?.update(latest.current);
  }, [checked, trackKey, cover]);

  useEffect(() => {
    const controller = new AbortController();
    void import("./turntable/player")
      .then(async (player) => {
        if (controller.signal.aborted) return;
        const asset = await player.loadTabby(controller.signal);
        if (controller.signal.aborted || !host.current) {
          player.disposeScene(asset.scene);
          return;
        }
        try {
          scene.current = player.startScene(host.current, latest.current, asset);
        } catch (error) {
          player.disposeScene(asset.scene);
          throw error;
        }
      })
      // No WebGL or no model: show the static sleeve instead of an empty room.
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => {
      controller.abort();
      scene.current?.dispose();
      scene.current = null;
    };
  }, []);

  return (
    <>
      <div className="np-viewport" ref={host} aria-hidden="true" />
      {failed && <div className="np-fallback" aria-hidden="true">{fallback}</div>}
    </>
  );
}
