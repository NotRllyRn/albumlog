/// <reference lib="webworker" />

import { COLD_TICK_LIMIT, GraphLayout, type GraphForces, type LayoutData } from "../../../lib/graph-layout";

export type DragPosition = { index: number; x: number; y: number; pinned: boolean };
export type SpawnPosition = { index: number; x: number; y: number };
export type PhysicsCommand =
  | { type: "init"; data: LayoutData }
  | { type: "configure"; forces: GraphForces; minSimilarity: number; heat: number; limit: number }
  | { type: "build_init"; activeMask: Uint8Array; spawns: SpawnPosition[]; forces: GraphForces; minSimilarity: number; heat: number }
  | { type: "build_spawn"; spawns: SpawnPosition[]; heat: number }
  | { type: "build_end" }
  | { type: "step"; revision: number; buffer: ArrayBuffer; drag?: DragPosition };
export type PhysicsFrame = { revision: number; positions: Float32Array<ArrayBuffer>; active: boolean };

const worker = self as unknown as DedicatedWorkerGlobalScope;
let layout: GraphLayout | undefined;
worker.onmessage = ({ data }: MessageEvent<PhysicsCommand>) => {
  if (data.type === "init") {
    layout = new GraphLayout(data.data);
  } else if (data.type === "configure") {
    layout?.configure(data.forces, data.minSimilarity);
    layout?.reheat(data.heat, data.limit);
  } else if (data.type === "build_init") {
    if (layout) {
      layout.setActiveMask(data.activeMask);
      layout.configure(data.forces, data.minSimilarity);
      if (data.spawns.length) layout.spawnNodes(data.spawns, data.heat);
      else layout.reheat(data.heat, COLD_TICK_LIMIT);
    }
  } else if (data.type === "build_spawn") {
    layout?.spawnNodes(data.spawns, data.heat);
  } else if (data.type === "build_end") {
    layout?.setActiveMask(null);
  } else if (layout) {
    const { buffer, drag, revision } = data;
    if (drag) layout.move(drag.index, drag.x, drag.y, drag.pinned);
    layout.tick();
    const positions = new Float32Array(buffer);
    positions.set(layout.positions);
    const frame: PhysicsFrame = { revision, positions, active: layout.active };
    worker.postMessage(frame, [buffer]);
  }
};
