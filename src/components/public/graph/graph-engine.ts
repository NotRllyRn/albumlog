import {
  COLD_TICK_LIMIT, createLayoutData, DEFAULT_GRAPH_FORCES, DEFAULT_HYBRID_MIN_SIMILARITY,
  GraphLayout, graphNodeRadius, hasGraphPosition, WARM_TICK_LIMIT, type GraphForces, type GraphPositions,
} from "@/lib/graph-layout";

import { CanvasGraphRenderer, clamp, EdgeStyle, nodeColor, NodeStyle, type Palette } from "./graph-renderer";
import {
  computeBuildCameraTarget, computeBuildOrder, computeSpawnClusterSummary,
  computeSpawnPositionFromSummary, DEFAULT_BUILD_RATE, MANUAL_CAMERA_HOLD_MS,
  MAX_BUILD_RATE, MIN_BUILD_RATE, type SpawnClusterSummary,
} from "./live-build";
import type { DragPosition, PhysicsCommand, PhysicsFrame, SpawnPosition } from "./physics.worker";
import { WebGLGraphRenderer } from "./webgl-renderer";

export type NodeKind = "reviewed" | "pending_review" | "listen_to" | "external";
export type GraphInputNode = { id: string; title: string; kind: NodeKind; x?: number; y?: number };
export type GraphInputEdge = { source: string; target: string; similarity: number };

type Node = GraphInputNode & {
  x: number; y: number; r: number; degree: number; index: number;
  drawX: number; drawY: number; drawR: number; priority: number; alpha: number;
  label: string; labelWidth?: number; focusedLabelWidth?: number;
  anchor?: string; added?: boolean;
};
type View = { x: number; y: number; k: number };
type Edge = { source: Node; target: Node; similarity: number; external: boolean };
type CanvasEventMap = HTMLElementEventMap & { webglcontextlost: Event; webglcontextrestored: Event };
type Box = { x: number; y: number; w: number; h: number };
type GraphControls = { mode: string; minSimilarity: number; forces: GraphForces };
export type HoverInfo = { id: string; x: number; y: number } | null;
export type LiveBuildStatus = "idle" | "running" | "paused" | "done";
export type LiveBuildSnapshot = {
  status: LiveBuildStatus;
  revealed: number;
  total: number;
  manualCamera: boolean;
};
type LiveBuildState = {
  status: Exclude<LiveBuildStatus, "idle">;
  order: Node[];
  revealed: number;
  accumulator: number;
  rate: number;
  lastTick: number;
  manualUntil: number;
  visibleSet: Set<string>;
  edgesById: Map<string, Edge[]>;
  revealedEdges: Edge[];
  pendingSpawns: SpawnPosition[];
  pendingSpawnIndices: Set<number>;
  pendingHeat: number;
  cameraTarget: View | null;
  lastCameraAt: number;
  savedPositions: Map<string, [number, number]>;
  lastEmittedAt: number;
  lastEmittedManual: boolean;
  lastEmittedStatus: LiveBuildStatus;
};
type Callbacks = {
  onHover: (hover: HoverInfo) => void;
  onSelect: (id: string | null) => void;
  onBuildChange?: (snapshot: LiveBuildSnapshot) => void;
  onViewportLost?: (lost: boolean) => void;
};

const labelZoom = 0.45;
const tapSlop = 5;
const cellSize = 64;
export const MIN_GRAPH_ZOOM = 1e-9;
export const MAX_GRAPH_ZOOM = 5;
export const LOST_RECENTER_MS = 5_000;

export function clampGraphZoom(k: number) {
  return clamp(k, MIN_GRAPH_ZOOM, MAX_GRAPH_ZOOM);
}

export function isNodeInViewport(x: number, y: number, r: number, width: number, height: number) {
  return x + r >= 0 && x - r <= width && y + r >= 0 && y - r <= height;
}

function sameForces(a: GraphForces, b: GraphForces) {
  return a.centerStrength === b.centerStrength && a.repelStrength === b.repelStrength
    && a.linkStrength === b.linkStrength && a.linkDistance === b.linkDistance;
}

function makeNode(item: GraphInputNode, index: number, x: number, y: number): Node {
  const label = item.title.length > 28 ? `${item.title.slice(0, 26)}…` : item.title;
  return { ...item, index, x, y, label, r: 7, degree: 0, drawX: 0, drawY: 0, drawR: 0, priority: 0, alpha: 1 };
}

// Index visible circle centers in screen space for label collision checks.
class LabelGrid {
  private heads = new Int32Array(0);
  private next = new Int32Array(0);
  private cols = 0;
  private rows = 0;
  private maxRadius = 0;
  private nodes: Node[] = [];

  build(nodes: Node[], width: number, height: number) {
    this.nodes = nodes;
    this.cols = Math.max(1, Math.ceil(width / cellSize));
    this.rows = Math.max(1, Math.ceil(height / cellSize));
    const count = this.cols * this.rows;
    if (this.heads.length < count) this.heads = new Int32Array(count);
    if (this.next.length < nodes.length) this.next = new Int32Array(nodes.length);
    this.heads.fill(-1, 0, count);
    this.maxRadius = 0;
    for (let i = 0; i < nodes.length; i++) {
      const { drawX, drawY, drawR } = nodes[i];
      const cell = this.row(drawY) * this.cols + this.col(drawX);
      this.next[i] = this.heads[cell];
      this.heads[cell] = i;
      this.maxRadius = Math.max(this.maxRadius, drawR + 3.5);
    }
  }

  private col(x: number) { return clamp(Math.floor(x / cellSize), 0, this.cols - 1); }
  private row(y: number) { return clamp(Math.floor(y / cellSize), 0, this.rows - 1); }

  hits({ x, y, w, h }: Box, stopAtFirst = true) {
    let hits = 0;
    const left = this.col(x - this.maxRadius);
    const right = this.col(x + w + this.maxRadius);
    const bottom = this.row(y + h + this.maxRadius);
    for (let row = this.row(y - this.maxRadius); row <= bottom; row++) {
      const start = row * this.cols;
      for (let col = left; col <= right; col++) {
        for (let i = this.heads[start + col]; i >= 0; i = this.next[i]) {
          const { drawX, drawY, drawR } = this.nodes[i];
          const dx = drawX - clamp(drawX, x, x + w);
          const dy = drawY - clamp(drawY, y, y + h);
          if (dx * dx + dy * dy < (drawR + 3.5) ** 2) {
            if (stopAtFirst) return 1;
            hits++;
          }
        }
      }
    }
    return hits;
  }
}

export class GraphEngine {
  private readonly ctx: CanvasRenderingContext2D;
  private readonly gpuCanvas: HTMLCanvasElement;
  private readonly canvasRenderer: CanvasGraphRenderer;
  private gpuRenderer: WebGLGraphRenderer | null;
  private worker: Worker | null = null;
  private workerUnavailable = typeof Worker === "undefined";
  private fallbackLayout: GraphLayout | null = null;
  private physicsReady = false;
  private running = false;
  private inFlight = false;
  private revision = 0;
  private buffer: ArrayBuffer | null = null;
  private pendingDrag: DragPosition | undefined;
  private mode: string | undefined;
  private nodes = new Map<string, Node>();
  private list: Node[] = [];
  private edges: Edge[] = [];
  private readonly drawnNodes: Node[] = [];
  private readonly labelNodes: Node[] = [];
  private readonly labelGrid = new LabelGrid();
  private readonly near = new Set<string>();
  private readonly focusedEdges: Edge[] = [];
  private view: View = { x: 0, y: 0, k: 1 };
  private width = 0;
  private height = 0;
  private dpr = 1;
  private frame = 0;
  private needsDraw = false;
  private fitAfterSettle = false;
  private tween: { from: View; to: View; start: number } | null = null;
  private hidden = new Set<NodeKind>();
  private minSimilarity = 0;
  private forces: GraphForces = { ...DEFAULT_GRAPH_FORCES };
  private matches = new Map<string, number>();
  private selected: string | null = null;
  private hovered: string | null = null;
  private pointers = new Map<number, { x: number; y: number }>();
  private gesture: { kind: "pan" | "node" | "pinch"; node?: Node; startX: number; startY: number; moved: boolean; distance?: number } | null = null;
  private palette: Palette | null = null;
  private fitted = false;
  private buildState: LiveBuildState | null = null;
  private viewportLost = false;
  private lostTimer: number | null = null;
  private readonly observer: ResizeObserver;
  private readonly reduced: boolean;
  private readonly cleanup: (() => void)[] = [];

