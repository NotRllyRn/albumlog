"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Playback, startScene } from "./turntable/player";

export function NowPlaying3D({
  checked,
  trackKey,
  cover,
  children,
}: {
  checked: boolean;
  trackKey: string | null;
  cover: string | null;
  children: ReactNode;
}) {
  const [fallback, setFallback] = useState(true);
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
          scene.current = player.startScene(host.current, latest.current, setFallback, asset);
        } catch (error) {
          player.disposeScene(asset.scene);
          throw error;
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setFallback(true);
      });
    return () => {
      controller.abort();
      scene.current?.dispose();
      scene.current = null;
    };
  }, []);

  return (
    <div className="np-diorama" aria-hidden="true">
      <div className="np-viewport" ref={host} />
      {fallback && children}
    </div>
  );
}
