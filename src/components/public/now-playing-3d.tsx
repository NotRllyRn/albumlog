"use client";

import { Box, Disc3 } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { shouldAutoLoad3DFromBrowser } from "@/lib/connection-quality";
import type { Playback, startScene } from "./turntable/player";

/**
 * Adaptive listening room. Renders a lightweight interactive vinyl+sleeve immediately so FCP is
 * never blocked. After first paint, auto-loads the compressed WebGL tabby-cat turntable on fast
 * connections while keeping the lightweight vinyl view on slow/metered connections (with a manual
 * toggle either way).
 */
export function NowPlaying3D({ checked, trackKey, cover, fallback, playing = false }: {
  checked: boolean; trackKey: string | null; cover: string | null; fallback: ReactNode; playing?: boolean;
}) {
  const [roomState, setRoomState] = useState<"idle" | "loading" | "ready" | "failed">("idle");
  const host = useRef<HTMLDivElement>(null);
  const scene = useRef<ReturnType<typeof startScene> | null>(null);
  const latest = useRef<Playback>({ checked, key: trackKey, cover });
  useEffect(() => {
    latest.current = { checked, key: trackKey, cover };
    scene.current?.update(latest.current);
  }, [checked, trackKey, cover]);

  // Auto-load the 3D tabby cat after idle only when connection quality is fast enough.
  useEffect(() => {
    if (!shouldAutoLoad3DFromBrowser()) return;
    let cancelled = false;
    const start = () => {
      if (!cancelled) setRoomState((s) => (s === "idle" ? "loading" : s));
    };
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof win.requestIdleCallback === "function") {
      const id = win.requestIdleCallback(start, { timeout: 500 });
      return () => {
        cancelled = true;
        win.cancelIdleCallback?.(id);
      };
    }
    const timer = window.setTimeout(start, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, []);

  const roomActive = roomState === "loading" || roomState === "ready";

  useEffect(() => {
    if (!roomActive) return;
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
          setRoomState("ready");
        } catch (error) {
          player.disposeScene(asset.scene);
          throw error;
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setRoomState("failed");
        }
      });
    return () => {
      controller.abort();
      scene.current?.dispose();
      scene.current = null;
    };
  }, [roomActive]);

  const showStatic = roomState !== "ready";

  return (
    <div className="hh-turntable-stage" data-playing={playing || undefined} data-room-3d={(roomState === "ready") || undefined}>
      {roomActive && <div className="np-viewport" ref={host} aria-hidden="true" />}
      {showStatic && (
        <div className="np-static-stage" aria-hidden="true">
          <div className="np-static-vinyl" />
          <div className="np-static-sleeve">{fallback}</div>
        </div>
      )}
      <button
        type="button"
        className="hh-3d-toggle"
        aria-pressed={roomState === "ready"}
        disabled={roomState === "loading"}
        onClick={() => setRoomState((s) => (s === "ready" ? "idle" : "loading"))}
        title={roomState === "ready" ? "Switch back to sleeve view" : "Load interactive 3D listening room"}
      >
        {roomState === "ready" ? <Disc3 size={13} aria-hidden="true" /> : <Box size={13} aria-hidden="true" />}
        <span>{roomState === "loading" ? "Loading 3D…" : roomState === "ready" ? "Sleeve view" : roomState === "failed" ? "3D unavailable" : "3D room"}</span>
      </button>
    </div>
  );
}