  constructor(private readonly canvas: HTMLCanvasElement, private readonly callbacks: Callbacks) {
    this.ctx = canvas.getContext("2d")!;
    this.canvasRenderer = new CanvasGraphRenderer(this.ctx);
    this.gpuCanvas = document.createElement("canvas");
    this.gpuCanvas.className = canvas.className;
    this.gpuCanvas.style.pointerEvents = "none";
    this.gpuCanvas.setAttribute("aria-hidden", "true");
    this.gpuRenderer = WebGLGraphRenderer.create(this.gpuCanvas);
    if (this.gpuRenderer) {
      canvas.before(this.gpuCanvas);
      this.listen(this.gpuCanvas, "webglcontextlost", (event) => {
        event.preventDefault();
        this.gpuRenderer = null;
        this.gpuCanvas.style.visibility = "hidden";
        this.requestDraw();
      });
      this.listen(this.gpuCanvas, "webglcontextrestored", () => {
        this.gpuRenderer = WebGLGraphRenderer.create(this.gpuCanvas);
        if (this.gpuRenderer) this.gpuCanvas.style.visibility = "";
        this.requestDraw();
      });
    }
    this.reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(canvas);
    this.listen(canvas, "pointerdown", this.onPointerDown);
    this.listen(canvas, "pointermove", this.onPointerMove);
    this.listen(canvas, "pointerup", this.onPointerUp);
    this.listen(canvas, "pointercancel", this.onPointerUp);
    this.listen(canvas, "lostpointercapture", this.onPointerUp);
    this.listen(canvas, "pointerleave", this.onPointerLeave);
    this.listen(canvas, "wheel", this.onWheel, { passive: false });
    this.listen(canvas, "keydown", this.onKeyDown);
    this.resize();
  }

  private listen<K extends keyof CanvasEventMap>(
    target: HTMLCanvasElement, type: K, handler: (event: CanvasEventMap[K]) => void, options?: AddEventListenerOptions,
  ) {
    const bound = handler.bind(this) as EventListener;
    target.addEventListener(type, bound, options);
    this.cleanup.push(() => target.removeEventListener(type, bound, options));
  }

  destroy() {
    cancelAnimationFrame(this.frame);
    this.clearLostTimer();
    this.observer.disconnect();
    this.worker?.terminate();
    this.gpuRenderer?.destroy();
    this.gpuCanvas.remove();
    for (const remove of this.cleanup) remove();
  }

  private clearLostTimer() {
    if (this.lostTimer !== null) {
      window.clearTimeout(this.lostTimer);
      this.lostTimer = null;
    }
  }

  private scheduleLostRecenter() {
    this.clearLostTimer();
    if (!this.viewportLost || this.gesture || this.tween || this.buildState) return;
    this.lostTimer = window.setTimeout(() => {
      this.lostTimer = null;
      if (this.viewportLost && !this.gesture && !this.tween && !this.buildState) {
        this.fit(true);
      }
    }, LOST_RECENTER_MS);
  }

  private updateViewportLost(lost: boolean) {
    if (this.viewportLost !== lost) {
      this.viewportLost = lost;
      this.callbacks.onViewportLost?.(lost);
    }
    if (!lost) {
      this.clearLostTimer();
    } else if (this.lostTimer === null && !this.gesture && !this.tween && !this.buildState) {
      this.scheduleLostRecenter();
    }
  }

  // ---------- Data ----------

  setGraph(input: GraphInputNode[], links: GraphInputEdge[], { mode, minSimilarity, forces }: GraphControls) {
    if (this.buildState) {
      this.buildState = null;
      this.emitBuildChange(true);
    }
    this.gesture = null;
    const captured = [...this.pointers.keys()];
    this.pointers.clear();
    for (const pointerId of captured) {
      if (this.canvas.hasPointerCapture(pointerId)) this.canvas.releasePointerCapture(pointerId);
    }
    const modeChanged = mode !== this.mode;
    this.mode = mode;
    this.minSimilarity = minSimilarity;
    this.forces = forces;

    const previous = this.nodes;
    const next = new Map<string, Node>();
    let missingPositions = false;
    input.forEach((item, index) => {
      const old = modeChanged ? undefined : previous.get(item.id);
      const { x, y } = old ?? item;
      if (!hasGraphPosition(x, y)) missingPositions = true;
      next.set(item.id, makeNode(item, index, x ?? NaN, y ?? NaN));
    });
    // Keep discovery ghosts whose anchor album is still on the map.
    for (const node of previous.values()) {
      if (node.kind === "external" && node.anchor && next.has(node.anchor)) next.set(node.id, node);
    }
    this.nodes = next;
    const local = links.flatMap(({ source, target, similarity }) => {
      const a = next.get(source);
      const b = next.get(target);
      return a && b ? [{ source: a, target: b, similarity, external: false }] : [];
    });
    const ghostEdges = this.edges.filter(({ external, source, target }) => external && next.has(source.id) && next.has(target.id))
      .map((edge) => ({ ...edge, source: next.get(edge.source.id)!, target: next.get(edge.target.id)! }));
    this.edges = [...local, ...ghostEdges];
    if (this.selected && !next.has(this.selected)) this.selected = null;
    if (this.hovered && !next.has(this.hovered)) this.setHover(null);
    this.reindex();
    this.invalidatePhysics();
    if (missingPositions) this.applyPositions(this.layoutData().positions);
    if (modeChanged || !this.fitted) {
      this.fitted = false;
      this.tween = null;
      this.fit(false);
      this.fitAfterSettle = missingPositions && this.fitted;
    }
    const baseline = mode === "hybrid" ? DEFAULT_HYBRID_MIN_SIMILARITY : 0;
    if (missingPositions) this.heat(1, COLD_TICK_LIMIT);
    else if (!modeChanged || ghostEdges.length || minSimilarity !== baseline || !sameForces(forces, DEFAULT_GRAPH_FORCES)) this.heat(0.5);
    this.requestDraw();
  }

  addExternal(anchorId: string, items: { id: string; title: string; similarity: number | null }[]) {
    const anchor = this.nodes.get(anchorId);
    if (!anchor) return;
    const fresh = items.filter(({ id }) => !this.nodes.has(id));
    if (!fresh.length) return;
    const build = this.buildState;
    const anchorVisible = !build || (build.visibleSet.has(anchorId) && !this.hidden.has(anchor.kind));
    const savedAnchor = build?.savedPositions.get(anchorId);
    const savedAx = savedAnchor ? savedAnchor[0] : anchor.x;
    const savedAy = savedAnchor ? savedAnchor[1] : anchor.y;
    const addedNodes: Node[] = [];
    fresh.forEach((item, index) => {
      const angle = (index / fresh.length) * Math.PI * 2;
      const offsetX = Math.cos(angle) * 76;
      const offsetY = Math.sin(angle) * 76;
      const node = makeNode({ id: item.id, title: item.title, kind: "external" },
        this.nodes.size, anchor.x + offsetX, anchor.y + offsetY);
      node.anchor = anchorId;
      this.nodes.set(item.id, node);
      addedNodes.push(node);
      this.edges.push({ source: anchor, target: node, similarity: item.similarity ?? 0.5, external: true });
      if (build) {
        build.savedPositions.set(node.id, [savedAx + offsetX, savedAy + offsetY]);
      }
    });
    if (build) {
      if (anchorVisible) {
        build.order.splice(build.revealed, 0, ...addedNodes);
        build.revealed += addedNodes.length;
        for (const node of addedNodes) build.visibleSet.add(node.id);
      } else if (build.status !== "done") {
        build.order.push(...addedNodes);
      }
      build.cameraTarget = null;
      build.lastCameraAt = 0;
    }
    this.reindex();
    if (build) {
      this.rebuildLiveBuildEdges();
      this.invalidatePhysics();
      this.syncBuildPhysics(0.5);
      if (anchorVisible) this.markManualCamera();
      this.emitBuildChange(true);
    } else {
      this.invalidatePhysics();
      this.heat(0.5);
    }
    if (this.gesture?.node && this.gesture.moved) this.queueDrag(this.gesture.node, true);
    // Zoom in on the new neighborhood so ghost labels have room (skip if anchor isn't revealed yet).
    if (anchorVisible) this.centerOn(anchorId, 1.4);
  }

  markAdded(id: string) {
    const node = this.nodes.get(id);
    if (node) { node.added = true; this.requestDraw(); }
  }

  private reindex() {
    this.list = [...this.nodes.values()];
    this.list.forEach((node, index) => { node.index = index; });
    this.recomputeDegrees();
  }

  private recomputeDegrees() {
    for (const node of this.list) node.degree = 0;
    for (const edge of this.edges) {
      if (this.isHidden(edge.source) || this.isHidden(edge.target)) continue;
      if (!edge.external && edge.similarity < this.minSimilarity) continue;
      edge.source.degree++;
      edge.target.degree++;
    }
    const large = this.list.length > 250;
    for (const node of this.list) {
      node.r = graphNodeRadius(node.degree, large, node.kind === "external");
    }
  }

  setHidden(kinds: Set<NodeKind>) {
    this.hidden = kinds;
    if (this.hovered && this.isHidden(this.nodes.get(this.hovered))) this.setHover(null);
    if (this.buildState) this.rebuildLiveBuildEdges();
    this.recomputeDegrees();
    this.requestDraw();
  }

  setMinSimilarity(value: number) {
    const next = clamp(value, 0, 1);
    if (next === this.minSimilarity) return;
    this.minSimilarity = next;
    if (this.buildState) this.rebuildLiveBuildEdges();
    this.recomputeDegrees();
    if (this.list.length > 0) this.heat(0.45);
    this.requestDraw();
  }

  private rebuildLiveBuildEdges() {
    const build = this.buildState;
    if (!build) return;
    const edgesById = new Map<string, Edge[]>();
    const revealedEdges: Edge[] = [];
    for (const node of build.order) edgesById.set(node.id, []);
    for (const edge of this.edges) {
      if (this.hidden.has(edge.source.kind) || this.hidden.has(edge.target.kind)) continue;
      if (!edge.external && edge.similarity < this.minSimilarity) continue;
      edgesById.get(edge.source.id)?.push(edge);
      edgesById.get(edge.target.id)?.push(edge);
      if (build.visibleSet.has(edge.source.id) && build.visibleSet.has(edge.target.id)) {
        revealedEdges.push(edge);
      }
    }
    build.edgesById = edgesById;
    build.revealedEdges = revealedEdges;
  }

  setForces(forces: GraphForces) {
    if (sameForces(this.forces, forces)) return;
    this.forces = forces;
    this.heat(0.65);
  }

  setMatches(matches: Map<string, number>) {
    this.matches = matches;
    this.requestDraw();
  }

  select(id: string | null, center = false) {
    this.selected = id && this.nodes.has(id) ? id : null;
    if (center && this.selected) this.centerOn(this.selected);
    this.requestDraw();
  }

  has(id: string) {
    return this.nodes.has(id);
  }

  invalidateTheme() {
    this.palette = null;
    for (const node of this.list) node.labelWidth = node.focusedLabelWidth = undefined;
    this.requestDraw();
  }

  // ---------- Live Build ----------

  startLiveBuild(rate = DEFAULT_BUILD_RATE) {
    const eligible = this.list.filter((node) => !this.hidden.has(node.kind));
    if (!eligible.length) return;
    // Preserve canonical settled positions across restarts so Stop always restores cleanly.
    const savedPositions = this.buildState?.savedPositions ?? new Map<string, [number, number]>(
      this.list.map((node) => [node.id, [node.x, node.y]]),
    );
    const activeEdges = this.edges
      .filter((edge) => !this.hidden.has(edge.source.kind) && !this.hidden.has(edge.target.kind)
        && (edge.external || edge.similarity >= this.minSimilarity))
      .map((edge) => ({ sourceId: edge.source.id, targetId: edge.target.id, similarity: edge.similarity }));
    const edgesById = new Map<string, Edge[]>();
    for (const node of eligible) edgesById.set(node.id, []);
    for (const edge of this.edges) {
      if (this.hidden.has(edge.source.kind) || this.hidden.has(edge.target.kind)) continue;
      if (!edge.external && edge.similarity < this.minSimilarity) continue;
      edgesById.get(edge.source.id)?.push(edge);
      edgesById.get(edge.target.id)?.push(edge);
    }

    const seedId = this.selected && eligible.some((node) => node.id === this.selected) ? this.selected : null;
    const order = computeBuildOrder(eligible, activeEdges, seedId);
    const now = performance.now();
    const first = order[0];
    first.x = 0;
    first.y = 0;
    const visibleSet = new Set<string>([first.id]);
    const startCamera = computeBuildCameraTarget([first], this.width, this.height);
    this.buildState = {
      status: order.length <= 1 ? "done" : "running",
      order,
      revealed: 1,
      accumulator: 0,
      rate: clamp(rate, MIN_BUILD_RATE, MAX_BUILD_RATE),
      lastTick: now,
      manualUntil: 0,
      visibleSet,
      edgesById,
      revealedEdges: [],
      pendingSpawns: [],
      pendingSpawnIndices: new Set<number>(),
      pendingHeat: 0,
      cameraTarget: startCamera,
      lastCameraAt: now,
      savedPositions,
      lastEmittedAt: 0,
      lastEmittedManual: false,
      lastEmittedStatus: "idle",
    };

    this.initPhysics();
    const mask = new Uint8Array(this.list.length);
    mask[first.index] = 1;
    const initialSpawns: SpawnPosition[] = [{ index: first.index, x: 0, y: 0 }];
    this.revision++;
    this.running = true;
    const { forces, minSimilarity } = this;
    const command: PhysicsCommand = {
      type: "build_init", activeMask: mask, spawns: initialSpawns, forces, minSimilarity, heat: 0.75,
    };
    this.worker?.postMessage(command);
    if (this.fallbackLayout) {
      this.fallbackLayout.setActiveMask(mask);
      this.fallbackLayout.configure(forces, minSimilarity);
      this.fallbackLayout.spawnNodes(initialSpawns, 0.75);
    }

    this.recomputeDegrees();
    this.tween = null;
    this.fitAfterSettle = false;
    this.setHover(null);
    if (startCamera) this.view = { ...startCamera };
    this.emitBuildChange(true);
    this.requestDraw();
  }

  private syncBuildPhysics(heat: number) {
    const build = this.buildState;
    if (!build) return;
    this.initPhysics();
    const mask = new Uint8Array(this.list.length);
    for (let i = 0; i < build.revealed; i++) {
      mask[build.order[i].index] = 1;
    }
    build.pendingSpawns = [];
    build.pendingSpawnIndices.clear();
    build.pendingHeat = 0;
    this.revision++;
    this.running = true;
    const { forces, minSimilarity } = this;
    const command: PhysicsCommand = {
      type: "build_init", activeMask: mask, spawns: [], forces, minSimilarity, heat,
    };
    this.worker?.postMessage(command);
    if (this.fallbackLayout) {
      this.fallbackLayout.setActiveMask(mask);
      this.fallbackLayout.configure(forces, minSimilarity);
      this.fallbackLayout.reheat(heat, COLD_TICK_LIMIT);
    }
    this.wake();
  }

  pauseLiveBuild() {
    if (!this.buildState || this.buildState.status !== "running") return;
    this.buildState.status = "paused";
    this.emitBuildChange(true);
    this.requestDraw();
  }

  resumeLiveBuild() {
    if (!this.buildState || this.buildState.status !== "paused") return;
    this.buildState.status = this.buildState.revealed >= this.buildState.order.length ? "done" : "running";
    this.buildState.lastTick = performance.now();
    this.emitBuildChange(true);
    this.wake();
  }

  restartLiveBuild(rate?: number) {
    this.startLiveBuild(rate ?? this.buildState?.rate ?? DEFAULT_BUILD_RATE);
  }

  stopLiveBuild() {
    const build = this.buildState;
    if (!build) return;
    for (const node of this.list) {
      const saved = build.savedPositions.get(node.id);
      if (saved) {
        node.x = saved[0];
        node.y = saved[1];
      }
    }
    this.buildState = null;
    this.worker?.postMessage({ type: "build_end" } satisfies PhysicsCommand);
    this.fallbackLayout?.setActiveMask(null);
    this.invalidatePhysics();
    this.recomputeDegrees();
    this.emitBuildChange(true);
    this.fit(true);
    this.requestDraw();
  }

  setLiveBuildRate(rate: number) {
    if (!this.buildState) return;
    this.buildState.rate = clamp(rate, MIN_BUILD_RATE, MAX_BUILD_RATE);
  }

  resumeLiveBuildCamera() {
    if (!this.buildState) return;
    this.buildState.manualUntil = 0;
    this.buildState.lastTick = performance.now();
    this.emitBuildChange(true);
    this.wake();
  }

  private markManualCamera() {
    if (!this.buildState) return;
    this.buildState.manualUntil = performance.now() + MANUAL_CAMERA_HOLD_MS;
    this.emitBuildChange(true);
    this.wake();
  }

  private emitBuildChange(force = false, now = performance.now()) {
    if (!this.callbacks.onBuildChange) return;
    const build = this.buildState;
    if (!build) {
      this.callbacks.onBuildChange({ status: "idle", revealed: 0, total: 0, manualCamera: false });
      return;
    }
    const manualCamera = now < build.manualUntil;
    if (!force && build.lastEmittedStatus === build.status && build.lastEmittedManual === manualCamera && now - build.lastEmittedAt < 90) {
      return;
    }
    build.lastEmittedAt = now;
    build.lastEmittedManual = manualCamera;
    build.lastEmittedStatus = build.status;
    this.callbacks.onBuildChange({
      status: build.status,
      revealed: build.revealed,
      total: build.order.length,
      manualCamera,
    });
  }

  private stepLiveBuild(now: number): boolean {
    const build = this.buildState;
    if (!build) return false;
    const dt = Math.min(100, Math.max(0, now - build.lastTick));
    build.lastTick = now;
    let keepRunning = false;

    if (build.status === "running" && build.revealed < build.order.length) {
      build.accumulator += (dt / 1000) * build.rate;
      const toAdd = Math.floor(build.accumulator);
      if (toAdd > 0) {
        build.accumulator -= toAdd;
        const nextRevealed = Math.min(build.order.length, build.revealed + toAdd);
        const large = this.list.length > 250;
        let summary: SpawnClusterSummary | null = null;
        const spawnedNeighbors: Node[] = [];
        for (let i = build.revealed; i < nextRevealed; i++) {
          const node = build.order[i];
          const incident = build.edgesById.get(node.id);
          spawnedNeighbors.length = 0;
          if (incident) {
            for (let j = 0; j < incident.length; j++) {
              const edge = incident[j];
              const other = edge.source === node ? edge.target : edge.source;
              if (build.visibleSet.has(other.id)) spawnedNeighbors.push(other);
            }
          }
          if (!spawnedNeighbors.length && !summary) {
            summary = computeSpawnClusterSummary(build.order, build.revealed);
          }
          const pos = computeSpawnPositionFromSummary(
            spawnedNeighbors,
            summary ?? { count: build.revealed, cx: 0, cy: 0, maxRadius: 0 },
          );
          node.x = pos.x;
          node.y = pos.y;
          node.degree = 0;
          if (incident) {
            for (let j = 0; j < incident.length; j++) {
              const edge = incident[j];
              const other = edge.source === node ? edge.target : edge.source;
              if (!build.visibleSet.has(other.id)) continue;
              build.revealedEdges.push(edge);
              node.degree++;
              other.degree++;
              other.r = graphNodeRadius(other.degree, large, other.kind === "external");
            }
          }
          node.r = graphNodeRadius(node.degree, large, node.kind === "external");
          build.visibleSet.add(node.id);
          build.pendingSpawns.push({ index: node.index, x: pos.x, y: pos.y });
          build.pendingSpawnIndices.add(node.index);
        }
        build.revealed = nextRevealed;
        const heat = build.revealed >= build.order.length ? 0.8 : 0.55;
        build.pendingHeat = Math.max(build.pendingHeat, heat);
        this.running = true;
        this.needsDraw = true;
      }
      if (build.revealed >= build.order.length) {
        build.status = "done";
      } else {
        keepRunning = true;
      }
    }

    const manualActive = now < build.manualUntil;
    if (manualActive) {
      keepRunning = true;
    } else if (!this.gesture && !this.tween && (build.status === "running" || build.status === "done")) {
      const shouldRefreshCamera = !build.cameraTarget || build.revealed <= 60
        || now - build.lastCameraAt >= 100 || (build.status === "done" && now - build.lastCameraAt >= 48);
      if (shouldRefreshCamera) {
        build.cameraTarget = computeBuildCameraTarget(build.order, this.width, this.height, build.revealed);
        build.lastCameraAt = now;
      }
      const target = build.cameraTarget;
      if (target) {
        const diffK = Math.abs(target.k - this.view.k);
        const diffX = Math.abs(target.x - this.view.x);
        const diffY = Math.abs(target.y - this.view.y);
        if (diffK > 0.0008 || diffX > 0.4 || diffY > 0.4) {
          if (this.reduced) {
            this.view = { ...target };
          } else {
            const alpha = 1 - Math.exp(-Math.max(dt, 16) * 0.0045);
            this.view = {
              k: this.view.k + (target.k - this.view.k) * alpha,
              x: this.view.x + (target.x - this.view.x) * alpha,
              y: this.view.y + (target.y - this.view.y) * alpha,
            };
            keepRunning = true;
          }
          this.needsDraw = true;
        }
      }
    }

    this.emitBuildChange(false, now);
    return keepRunning;
  }

  // ---------- View ----------

  private resize() {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (rect.width === this.width && rect.height === this.height && dpr === this.dpr) return;
    const before = { w: this.width, h: this.height };
    this.dpr = dpr;
    this.width = rect.width;
    this.height = rect.height;
    this.canvas.width = Math.round(rect.width * this.dpr);
    this.canvas.height = Math.round(rect.height * this.dpr);
    this.gpuCanvas.width = this.canvas.width;
    this.gpuCanvas.height = this.canvas.height;
    if (!this.fitted) this.fit(false);
    else { this.view.x += (this.width - before.w) / 2; this.view.y += (this.height - before.h) / 2; }
    if (this.buildState) {
      this.buildState.cameraTarget = null;
      this.buildState.lastCameraAt = 0;
    }
    this.requestDraw();
  }

  private toWorld(x: number, y: number) {
    return { x: (x - this.view.x) / this.view.k, y: (y - this.view.y) / this.view.k };
  }

  screenOf(id: string) {
    const node = this.nodes.get(id);
    if (this.reduced && this.running && node && this.drawnNodes.includes(node)) return { x: node.drawX, y: node.drawY };
    return node ? { x: node.x * this.view.k + this.view.x, y: node.y * this.view.k + this.view.y } : null;
  }

  private animateView(to: View) {
    this.fitAfterSettle = false;
    if (this.reduced) { this.view = to; this.requestDraw(); return; }
    this.tween = { from: { ...this.view }, to, start: performance.now() };
    this.wake();
  }

  fit(animate = true) {
    this.fitAfterSettle = false;
    const visible = this.list.filter((node) => !this.isHidden(node));
    if (!visible.length || !this.width || !this.height) return;
    this.fitted = true;
    const palette = this.palette ??= this.readPalette();
    const { ctx } = this;
    const large = this.list.length > 250;
    ctx.font = `500 11px ${palette.sans}`;
    const labelH = 16;
    const measured = visible.map((node) => ({
      node,
      halfLabelW: large ? 0 : ((node.labelWidth ??= ctx.measureText(node.label).width) + 10) / 2,
    }));

    const marginX = 52;
    const marginTop = 56;
    const marginBottom = this.width < 640 ? 112 : 88;
    const availW = Math.max(80, this.width - marginX * 2);
    const availH = Math.max(80, this.height - marginTop - marginBottom);

    // On large graphs, frame the central 98% core so 2–3 stray disconnected singletons don't shrink the main map.
    let framed = measured;
    if (measured.length > 60) {
      const xs = measured.map(({ node }) => node.x).sort((a, b) => a - b);
      const ys = measured.map(({ node }) => node.y).sort((a, b) => a - b);
      const loIdx = Math.floor(measured.length * 0.01);
      const hiIdx = Math.min(measured.length - 1, Math.ceil(measured.length * 0.99));
      const xLo = xs[loIdx], xHi = xs[hiIdx], yLo = ys[loIdx], yHi = ys[hiIdx];
      const core = measured.filter(({ node }) => node.x >= xLo && node.x <= xHi && node.y >= yLo && node.y <= yHi);
      if (core.length > 20) framed = core;
    }

    const boundsAt = (k: number) => {
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      const radiusScale = k ** (large ? 0.44 : 0.55);
      for (const { node, halfLabelW } of framed) {
        const r = Math.max(large ? 1.6 : 3.5, node.r * radiusScale);
        const halfW = large ? r : Math.max(r, halfLabelW);
        const cx = node.x * k;
        const cy = node.y * k;
        minX = Math.min(minX, cx - halfW);
        maxX = Math.max(maxX, cx + halfW);
        minY = Math.min(minY, cy - r);
        maxY = Math.max(maxY, cy + r + (large ? 4 : 5 + labelH));
      }
      return { minX, maxX, minY, maxY, w: maxX - minX, h: maxY - minY };
    };

    let lo = 0.0001;
    let hi = 2.2;
    for (let step = 0; step < 24; step++) {
      const mid = (lo + hi) / 2;
      const box = boundsAt(mid);
      if (box.w <= availW && box.h <= availH) lo = mid;
      else hi = mid;
    }
    const k = clamp(lo, 0.0001, 2.2);
    const box = boundsAt(k);
    const to = {
      k,
      x: marginX + (availW - box.w) / 2 - box.minX,
      y: marginTop + (availH - box.h) / 2 - box.minY,
    };
    this.clearLostTimer();
    if (animate) this.animateView(to);
    else { this.view = to; this.requestDraw(); }
  }

  zoomBy(factor: number, cx = this.width / 2, cy = this.height / 2) {
    const k = clampGraphZoom(this.view.k * factor);
    const world = this.toWorld(cx, cy);
    this.view = { k, x: cx - world.x * k, y: cy - world.y * k };
    this.fitAfterSettle = false;
    this.tween = null;
    this.clearLostTimer();
    this.markManualCamera();
    if (this.viewportLost) this.scheduleLostRecenter();
    this.emitHover();
    this.requestDraw();
  }

  private centerOn(id: string, minZoom = 0.9) {
    const node = this.nodes.get(id);
    if (!node) return;
    const k = Math.max(this.view.k, minZoom);
    // On narrow screens the inspector covers the bottom, so aim a little higher.
    const cy = this.width < 720 ? this.height * 0.3 : this.height / 2;
    const cx = this.width >= 960 ? (this.width - 380) / 2 : this.width / 2;
    this.animateView({ k, x: cx - node.x * k, y: cy - node.y * k });
  }

  // ---------- Simulation ----------

  private layoutData() {
    const positions = Object.create(null) as GraphPositions;
    for (const node of this.list) positions[node.id] = [node.x, node.y];
    const edges = this.edges.map(({ source, target, similarity, external }) =>
      ({ source: source.id, target: target.id, similarity, external }));
    return createLayoutData(this.list, edges, positions);
  }

  private invalidatePhysics() {
    this.revision++;
    this.running = false;
    this.physicsReady = false;
    this.fallbackLayout = null;
    this.pendingDrag = undefined;
  }

  private initPhysics() {
    if (this.physicsReady) return;
    if (!this.worker && !this.workerUnavailable) {
      try {
        this.worker = new Worker(new URL("./physics.worker.ts", import.meta.url), { type: "module" });
        this.worker.onmessage = this.receiveFrame;
        this.worker.onerror = (error) => { error.preventDefault(); this.useFallback(); };
        this.worker.onmessageerror = () => this.useFallback();
      } catch {
        this.workerUnavailable = true;
      }
    }
    const data = this.layoutData();
    if (this.worker) {
      const command: PhysicsCommand = { type: "init", data };
      this.worker.postMessage(command, [
        data.positions.buffer, data.endpoints.buffer, data.similarities.buffer,
        data.externalNodes.buffer, data.externalEdges.buffer,
      ]);
    } else {
      this.fallbackLayout = new GraphLayout(data);
    }
    this.physicsReady = true;
  }

  private useFallback() {
    const wasRunning = this.running;
    const drag = this.pendingDrag;
    this.worker?.terminate();
    this.worker = null;
    this.workerUnavailable = true;
    this.inFlight = false;
    this.invalidatePhysics();
    if (this.buildState) {
      this.syncBuildPhysics(0.55);
      const node = this.gesture?.node;
      if (node && this.gesture?.moved) this.queueDrag(node, true);
      else this.pendingDrag = drag;
      return;
    }
    if (!wasRunning) return;
    this.heat(0.5);
    const node = this.gesture?.node;
    if (node && this.gesture?.moved) this.queueDrag(node, true);
    else this.pendingDrag = drag;
  }

  private heat(heat: number, limit = WARM_TICK_LIMIT) {
    if (!this.list.length) return;
    this.initPhysics();
    this.revision++;
    this.running = true;
    const { forces, minSimilarity } = this;
    const command: PhysicsCommand = { type: "configure", forces, minSimilarity, heat, limit };
    this.worker?.postMessage(command);
    this.fallbackLayout?.configure(forces, minSimilarity);
    this.fallbackLayout?.reheat(heat, limit);
    this.wake();
  }

  private queueDrag(node: Node, pinned: boolean) {
    if (!this.physicsReady) this.heat(0.28);
    if (!pinned) this.revision++;
    this.pendingDrag = { index: node.index, x: node.x, y: node.y, pinned };
    this.running = true;
    this.wake();
  }

  private applyPositions(positions: Float32Array) {
    const pin = this.gesture?.moved ? this.gesture.node : undefined;
    const pending = this.buildState?.pendingSpawnIndices;
    if (this.buildState) {
      const { order, revealed } = this.buildState;
      for (let i = 0; i < revealed; i++) {
        const node = order[i];
        if (node === pin || pending?.has(node.index)) continue;
        node.x = positions[node.index * 2];
        node.y = positions[node.index * 2 + 1];
      }
      return;
    }
    for (const node of this.list) {
      if (node === pin) continue;
      node.x = positions[node.index * 2];
      node.y = positions[node.index * 2 + 1];
    }
  }

  private receiveFrame = ({ data }: MessageEvent<PhysicsFrame>) => {
    this.inFlight = false;
    this.buffer = data.positions.buffer;
    if (this.revision === data.revision) this.applyFrame(data.positions, data.active);
    if (this.running || (this.buildState?.pendingSpawns.length ?? 0) > 0) this.wake();
  };

  private applyFrame(positions: Float32Array, active: boolean) {
    this.applyPositions(positions);
    this.running = active || !!this.pendingDrag || (this.buildState?.pendingSpawns.length ?? 0) > 0;
    if (!this.running) {
      if (this.fitAfterSettle) this.fit(false);
      if (this.hovered && !this.reduced) this.emitHover();
    }
    if (!this.reduced || !this.running) this.requestDraw();
  }

  private stepPhysics() {
    if (this.inFlight) return;
    const build = this.buildState;
    if (build && build.pendingSpawns.length > 0) {
      const spawns = build.pendingSpawns;
      const heat = build.pendingHeat || 0.55;
      build.pendingSpawns = [];
      build.pendingSpawnIndices.clear();
      build.pendingHeat = 0;
      this.worker?.postMessage({ type: "build_spawn", spawns, heat } satisfies PhysicsCommand);
      this.fallbackLayout?.spawnNodes(spawns, heat);
      this.running = true;
    }
    if (!this.running) return;
    const drag = this.pendingDrag;
    this.pendingDrag = undefined;
    if (this.worker) {
      const bytes = this.list.length * 2 * Float32Array.BYTES_PER_ELEMENT;
      const buffer = this.buffer?.byteLength === bytes ? this.buffer : new ArrayBuffer(bytes);
      this.buffer = null;
      this.inFlight = true;
      const command: PhysicsCommand = { type: "step", revision: this.revision, buffer, drag };
      this.worker.postMessage(command, [buffer]);
    } else if (this.fallbackLayout) {
      if (drag) this.fallbackLayout.move(drag.index, drag.x, drag.y, drag.pinned);
      this.fallbackLayout.tick();
      this.applyFrame(this.fallbackLayout.positions, this.fallbackLayout.active);
    }
  }

  private wake() {
    if (!this.frame) this.frame = requestAnimationFrame(this.step);
  }

  requestDraw() {
    this.needsDraw = true;
    this.wake();
  }

  private step = (now: number) => {
    this.frame = 0;
    let active = this.stepLiveBuild(now);
    this.stepPhysics();
    if (this.tween) {
      const t = clamp((now - this.tween.start) / 420, 0, 1);
      const ease = 1 - (1 - t) ** 3;
      const { from, to } = this.tween;
      this.view = { k: from.k + (to.k - from.k) * ease, x: from.x + (to.x - from.x) * ease, y: from.y + (to.y - from.y) * ease };
      if (t < 1) active = true; else { this.tween = null; this.emitHover(); }
      this.needsDraw = true;
    }
    // In reduced-motion mode, redraw for input and once the layout has settled.
    if (this.needsDraw && this.width && this.height) {
      this.needsDraw = false;
      this.draw();
      if (this.reduced && this.hovered) this.emitHover();
    }
    if (active || ((this.running || (this.buildState?.pendingSpawns.length ?? 0) > 0) && !this.inFlight)) this.wake();
  };

  // ---------- Pointer ----------

  private isHidden(node: Node | undefined) {
    if (!node || this.hidden.has(node.kind)) return true;
    return this.buildState !== null && !this.buildState.visibleSet.has(node.id);
  }

  private nodeAt(x: number, y: number) {
    let best: Node | null = null;
    let bestDistance = Infinity;
    for (const node of this.drawnNodes) {
      if (this.isHidden(node)) continue;
      const distance = (node.drawX - x) ** 2 + (node.drawY - y) ** 2;
      if (distance <= (node.drawR + 6) ** 2 && distance < bestDistance) {
        best = node;
        bestDistance = distance;
      }
    }
    return best;
  }

  private local(event: PointerEvent | WheelEvent) {
    const rect = this.canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  private setHover(id: string | null) {
    if (this.hovered === id) return;
    this.hovered = id;
    this.canvas.style.cursor = id ? "pointer" : "";
    this.emitHover();
    this.requestDraw();
  }

  private emitHover() {
    const point = this.hovered && !this.gesture ? this.screenOf(this.hovered) : null;
    this.callbacks.onHover(point && this.hovered ? { id: this.hovered, ...point } : null);
  }

  private onPointerDown(event: PointerEvent) {
    if (this.pointers.size >= 2 || (event.button !== 0 && event.pointerType === "mouse")) return;
    const point = this.local(event);
    this.canvas.setPointerCapture(event.pointerId);
    this.pointers.set(event.pointerId, point);
    this.fitAfterSettle = false;
    this.tween = null;
    this.clearLostTimer();
    if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      if (this.gesture?.node && this.gesture.moved) this.queueDrag(this.gesture.node, false);
      this.gesture = { kind: "pinch", startX: point.x, startY: point.y, moved: true, distance: Math.hypot(a.x - b.x, a.y - b.y) };
      return;
    }
    const node = this.nodeAt(point.x, point.y);
    this.gesture = { kind: node ? "node" : "pan", node: node ?? undefined, startX: point.x, startY: point.y, moved: false };
    this.callbacks.onHover(null);
  }

  private onPointerMove(event: PointerEvent) {
    const point = this.local(event);
    const last = this.pointers.get(event.pointerId);
    const gesture = this.gesture;
    if (!gesture || !last) {
      if (event.pointerType === "mouse") this.setHover(this.nodeAt(point.x, point.y)?.id ?? null);
      return;
    }
    this.pointers.set(event.pointerId, point);
    if (gesture.kind === "pinch") {
      const [a, b] = [...this.pointers.values()];
      if (!a || !b) return;
      const distance = Math.hypot(a.x - b.x, a.y - b.y);
      if (distance > 0 && gesture.distance) this.zoomBy(distance / gesture.distance, (a.x + b.x) / 2, (a.y + b.y) / 2);
      gesture.distance = distance;
      return;
    }
    if (!gesture.moved && Math.hypot(point.x - gesture.startX, point.y - gesture.startY) < tapSlop) return;
    gesture.moved = true;
    if (gesture.kind === "pan") {
      this.view.x += point.x - last.x;
      this.view.y += point.y - last.y;
      this.markManualCamera();
      this.clearLostTimer();
      this.requestDraw();
    } else if (gesture.node) {
      const world = this.toWorld(point.x, point.y);
      gesture.node.x = world.x;
      gesture.node.y = world.y;
      this.queueDrag(gesture.node, true);
      this.requestDraw();
    }
  }

  private onPointerUp(event: PointerEvent) {
    if (!this.pointers.delete(event.pointerId)) return;
    const gesture = this.gesture;
    if (this.pointers.size) {
      // Pinch ended with one finger still down: continue as a pan from here.
      const [rest] = this.pointers.values();
      this.gesture = { kind: "pan", startX: rest.x, startY: rest.y, moved: true };
      return;
    }
    this.gesture = null;
    if (!gesture) return;
    if (gesture.node && gesture.moved) this.queueDrag(gesture.node, false);
    if (gesture.moved) {
      this.requestDraw();
      if (this.viewportLost) this.scheduleLostRecenter();
    }
    if (event.type === "pointerup" && !gesture.moved) {
      const id = gesture.node?.id ?? null;
      this.selected = id;
      this.callbacks.onSelect(id);
      this.requestDraw();
    }
    const point = this.local(event);
    if (event.pointerType === "mouse") this.setHover(this.nodeAt(point.x, point.y)?.id ?? null);
    this.emitHover();
  }

  private onPointerLeave(event: PointerEvent) {
    if (event.pointerType === "mouse" && !this.gesture) this.setHover(null);
  }

  private onWheel(event: WheelEvent) {
    event.preventDefault();
    const point = this.local(event);
    const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
    this.zoomBy(Math.exp(-delta * (event.ctrlKey ? 0.01 : 0.0016)), point.x, point.y);
  }

  private onKeyDown(event: KeyboardEvent) {
    const pan = 60;
    const actions: Record<string, () => void> = {
      "+": () => this.zoomBy(1.25), "=": () => this.zoomBy(1.25), "-": () => this.zoomBy(0.8), "0": () => this.fit(),
      ArrowLeft: () => { this.view.x += pan; this.markManualCamera(); },
      ArrowRight: () => { this.view.x -= pan; this.markManualCamera(); },
      ArrowUp: () => { this.view.y += pan; this.markManualCamera(); },
      ArrowDown: () => { this.view.y -= pan; this.markManualCamera(); },
      Escape: () => { this.selected = null; this.callbacks.onSelect(null); },
    };
    const action = actions[event.key];
    if (!action) return;
    event.preventDefault();
    this.fitAfterSettle = false;
    action();
    if (this.viewportLost) this.scheduleLostRecenter();
    this.emitHover();
    this.requestDraw();
  }

  // ---------- Drawing ----------

  private readPalette(): Palette {
    const style = getComputedStyle(this.canvas);
    const read = (name: string) => style.getPropertyValue(name).trim();
    return {
      surface: read("--paper-raised"), ink: read("--ink"), ink2: read("--ink-2"), ink3: read("--ink-3"),
      reviewed: read("--accent"), pending: read("--pending"), queued: read("--queued"), external: read("--external"),
      edge: read("--graph-edge"), focusEdge: read("--graph-edge-focus"), sans: read("--sans"), mono: read("--mono"),
    };
  }

  private nodeStyle(node: Node) {
    switch (node.kind) {
      case "reviewed": return NodeStyle.Reviewed;
      case "pending_review": return NodeStyle.Pending;
      case "listen_to": return NodeStyle.Queued;
      case "external": return node.added ? NodeStyle.ExternalAdded : NodeStyle.External;
    }
  }

  private draw() {
    const palette = this.palette ??= this.readPalette();
    const { ctx, view, width, height, drawnNodes, labelNodes, near, focusedEdges } = this;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const focus = this.hovered ?? this.selected;
    const vibe = this.matches.size > 0;
    const large = this.list.length > 250;
    const sparse = this.list.length <= 24;
    const radiusScale = view.k ** (large ? 0.44 : 0.55);
    const renderer = this.gpuRenderer ?? this.canvasRenderer;
    const build = this.buildState;
    const edgeList = build ? build.revealedEdges : this.edges;
    const nodeLimit = build ? build.revealed : this.list.length;
    renderer.begin({ width, height, palette, large, dim: !!focus || vibe, zoom: view.k,
      edgeCapacity: this.edges.length, nodeCapacity: this.list.length });

    near.clear();
    if (focus) {
      near.add(focus);
      const focusNode = build ? this.nodes.get(focus) : undefined;
      if (build && focusNode && this.isHidden(focusNode)) {
        for (let i = 0; i < this.edges.length; i++) {
          const edge = this.edges[i];
          if (!edge.external && edge.similarity < this.minSimilarity) continue;
          if (edge.source.id === focus) {
            if (build.visibleSet.has(edge.target.id)) near.add(edge.target.id);
          } else if (edge.target.id === focus) {
            if (build.visibleSet.has(edge.source.id)) near.add(edge.source.id);
          }
        }
      }
    }
    drawnNodes.length = labelNodes.length = focusedEdges.length = 0;
    const baseMinR = large ? 1.6 : 3.5;
    const minR = view.k < 0.02 ? Math.max(0.45, baseMinR * (view.k / 0.02)) : baseMinR;
    let visibleTotal = 0;
    let inViewportCount = 0;
    const nodeSource = build ? build.order : this.list;
    for (let i = 0; i < nodeLimit; i++) {
      const node = nodeSource[i];
      if (this.hidden.has(node.kind)) continue;
      visibleTotal++;
      const x = node.drawX = node.x * view.k + view.x;
      const y = node.drawY = node.y * view.k + view.y;
      const r = node.drawR = Math.max(minR, node.r * radiusScale);
      if (isNodeInViewport(x, y, r, width, height)) inViewportCount++;
      const pad = Math.max(40, r + 8);
      if (x >= -pad && x <= width + pad && y >= -pad && y <= height + pad) drawnNodes.push(node);
    }
    this.updateViewportLost(visibleTotal > 0 && inViewportCount === 0 && !this.tween);

    for (let i = 0; i < edgeList.length; i++) {
      const edge = edgeList[i];
      if (!build && !edge.external && edge.similarity < this.minSimilarity) continue;
      const { source, target } = edge;
      const focused = !!focus && (source.id === focus || target.id === focus);
      if (focused) { near.add(source.id); near.add(target.id); }
      if (!build && (this.hidden.has(source.kind) || this.hidden.has(target.kind))) continue;
      const ax = source.drawX, ay = source.drawY, bx = target.drawX, by = target.drawY;
      // Keep lines whose endpoints straddle the viewport.
      if ((ax < -2 && bx < -2) || (ax > width + 2 && bx > width + 2)
        || (ay < -2 && by < -2) || (ay > height + 2 && by > height + 2)) continue;
      if (focused || edge.external) {
        focusedEdges.push(edge);
      } else {
        const style = !large || edge.similarity >= 0.72 ? EdgeStyle.Strong
          : edge.similarity >= 0.55 ? EdgeStyle.Medium : EdgeStyle.Weak;
        renderer.edge(ax, ay, bx, by, style);
      }
    }
    for (const edge of focusedEdges) {
      const { source, target } = edge;
      const style = !edge.external ? EdgeStyle.Focused
        : !focus || source.id === focus || target.id === focus ? EdgeStyle.External : EdgeStyle.ExternalDim;
      renderer.edge(source.drawX, source.drawY, target.drawX, target.drawY, style);
    }

    for (const node of drawnNodes) {
      const selected = node.id === this.selected;
      const hovered = node.id === this.hovered;
      const match = this.matches.get(node.id);
      const dim = (focus && !near.has(node.id)) || (vibe && match === undefined && !selected && !hovered);
      node.alpha = dim ? 0.2 : 1;
      const style = this.nodeStyle(node);
      renderer.node(node.drawX, node.drawY, node.drawR, style, node.alpha, selected ? 2.2 : hovered ? 1.4 : 0, match !== undefined);
      node.priority = selected ? 1e7 : hovered ? 1e6 : node.kind === "external" ? 1e5 : match !== undefined ? 1e4 + match * 100
        : focus && near.has(node.id) ? 1e3 + node.degree : node.degree * 10 + node.r;
      if (sparse || node.priority >= 1e3 || view.k >= labelZoom || node.degree >= 3) labelNodes.push(node);
    }
    renderer.end();

    this.drawAnnotations(palette);
    this.drawLabels(palette, sparse, large);
  }

  private drawAnnotations(palette: Palette) {
    const { ctx, view, width, height } = this;
    if (view.k >= 0.7) {
      ctx.font = `600 10px ${palette.mono}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (const { source, target, external, similarity } of this.focusedEdges) {
        if (external) continue;
        const x = (source.drawX + target.drawX) / 2;
        const y = (source.drawY + target.drawY) / 2;
        if (x < -20 || x > width + 20 || y < -7 || y > height + 7) continue;
        const text = `${Math.round(similarity * 100)}%`;
        const w = ctx.measureText(text).width + 8;
        ctx.globalAlpha = 0.95;
        ctx.fillStyle = palette.surface;
        ctx.beginPath();
        ctx.roundRect(x - w / 2, y - 7, w, 14, 4);
        ctx.fill();
        ctx.fillStyle = palette.ink2;
        ctx.fillText(text, x, y + 0.5);
      }
    }
    for (const node of this.drawnNodes) {
      if (node.kind !== "external") continue;
      const { drawX: x, drawY: y, drawR: r } = node;
      const arm = Math.max(1.8, r * 0.45);
      ctx.beginPath();
      if (node.added) {
        ctx.moveTo(x - arm, y);
        ctx.lineTo(x - arm * 0.2, y + arm * 0.7);
        ctx.lineTo(x + arm, y - arm * 0.6);
      } else {
        ctx.moveTo(x - arm, y);
        ctx.lineTo(x + arm, y);
        ctx.moveTo(x, y - arm);
        ctx.lineTo(x, y + arm);
      }
      ctx.strokeStyle = nodeColor(palette, this.nodeStyle(node));
      ctx.globalAlpha = node.alpha;
      ctx.lineWidth = 1.4;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  private drawLabels(palette: Palette, sparse: boolean, large: boolean) {
    const { ctx, width, height, labelNodes, labelGrid } = this;
    if (!labelNodes.length) return;
    const fastBuild = this.buildState?.status === "running" && this.buildState.rate >= 40;
    const gesturing = large && (Boolean(this.gesture?.moved) || Boolean(this.tween));
    const candidatesToSort = fastBuild
      ? labelNodes.filter((node) => node.priority >= 1e4)
      : gesturing
        ? labelNodes.filter((node) => node.priority >= 1e3)
        : labelNodes;
    if (!candidatesToSort.length) return;
    candidatesToSort.sort((a, b) => b.priority - a.priority);
    labelGrid.build(this.drawnNodes, width, height);
    const placed: Box[] = [];
    const moving = large && ((this.running && !this.reduced) || this.tween || this.gesture?.moved);
    const limit = fastBuild ? 12 : gesturing ? 16 : moving ? 80 : 260;
    const attempts = Math.min(candidatesToSort.length, fastBuild ? 24 : gesturing ? 32 : moving ? 200 : 600);
    const labelClashes = (box: Box) =>
      placed.some((other) => box.x < other.x + other.w + 3 && box.x + box.w + 3 > other.x && box.y < other.y + other.h + 3 && box.y + box.h + 3 > other.y);

    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const normalFont = `500 11px ${palette.sans}`;
    const focusedFont = `700 12.5px ${palette.sans}`;
    let activeFont = "";
    for (let i = 0; i < attempts; i++) {
      if (placed.length >= limit) break;
      const label = candidatesToSort[i];
      const strong = label.priority >= 1e6;
      const text = label.label;
      const font = strong ? focusedFont : normalFont;
      if (font !== activeFont) ctx.font = activeFont = font;
      const textWidth = strong ? (label.focusedLabelWidth ??= ctx.measureText(text).width)
        : (label.labelWidth ??= ctx.measureText(text).width);
      const w = Math.min(textWidth + 10, width - 8);
      if (w <= 10 || height < 26) continue;
      const h = strong ? 18 : 16;
      const gap = 5;
      const candidates = [
        { x: label.drawX - w / 2, y: label.drawY + label.drawR + gap, w, h },
        { x: label.drawX - w / 2, y: label.drawY - label.drawR - gap - h, w, h },
        { x: label.drawX + label.drawR + gap + 1, y: label.drawY - h / 2, w, h },
        { x: label.drawX - label.drawR - gap - 1 - w, y: label.drawY - h / 2, w, h },
      ];
      if (sparse) {
        for (const rows of [1, 2, 3, 4]) {
          for (const shift of [0, -w / 2, w / 2]) {
            candidates.push(
              { ...candidates[0], x: candidates[0].x + shift, y: candidates[0].y + rows * h },
              { ...candidates[1], x: candidates[1].x + shift, y: candidates[1].y - rows * h },
            );
          }
        }
      }
      for (const candidate of candidates) candidate.x = clamp(candidate.x, 4, width - w - 4);

      let chosen: { x: number; y: number; w: number; h: number } | null = null;
      for (const candidate of candidates) {
        if (candidate.y < 4 || candidate.y + h > height - 4) continue;
        if (labelGrid.hits(candidate) > 0) continue;
        if (labelClashes(candidate)) continue;
        chosen = candidate;
        break;
      }
      if (!chosen && strong) {
        // Selected or hovered label still gets drawn, picking the candidate with fewest node overlaps.
        let bestHits = Infinity;
        for (const candidate of candidates) {
          const clamped = { ...candidate, y: clamp(candidate.y, 4, height - h - 4) };
          const hits = labelGrid.hits(clamped, false);
          if (hits < bestHits) { bestHits = hits; chosen = clamped; }
        }
      }
      if (!chosen) continue;

      placed.push(chosen);
      ctx.globalAlpha = label.alpha * 0.9;
      ctx.fillStyle = palette.surface;
      ctx.beginPath(); ctx.roundRect(chosen.x, chosen.y, w, h, 5); ctx.fill();
      ctx.globalAlpha = label.alpha;
      ctx.fillStyle = label.kind === "external" ? palette.external : strong ? palette.ink : palette.ink2;
      ctx.fillText(text, chosen.x + w / 2, chosen.y + (strong ? 3 : 2.5), w - 10);
    }
    ctx.globalAlpha = 1;
  }
}
