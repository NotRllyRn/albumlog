import {
  atlasNodeRadius, atlasNodeScore, atlasOverviewFactor, atlasWeightNorm,
  defaultAtlasForces, pickAtlasLabelPlacement, selectAtlasLandmarks,
  type AtlasBox, type AtlasDisc, type AtlasLandmarkCandidate, type AtlasVariant,
} from "@/lib/atlas-layout";
import {
  createLayoutData, GraphLayout, hasGraphPosition, WARM_TICK_LIMIT, type GraphPositions,
} from "@/lib/graph-layout";

import {
  clampGraphZoom, isNodeInViewport, LOST_RECENTER_MS,
} from "./graph/graph-engine";
import { clamp } from "./graph/graph-renderer";

export { atlasNodeRadius, atlasNodeScore, defaultAtlasForces, type AtlasVariant };

export type AtlasSpriteSpec = {
  url: string;
  tileSize: number;
  cols: number;
};

export type AtlasNodeInput = {
  id: string;
  slug: string;
  label: string;
  subtitle: string;
  count: number;
  weight: number;
  tone: string;
  hue: number;
  initials: string;
  imageUrl: string | null;
  spriteIndex?: number | null;
  x?: number;
  y?: number;
};

export type AtlasEdgeInput = {
  source: string;
  target: string;
  similarity: number;
  shared: number;
};

export type AtlasHover = {
  id: string;
  x: number;
  y: number;
} | null;

type Node = AtlasNodeInput & {
  index: number;
  x: number;
  y: number;
  r: number;
  weightNorm: number;
  degree: number;
  scale: number;
  animR: number | null;
  landmark: boolean;
  drawX: number;
  drawY: number;
  drawR: number;
  labelWidth?: number;
};

type Edge = {
  source: Node;
  target: Node;
  similarity: number;
  shared: number;
};

type View = { x: number; y: number; k: number };

type Palette = {
  dark: boolean;
  paper: string;
  surface: string;
  ink: string;
  ink2: string;
  ink3: string;
  accent: string;
  line: string;
  edge: string;
  edgeFocus: string;
  sans: string;
  mono: string;
};

type Callbacks = {
  onHover: (hover: AtlasHover) => void;
  onSelect: (id: string | null) => void;
  onViewportLost?: (lost: boolean) => void;
};

const tapSlop = 5;
const maxCachedImages = 260;
const maxFrameImages = 180;

function readPalette(canvas: HTMLCanvasElement): Palette {
  const styles = getComputedStyle(canvas);
  const read = (name: string, fallback: string) => styles.getPropertyValue(name).trim() || fallback;
  const dark = document.documentElement.dataset.theme === "dark"
    || document.documentElement.classList.contains("dark");
  return {
    dark,
    paper: read("--paper", dark ? "#141311" : "#f4f1ea"),
    surface: read("--paper-raised", dark ? "#1c1b18" : "#fbf9f4"),
    ink: read("--ink", dark ? "#f1ece2" : "#141311"),
    ink2: read("--ink-2", dark ? "#bab2a4" : "#4b463e"),
    ink3: read("--ink-3", dark ? "#8f8778" : "#6f685c"),
    accent: read("--accent", dark ? "#ef735a" : "#a93c26"),
    line: read("--line-strong", dark ? "#464137" : "#c3b9a5"),
    edge: read("--graph-edge", dark ? "rgb(161 161 170 / 0.28)" : "rgb(75 85 99 / 0.26)"),
    edgeFocus: read("--graph-edge-focus", dark ? "rgb(239 115 90 / 0.85)" : "rgb(169 60 38 / 0.82)"),
    sans: read("--sans", "system-ui, sans-serif"),
    mono: read("--mono", "ui-monospace, monospace"),
  };
}

function truncateLabel(text: string, maxChars: number) {
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

/** Center-crop an image cleanly into a circular disc without stretching aspect ratios. */
function drawImageCover(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  x: number,
  y: number,
  r: number,
) {
  const nw = img.naturalWidth || img.width;
  const nh = img.naturalHeight || img.height;
  if (!nw || !nh) return;
  const side = Math.min(nw, nh);
  const sx = (nw - side) / 2;
  const sy = (nh - side) / 2;
  ctx.drawImage(img, sx, sy, side, side, x - r, y - r, r * 2, r * 2);
}

type ImageEntry = {
  img: HTMLImageElement;
  state: "loading" | "ready" | "error";
};

export class AtlasCanvasEngine {
  private readonly ctx: CanvasRenderingContext2D;
  private readonly observer: ResizeObserver;
  private readonly reduced: boolean;
  private readonly cleanup: (() => void)[] = [];
  private readonly images = new Map<string, ImageEntry>();
  private spriteSpec: AtlasSpriteSpec | null = null;
  private spriteEntry: ImageEntry | null = null;

  private nodes = new Map<string, Node>();
  private list: Node[] = [];
  private edges: Edge[] = [];
  private drawnNodes: Node[] = [];
  private layout: GraphLayout | null = null;
  private view: View = { x: 0, y: 0, k: 1 };
  private fittedK = 0.02;
  private width = 0;
  private height = 0;
  private dpr = 1;
  private frame = 0;
  private needsDraw = false;
  private fitted = false;
  private fitAfterSettle = false;
  private followId: string | null = null;
  private settleTimer: number | null = null;
  private disposed = false;
  private tween: { from: View; to: View; start: number } | null = null;
  private palette: Palette | null = null;
  private selected: string | null = null;
  private hovered: string | null = null;
  private matches = new Set<string>();
  private pointers = new Map<number, { x: number; y: number }>();
  private gesture: { kind: "pan" | "node" | "pinch"; node?: Node; startX: number; startY: number; moved: boolean; distance?: number } | null = null;
  private viewportLost = false;
  private lostTimer: number | null = null;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly variant: AtlasVariant,
    private readonly callbacks: Callbacks,
  ) {
    this.ctx = canvas.getContext("2d")!;
    this.reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(canvas);
    this.listen("pointerdown", this.onPointerDown);
    this.listen("pointermove", this.onPointerMove);
    this.listen("pointerup", this.onPointerUp);
    this.listen("pointercancel", this.onPointerUp);
    this.listen("lostpointercapture", this.onPointerUp);
    this.listen("pointerleave", this.onPointerLeave);
    this.listen("wheel", this.onWheel, { passive: false });
    this.listen("keydown", this.onKeyDown);
    this.resize();
  }

  private listen<K extends keyof HTMLElementEventMap>(
    type: K,
    handler: (event: HTMLElementEventMap[K]) => void,
    options?: AddEventListenerOptions,
  ) {
    const bound = handler.bind(this) as EventListener;
    this.canvas.addEventListener(type, bound, options);
    this.cleanup.push(() => this.canvas.removeEventListener(type, bound, options));
  }

  destroy() {
    this.disposed = true;
    cancelAnimationFrame(this.frame);
    this.clearLostTimer();
    this.clearSettleTimer();
    this.observer.disconnect();
    this.images.clear();
    this.spriteSpec = null;
    this.spriteEntry = null;
    for (const remove of this.cleanup) remove();
  }

  private clearSettleTimer() {
    if (this.settleTimer !== null) {
      window.clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
  }

  invalidateTheme() {
    this.palette = null;
    for (const node of this.list) node.labelWidth = undefined;
    this.requestDraw();
  }

  setData(
    inputNodes: readonly AtlasNodeInput[],
    inputEdges: readonly AtlasEdgeInput[],
    sprite: AtlasSpriteSpec | null = null,
  ) {
    this.loadSprite(sprite);
    const map = new Map<string, Node>();
    let missingPositions = false;
    const list: Node[] = inputNodes.map((item, index) => {
      const hasPos = hasGraphPosition(item.x, item.y);
      if (!hasPos) missingPositions = true;
      const node: Node = {
        ...item,
        index,
        x: hasPos ? item.x! : 0,
        y: hasPos ? item.y! : 0,
        r: 18,
        weightNorm: 0,
        degree: 0,
        scale: 1,
        animR: null,
        landmark: false,
        drawX: 0,
        drawY: 0,
        drawR: 0,
      };
      map.set(item.id, node);
      return node;
    });

    const edges: Edge[] = [];
    for (const e of inputEdges) {
      const source = map.get(e.source);
      const target = map.get(e.target);
      if (!source || !target || source === target) continue;
      edges.push({ source, target, similarity: e.similarity, shared: e.shared });
      source.degree++;
      target.degree++;
    }

    // Compute perceptual radii AFTER degrees are known so well-connected hubs stand out cleanly.
    let maxScore = 1;
    let maxWeight = 1;
    for (const node of list) {
      const s = atlasNodeScore(node.weight, node.degree, this.variant);
      if (s > maxScore) maxScore = s;
      if (node.weight > maxWeight) maxWeight = node.weight;
    }
    for (const node of list) {
      node.r = atlasNodeRadius(node.weight, maxScore, this.variant, node.degree);
      node.weightNorm = atlasWeightNorm(node.weight, maxWeight);
    }

    this.nodes = map;
    this.list = list;
    this.edges = edges;
    if (this.selected && !map.has(this.selected)) this.selected = null;
    if (this.hovered && !map.has(this.hovered)) this.setHover(null);

    this.clearSettleTimer();
    this.followId = null;

    if (!missingPositions) {
      // Server already supplied settled positions — render instantly with zero physics startup cost.
      this.layout = null;
      this.fitted = false;
      this.fitAfterSettle = false;
      this.fit(false);
      this.requestDraw();
      return;
    }

    const layout = this.createLayout(false);
    layout.reheat(1, this.variant === "genre" ? 550 : 420);
    const deadline = performance.now() + 16;
    const maxInitialTicks = 60;
    for (let t = 0; t < maxInitialTicks && layout.active; t++) {
      layout.tick();
      if (performance.now() >= deadline) break;
    }
    this.layout = layout;
    this.syncPositions();
    this.fitted = false;
    this.fitAfterSettle = layout.active;
    this.fit(false, layout.active);
    if (this.reduced && layout.active) {
      this.scheduleReducedSettle();
    }
    this.requestDraw();
  }

  private createLayout(useCurrentPositions: boolean) {
    let previous: GraphPositions | undefined;
    if (useCurrentPositions) {
      previous = Object.create(null) as GraphPositions;
      for (const node of this.list) previous[node.id] = [node.x, node.y];
    }
    const data = createLayoutData(
      this.list.map((n) => ({ id: n.id })),
      this.edges.map((e) => ({ source: e.source.id, target: e.target.id, similarity: e.similarity })),
      previous,
    );
    const layout = new GraphLayout(data);
    layout.configure(defaultAtlasForces(this.variant), 0);
    return layout;
  }

  private ensureLayout() {
    if (!this.layout && this.list.length) {
      this.layout = this.createLayout(true);
    }
    return this.layout;
  }

  private scheduleReducedSettle() {
    this.clearSettleTimer();
    const runSlice = () => {
      this.settleTimer = null;
      if (this.disposed || !this.layout?.active) return;
      const deadline = performance.now() + 10;
      for (let step = 0; step < 40 && this.layout.active; step++) {
        this.layout.tick();
        if (performance.now() >= deadline) break;
      }
      if (this.layout.active) {
        this.settleTimer = window.setTimeout(runSlice, 0);
      } else {
        this.syncPositions();
        if (this.followId) {
          this.view = this.targetViewFor(this.followId) ?? this.view;
          this.followId = null;
        } else if (this.fitAfterSettle) {
          this.fitAfterSettle = false;
          this.fit(false);
        }
        this.requestDraw();
      }
    };
    this.settleTimer = window.setTimeout(runSlice, 0);
  }

  setMatches(ids: Set<string>) {
    this.matches = ids;
    this.requestDraw();
  }

  select(id: string | null, fly = false) {
    const valid = id && this.nodes.has(id) ? id : null;
    this.selected = valid;
    if (!valid) this.followId = null;
    else if (fly) this.centerOn(valid);
    this.requestDraw();
  }

  flyTo(id: string) {
    if (!this.nodes.has(id)) return;
    this.selected = id;
    this.centerOn(id);
    this.requestDraw();
  }

  private clearLostTimer() {
    if (this.lostTimer !== null) {
      window.clearTimeout(this.lostTimer);
      this.lostTimer = null;
    }
  }

  private scheduleLostRecenter() {
    this.clearLostTimer();
    if (!this.viewportLost || this.gesture || this.tween) return;
    this.lostTimer = window.setTimeout(() => {
      this.lostTimer = null;
      if (this.viewportLost && !this.gesture && !this.tween) {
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
    } else if (this.lostTimer === null && !this.gesture && !this.tween) {
      this.scheduleLostRecenter();
    }
  }

  private syncPositions() {
    if (!this.layout) return;
    const pos = this.layout.positions;
    const pin = this.gesture?.moved ? this.gesture.node : undefined;
    for (let i = 0; i < this.list.length; i++) {
      const node = this.list[i];
      if (node === pin) continue;
      node.x = pos[i * 2];
      node.y = pos[i * 2 + 1];
    }
  }

  private resize() {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    if (rect.width === this.width && rect.height === this.height && dpr === this.dpr) return;
    const before = { w: this.width, h: this.height };
    this.dpr = dpr;
    this.width = rect.width;
    this.height = rect.height;
    this.canvas.width = Math.round(rect.width * dpr);
    this.canvas.height = Math.round(rect.height * dpr);
    if (!this.fitted) this.fit(false, this.fitAfterSettle);
    else {
      this.view.x += (this.width - before.w) / 2;
      this.view.y += (this.height - before.h) / 2;
      this.ensureSelectedClearance(false);
    }
    this.requestDraw();
  }

  private toWorld(x: number, y: number) {
    return { x: (x - this.view.x) / this.view.k, y: (y - this.view.y) / this.view.k };
  }

  private screenOf(id: string) {
    const node = this.nodes.get(id);
    return node ? { x: node.x * this.view.k + this.view.x, y: node.y * this.view.k + this.view.y } : null;
  }

  private animateView(to: View) {
    if (this.reduced) {
      this.view = { ...to };
      this.requestDraw();
      return;
    }
    this.tween = { from: { ...this.view }, to, start: performance.now() };
    this.wake();
  }

  fit(animate = true, keepFollowingSettle = false) {
    if (!this.list.length || !this.width || !this.height) return;
    if (!keepFollowingSettle) {
      this.fitAfterSettle = false;
      this.followId = null;
    }
    this.fitted = true;
    const marginX = 56;
    const marginTop = this.width < 960 ? 114 : 74;
    const marginBottom = this.width < 640 ? 92 : 64;
    const availW = Math.max(80, this.width - marginX * 2);
    const availH = Math.max(80, this.height - marginTop - marginBottom);

    let framed = this.list;
    if (this.list.length > 60) {
      const xs = Float64Array.from(this.list, (n) => n.x).sort();
      const ys = Float64Array.from(this.list, (n) => n.y).sort();
      const lo = Math.floor(this.list.length * 0.02);
      const hi = Math.min(this.list.length - 1, Math.ceil(this.list.length * 0.98));
      const topHubIds = new Set(
        [...this.list]
          .sort((a, b) => b.weight - a.weight || b.degree - a.degree || a.id.localeCompare(b.id))
          .slice(0, 10)
          .map((n) => n.id),
      );
      const core = this.list.filter(
        (n) => topHubIds.has(n.id) || (n.x >= xs[lo] && n.x <= xs[hi] && n.y >= ys[lo] && n.y <= ys[hi]),
      );
      if (core.length > 20) framed = core;
    }

    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const node of framed) {
      if (node.x - node.r < minX) minX = node.x - node.r;
      if (node.x + node.r > maxX) maxX = node.x + node.r;
      if (node.y - node.r < minY) minY = node.y - node.r;
      if (node.y + node.r > maxY) maxY = node.y + node.r;
    }
    const spanX = Math.max(120, maxX - minX + 120);
    const spanY = Math.max(120, maxY - minY + 120);
    const k = clamp(Math.min(availW / spanX, availH / spanY), 0.0001, 2.0);
    this.fittedK = k;
    const midX = (minX + maxX) / 2;
    const midY = (minY + maxY) / 2;
    const to: View = {
      k,
      x: marginX + availW / 2 - midX * k,
      y: marginTop + availH / 2 - midY * k,
    };
    this.clearLostTimer();
    if (animate) this.animateView(to);
    else {
      this.view = to;
      this.requestDraw();
    }
  }

  zoomBy(factor: number, cx = this.width / 2, cy = this.height / 2) {
    const k = clampGraphZoom(this.view.k * factor);
    const world = this.toWorld(cx, cy);
    this.view = { k, x: cx - world.x * k, y: cy - world.y * k };
    this.fitAfterSettle = false;
    this.followId = null;
    this.tween = null;
    this.clearLostTimer();
    if (this.viewportLost) this.scheduleLostRecenter();
    this.emitHover();
    this.requestDraw();
  }

  private flyAnchor() {
    if (this.width < 720) {
      const sheetTop = this.height * 0.3;
      const topBar = Math.min(112, sheetTop * 0.55);
      return {
        cx: this.width / 2,
        cy: Math.max(48, Math.min(sheetTop - 24, (topBar + sheetTop) / 2)),
      };
    }
    return {
      cx: Math.max(80, (this.width - 372) / 2),
      cy: this.height / 2,
    };
  }

  private isObscuredByInspector(x: number, y: number, r: number) {
    if (this.width < 720) {
      return x - r < 8 || x + r > this.width - 8 || y + r > this.height * 0.3 - 12 || y - r < 52;
    }
    return x - r < 8 || x + r > this.width - 372 || y - r < 8 || y + r > this.height - 8;
  }

  private ensureSelectedClearance(animate: boolean) {
    if (!this.selected || !this.width || !this.height) return;
    const node = this.nodes.get(this.selected);
    if (!node) return;
    const sx = node.x * this.view.k + this.view.x;
    const sy = node.y * this.view.k + this.view.y;
    const r = Math.max(12, node.r * this.view.k ** 0.44);
    if (!this.isObscuredByInspector(sx, sy, r)) return;
    const { cx, cy } = this.flyAnchor();
    const k = this.view.k;
    const target: View = { k, x: cx - node.x * k, y: cy - node.y * k };
    this.fitAfterSettle = false;
    this.followId = this.selected;
    if (animate) this.animateView(target);
    else this.view = target;
  }

  private targetViewFor(id: string): View | null {
    const node = this.nodes.get(id);
    if (!node || !this.width || !this.height) return null;
    const targetK = Math.max(this.view.k, this.variant === "genre" ? 0.65 : 0.85);
    const k = clamp(targetK, 0.2, 2.2);
    const { cx, cy } = this.flyAnchor();
    return { k, x: cx - node.x * k, y: cy - node.y * k };
  }

  private centerOn(id: string) {
    const target = this.targetViewFor(id);
    if (!target) return;
    this.fitAfterSettle = false;
    this.followId = id;
    this.animateView(target);
  }

  private wake() {
    if (this.disposed) return;
    if (!this.frame) this.frame = requestAnimationFrame(this.step);
  }

  requestDraw() {
    if (this.disposed) return;
    this.needsDraw = true;
    this.wake();
  }

  private step = (now: number) => {
    this.frame = 0;
    if (this.disposed) return;
    let active = false;
    if (this.layout?.active && !this.reduced) {
      this.layout.tick();
      if (this.layout.active && this.layout.ticks < 180) this.layout.tick();
      this.syncPositions();
      this.needsDraw = true;
      if (this.fitAfterSettle && (!this.layout.active || this.layout.ticks % 12 === 0)) {
        this.fit(false, this.layout.active);
      } else if (this.followId && !this.tween) {
        const node = this.nodes.get(this.followId);
        if (node) {
          const { cx, cy } = this.flyAnchor();
          this.view.x = cx - node.x * this.view.k;
          this.view.y = cy - node.y * this.view.k;
        }
      }
      if (this.layout.active) {
        active = true;
      } else {
        this.fitAfterSettle = false;
        if (this.followId && !this.tween) {
          const node = this.nodes.get(this.followId);
          if (node) {
            const { cx, cy } = this.flyAnchor();
            this.view.x = cx - node.x * this.view.k;
            this.view.y = cy - node.y * this.view.k;
          }
          this.followId = null;
        }
      }
    }
    if (this.tween) {
      if (this.followId) {
        const node = this.nodes.get(this.followId);
        if (node) {
          const { k } = this.tween.to;
          const { cx, cy } = this.flyAnchor();
          this.tween.to = { k, x: cx - node.x * k, y: cy - node.y * k };
        }
      }
      const t = clamp((now - this.tween.start) / 420, 0, 1);
      const ease = 1 - (1 - t) ** 3;
      const { from, to } = this.tween;
      this.view = {
        k: from.k + (to.k - from.k) * ease,
        x: from.x + (to.x - from.x) * ease,
        y: from.y + (to.y - from.y) * ease,
      };
      if (t < 1) active = true;
      else {
        this.tween = null;
        if (!this.layout?.active) this.followId = null;
        this.emitHover();
      }
      this.needsDraw = true;
    }
    if (this.needsDraw && this.width && this.height) {
      this.needsDraw = false;
      if (this.draw()) active = true;
    }
    if (active) this.wake();
  };

  // ---------- Pointer & Keyboard ----------

  private nodeAt(x: number, y: number) {
    let best: Node | null = null;
    let bestDist = Infinity;
    for (let i = this.drawnNodes.length - 1; i >= 0; i--) {
      const node = this.drawnNodes[i];
      const d2 = (node.drawX - x) ** 2 + (node.drawY - y) ** 2;
      const hitR = node.drawR + 6;
      if (d2 <= hitR * hitR && d2 < bestDist) {
        best = node;
        bestDist = d2;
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
    this.followId = null;
    this.tween = null;
    this.clearLostTimer();
    if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      if (this.gesture?.node && this.gesture.moved) {
        this.layout?.move(this.gesture.node.index, this.gesture.node.x, this.gesture.node.y, false);
      }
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
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (dist > 0 && gesture.distance) this.zoomBy(dist / gesture.distance, (a.x + b.x) / 2, (a.y + b.y) / 2);
      gesture.distance = dist;
      return;
    }
    if (!gesture.moved && Math.hypot(point.x - gesture.startX, point.y - gesture.startY) < tapSlop) return;
    gesture.moved = true;
    if (gesture.kind === "pan") {
      this.view.x += point.x - last.x;
      this.view.y += point.y - last.y;
      this.clearLostTimer();
      this.requestDraw();
    } else if (gesture.node) {
      const world = this.toWorld(point.x, point.y);
      gesture.node.x = world.x;
      gesture.node.y = world.y;
      this.ensureLayout()?.move(gesture.node.index, world.x, world.y, true);
      this.requestDraw();
    }
  }

  private onPointerUp(event: PointerEvent) {
    if (!this.pointers.delete(event.pointerId)) return;
    const gesture = this.gesture;
    if (this.pointers.size) {
      const [rest] = this.pointers.values();
      this.gesture = { kind: "pan", startX: rest.x, startY: rest.y, moved: true };
      return;
    }
    this.gesture = null;
    if (!gesture) return;
    if (gesture.node && gesture.moved) {
      this.layout?.move(gesture.node.index, gesture.node.x, gesture.node.y, false);
      this.layout?.reheat(0.24, WARM_TICK_LIMIT);
    }
    if (gesture.moved) {
      this.requestDraw();
      if (this.viewportLost) this.scheduleLostRecenter();
    }
    if (event.type === "pointerup" && !gesture.moved) {
      const id = gesture.node?.id ?? null;
      this.selected = id;
      if (id) this.ensureSelectedClearance(true);
      else this.followId = null;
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
    this.zoomBy(Math.exp(clamp(-delta * 0.0018, -0.35, 0.35)), point.x, point.y);
  }

  private onKeyDown(event: KeyboardEvent) {
    const pan = 84;
    const actions: Record<string, () => void> = {
      ArrowLeft: () => { this.view.x += pan; },
      ArrowRight: () => { this.view.x -= pan; },
      ArrowUp: () => { this.view.y += pan; },
      ArrowDown: () => { this.view.y -= pan; },
      "+": () => this.zoomBy(1.25),
      "=": () => this.zoomBy(1.25),
      "-": () => this.zoomBy(0.8),
      "0": () => this.fit(true),
      Escape: () => { this.selected = null; this.followId = null; this.callbacks.onSelect(null); },
    };
    const action = actions[event.key];
    if (!action) return;
    event.preventDefault();
    if (event.key !== "0" && event.key !== "Escape") {
      this.fitAfterSettle = false;
      this.followId = null;
    }
    action();
    if (this.viewportLost) this.scheduleLostRecenter();
    this.emitHover();
    this.requestDraw();
  }

  // ---------- Image & Sprite Loader ----------

  private loadSprite(spec: AtlasSpriteSpec | null) {
    if (this.spriteSpec?.url === spec?.url) {
      this.spriteSpec = spec;
      return;
    }
    this.spriteSpec = spec;
    this.spriteEntry = null;
    if (!spec) return;
    const img = new Image();
    img.decoding = "async";
    const entry: ImageEntry = { img, state: "loading" };
    this.spriteEntry = entry;
    img.onload = () => {
      if (this.disposed || this.spriteEntry !== entry) return;
      entry.state = "ready";
      this.requestDraw();
    };
    img.onerror = () => {
      if (this.disposed || this.spriteEntry !== entry) return;
      entry.state = "error";
      this.requestDraw();
    };
    img.src = spec.url;
  }

  private drawSpriteTile(ctx: CanvasRenderingContext2D, node: Node, x: number, y: number, r: number): boolean {
    const spec = this.spriteSpec;
    const entry = this.spriteEntry;
    if (!spec || !entry || entry.state !== "ready") return false;
    const idx = node.spriteIndex;
    if (idx == null || idx < 0) return false;
    const col = idx % spec.cols;
    const row = Math.floor(idx / spec.cols);
    const s = spec.tileSize;
    ctx.drawImage(entry.img, col * s, row * s, s, s, x - r, y - r, r * 2, r * 2);
    return true;
  }

  private getImage(url: string | null, activeUrls: Set<string>): HTMLImageElement | null {
    if (!url || !activeUrls.has(url)) return null;
    const existing = this.images.get(url);
    if (existing) {
      return existing.state === "ready" ? existing.img : null;
    }
    if (this.images.size >= maxCachedImages) {
      let evicted = false;
      for (const key of this.images.keys()) {
        if (!activeUrls.has(key)) {
          this.images.delete(key);
          evicted = true;
          break;
        }
      }
      if (!evicted) return null;
    }
    const img = new Image();
    img.decoding = "async";
    const entry: ImageEntry = { img, state: "loading" };
    this.images.set(url, entry);
    img.onload = () => {
      if (this.disposed) return;
      entry.state = "ready";
      this.requestDraw();
    };
    img.onerror = () => {
      entry.state = "error";
    };
    img.src = url;
    return null;
  }

  // ---------- Render ----------

  /** Returns true when smooth hover/selection scale animations still need another frame. */
  private draw(): boolean {
    const palette = this.palette ??= readPalette(this.canvas);
    const { ctx, view, width, height } = this;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const focus = this.hovered ?? this.selected;
    const hasMatches = this.matches.size > 0;
    const overview = atlasOverviewFactor(view.k, this.fittedK);
    const farOutScale = this.fittedK > 0 ? clamp(view.k / (this.fittedK * 0.45), 0.12, 1) : 1;
    const radiusScale = view.k ** (this.variant === "genre" ? 0.50 : 0.52);
    const baseMinR = this.variant === "genre"
      ? 4.0 - 1.5 * overview
      : 3.2 - 1.2 * overview;
    const minR = view.k < 0.02 ? Math.max(0.6, baseMinR * (view.k / 0.02)) : baseMinR;

    // Collect connected neighborhood of focused node first so neighbors get gentle scale & priority.
    const near = new Set<string>();
    if (focus) near.add(focus);
    const focusedEdges: Edge[] = [];
    for (let i = 0; i < this.edges.length; i++) {
      const edge = this.edges[i];
      if (focus && (edge.source.id === focus || edge.target.id === focus)) {
        near.add(edge.source.id);
        near.add(edge.target.id);
        focusedEdges.push(edge);
      }
    }

    const drawn: Node[] = [];
    const restRadii = new Map<string, number>();
    const landmarkCandidates: AtlasLandmarkCandidate[] = [];
    const quietCap = this.variant === "genre" ? 4.4 : 3.5;
    let animatingScale = false;
    for (let i = 0; i < this.list.length; i++) {
      const node = this.list[i];
      const isSelected = node.id === this.selected;
      const isHovered = node.id === this.hovered;
      const isMatch = this.matches.has(node.id);
      const isNear = !!focus && near.has(node.id);
      const targetScale = isHovered && isSelected ? 1.38
        : isHovered ? 1.34
          : isSelected ? 1.22
            : isNear ? 1.12
              : 1;
      if (this.reduced) {
        node.scale = targetScale;
      } else if (Math.abs(node.scale - targetScale) > 0.004) {
        node.scale += (targetScale - node.scale) * 0.25;
        animatingScale = true;
      } else {
        node.scale = targetScale;
      }

      const x = node.drawX = node.x * view.k + view.x;
      const y = node.drawY = node.y * view.k + view.y;
      const baseR = Math.max(minR, node.r * radiusScale);
      const restR = baseR + (Math.min(baseR, quietCap) - baseR) * overview;
      const pad = Math.max(64, Math.max(baseR, 26) + 18);
      if (x >= -pad && x <= width + pad && y >= -pad && y <= height + pad) {
        drawn.push(node);
        restRadii.set(node.id, restR);
        if (overview > 0.02) {
          landmarkCandidates.push({
            id: node.id,
            x,
            y,
            baseR,
            weight: node.weight,
            weightNorm: node.weightNorm,
            degree: node.degree,
            forced: isHovered || isSelected || isMatch,
          });
        }
      } else {
        node.landmark = false;
        node.drawR = restR * node.scale;
        node.animR = null;
      }
    }

    const { radii: landmarkRadii } = selectAtlasLandmarks(landmarkCandidates, {
      variant: this.variant,
      overviewFactor: overview,
      farOutScale,
      width,
      height,
    });

    let inViewport = 0;
    const landmarkDiscs: AtlasDisc[] = [];
    for (let i = 0; i < drawn.length; i++) {
      const node = drawn[i];
      const promotedR = landmarkRadii.get(node.id);
      const isLandmark = promotedR !== undefined;
      node.landmark = isLandmark;
      const targetR = (promotedR ?? restRadii.get(node.id) ?? minR) * node.scale;
      if (this.reduced || node.animR === null || Math.abs(node.animR - targetR) < 0.25) {
        node.animR = targetR;
      } else {
        node.animR += (targetR - node.animR) * 0.28;
        animatingScale = true;
      }
      node.drawR = node.animR;
      if (isLandmark) {
        landmarkDiscs.push({ id: node.id, x: node.drawX, y: node.drawY, r: node.drawR });
      }
      if (isNodeInViewport(node.drawX, node.drawY, node.drawR, width, height)) inViewport++;
    }

    // Paint quiet background dots first, promoted landmarks above them, then focus/selection on top.
    drawn.sort((a, b) => {
      const rankOf = (n: Node) =>
        n.id === this.hovered ? 5
          : n.id === this.selected ? 4
            : (focus && near.has(n.id)) ? 3
              : this.matches.has(n.id) ? 2
                : n.landmark ? 1
                  : 0;
      return rankOf(a) - rankOf(b) || a.drawR - b.drawR;
    });
    this.drawnNodes = drawn;
    this.updateViewportLost(this.list.length > 0 && inViewport === 0 && !this.tween);

    // 1. Background edges
    ctx.save();
    ctx.lineCap = "round";
    ctx.strokeStyle = palette.edge;
    ctx.lineWidth = this.variant === "genre" ? 1.1 : 0.9;
    ctx.globalAlpha = focus || hasMatches ? 0.14 : (0.34 - 0.14 * overview);
    ctx.beginPath();
    for (let i = 0; i < this.edges.length; i++) {
      const edge = this.edges[i];
      const { source, target } = edge;
      if (focus && (source.id === focus || target.id === focus)) continue;
      const ax = source.drawX, ay = source.drawY, bx = target.drawX, by = target.drawY;
      if ((ax < -20 && bx < -20) || (ax > width + 20 && bx > width + 20)
        || (ay < -20 && by < -20) || (ay > height + 20 && by > height + 20)) continue;
      ctx.moveTo(ax, ay);
      ctx.lineTo(bx, by);
    }
    ctx.stroke();

    // 2. Focused edges
    if (focusedEdges.length) {
      const focusNode = focus ? this.nodes.get(focus) : undefined;
      ctx.strokeStyle = this.variant === "genre" && focusNode ? focusNode.tone : palette.edgeFocus;
      ctx.globalAlpha = 0.85;
      for (const edge of focusedEdges) {
        ctx.lineWidth = 1.5 + clamp(edge.similarity, 0, 1) * 1.9;
        ctx.beginPath();
        ctx.moveTo(edge.source.drawX, edge.source.drawY);
        ctx.lineTo(edge.target.drawX, edge.target.drawY);
        ctx.stroke();
      }
    }
    ctx.restore();

    // 3. Cap fallback/hi-res individual image URLs; sprite-backed nodes render instantly from the 1-request sheet.
    const spriteReady = Boolean(this.spriteSpec && this.spriteEntry?.state === "ready");
    const spriteLoading = Boolean(this.spriteSpec && this.spriteEntry?.state === "loading");
    const minImgR = 6.5;
    const activeImageUrls = new Set<string>();
    for (let i = drawn.length - 1; i >= 0 && activeImageUrls.size < maxFrameImages; i--) {
      const node = drawn[i];
      if (!node.imageUrl) continue;
      const hasSpriteSlot = node.spriteIndex != null && node.spriteIndex >= 0;
      // While the compact sprite sheet is loading or ready, only request individual full-res images
      // for nodes without a sprite slot or deeply zoomed-in focused/large nodes (r >= 46px).
      if (hasSpriteSlot && (spriteLoading || (spriteReady && node.drawR < 46))) continue;
      const forceShow = node.id === this.hovered || node.id === this.selected || (focus && near.has(node.id)) || this.matches.has(node.id) || node.landmark;
      if (forceShow || node.drawR >= minImgR) {
        activeImageUrls.add(node.imageUrl);
      }
    }

    // 4. Nodes
    for (let i = 0; i < drawn.length; i++) {
      const node = drawn[i];
      const isSelected = node.id === this.selected;
      const isHovered = node.id === this.hovered;
      const isMatch = this.matches.has(node.id);
      const isNear = !!focus && near.has(node.id);
      const dimmed = (focus && !isNear) || (hasMatches && !isMatch && !isSelected && !isHovered);
      const quietOverview = !dimmed && !isSelected && !isHovered && !isMatch && !isNear && !node.landmark && node.drawR < minImgR;
      const alpha = dimmed ? 0.18 : quietOverview ? (1 - 0.28 * overview) : 1;
      if (this.variant === "genre") {
        this.drawGenreNode(ctx, node, palette, alpha, isSelected, isHovered, isMatch, isNear, activeImageUrls);
      } else {
        this.drawArtistNode(ctx, node, palette, alpha, isSelected, isHovered, isMatch, isNear, activeImageUrls);
      }
    }

    // 5. Labels
    this.drawExternalLabels(ctx, drawn, palette, focus, near, hasMatches, overview, landmarkDiscs);
    if (animatingScale) this.needsDraw = true;
    return animatingScale;
  }

  private drawGenreNode(
    ctx: CanvasRenderingContext2D,
    node: Node,
    palette: Palette,
    alpha: number,
    selected: boolean,
    hovered: boolean,
    matched: boolean,
    near: boolean,
    activeImageUrls: Set<string>,
  ) {
    const { drawX: x, drawY: y, drawR: r } = node;
    ctx.save();
    ctx.globalAlpha = alpha;

    // Elevation glow when hovered / selected / matched
    if (selected || hovered || matched) {
      ctx.beginPath();
      ctx.arc(x, y, r + (hovered ? 7 : selected ? 6 : 4), 0, Math.PI * 2);
      ctx.fillStyle = node.tone;
      ctx.globalAlpha = alpha * (hovered ? 0.28 : selected ? 0.24 : 0.16);
      ctx.fill();
      ctx.globalAlpha = alpha;
    }

    const showArt = hovered || selected || matched || near || node.landmark || r >= 6.5;
    const hiResImg = showArt
      ? this.getImage(node.imageUrl, activeImageUrls)
      : null;
    const canSprite = !hiResImg && showArt
      && Boolean(this.spriteSpec && this.spriteEntry?.state === "ready" && node.spriteIndex != null && node.spriteIndex >= 0);

    // Subtle paper knockout halo so promoted landmarks punch cleanly off dense starfields.
    if (node.landmark || hovered || selected) {
      ctx.beginPath();
      ctx.arc(x, y, r + 2, 0, Math.PI * 2);
      ctx.fillStyle = palette.paper;
      ctx.fill();
    }

    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    if (hiResImg || canSprite) {
      ctx.save();
      if (hovered || selected || node.landmark) {
        ctx.shadowColor = palette.dark ? "rgb(0 0 0 / 0.55)" : "rgb(20 19 17 / 0.28)";
        ctx.shadowBlur = hovered ? 18 : selected ? 12 : 8;
        ctx.shadowOffsetY = hovered ? 4 : 2;
      }
      ctx.fillStyle = palette.surface;
      ctx.fill();
      ctx.restore();

      ctx.save();
      ctx.beginPath();
      ctx.arc(x, y, Math.max(1, r - 1), 0, Math.PI * 2);
      ctx.clip();
      if (hiResImg) drawImageCover(ctx, hiResImg, x, y, r);
      else this.drawSpriteTile(ctx, node, x, y, r);
      ctx.restore();
    } else if (!showArt) {
      ctx.fillStyle = node.tone;
      ctx.fill();
    } else {
      ctx.fillStyle = palette.surface;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = node.tone;
      ctx.globalAlpha = alpha * (palette.dark ? 0.34 : 0.24);
      ctx.fill();
      ctx.globalAlpha = alpha;
    }

    // Crisp editorial tone ring framing the album cover
    if (showArt || hovered || selected || matched) {
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.lineWidth = hovered ? 3.2 : selected ? 3.0 : matched ? 2.4 : node.landmark ? 2.2 : clamp(r * 0.085, 1.2, 2.5);
      ctx.strokeStyle = hovered || selected || matched || node.landmark
        ? node.tone
        : palette.dark ? `${node.tone}dd` : `${node.tone}cc`;
      ctx.stroke();
    }

    // When zoomed very close on a giant genre hub without cover, show text inside
    if (!hiResImg && !canSprite && r >= 26) {
      const fontSize = clamp(r * 0.25, 9.5, 15);
      ctx.font = `700 ${fontSize}px ${palette.sans}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = palette.ink;
      ctx.fillText(truncateLabel(node.label, 14), x, y, r * 1.65);
    }

    ctx.restore();
  }

  private drawArtistNode(
    ctx: CanvasRenderingContext2D,
    node: Node,
    palette: Palette,
    alpha: number,
    selected: boolean,
    hovered: boolean,
    matched: boolean,
    near: boolean,
    activeImageUrls: Set<string>,
  ) {
    const { drawX: x, drawY: y, drawR: r } = node;
    ctx.save();
    ctx.globalAlpha = alpha;

    if (selected || hovered || matched) {
      ctx.beginPath();
      ctx.arc(x, y, r + (hovered ? 6.5 : selected ? 5.5 : 4), 0, Math.PI * 2);
      ctx.fillStyle = palette.accent;
      ctx.globalAlpha = alpha * (hovered ? 0.3 : selected ? 0.24 : 0.18);
      ctx.fill();
      ctx.globalAlpha = alpha;
    }

    const showArt = hovered || selected || matched || near || node.landmark || r >= 6.5;
    const hiResImg = showArt
      ? this.getImage(node.imageUrl, activeImageUrls)
      : null;
    const canSprite = !hiResImg && showArt
      && Boolean(this.spriteSpec && this.spriteEntry?.state === "ready" && node.spriteIndex != null && node.spriteIndex >= 0);

    // Subtle paper knockout halo so promoted landmark portraits stand cleanly off background dots.
    if (node.landmark || hovered || selected) {
      ctx.beginPath();
      ctx.arc(x, y, r + 2, 0, Math.PI * 2);
      ctx.fillStyle = palette.paper;
      ctx.fill();
    }

    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    if (hovered || selected || node.landmark) {
      ctx.save();
      ctx.shadowColor = palette.dark ? "rgb(0 0 0 / 0.55)" : "rgb(20 19 17 / 0.28)";
      ctx.shadowBlur = hovered ? 18 : selected ? 12 : 8;
      ctx.shadowOffsetY = hovered ? 4 : 2;
      ctx.fillStyle = palette.surface;
      ctx.fill();
      ctx.restore();
    }

    if (hiResImg || canSprite) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(x, y, Math.max(1, r - 0.5), 0, Math.PI * 2);
      ctx.clip();
      if (hiResImg) drawImageCover(ctx, hiResImg, x, y, r);
      else this.drawSpriteTile(ctx, node, x, y, r);
      ctx.restore();
    } else {
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = `hsl(${node.hue} 36% ${palette.dark ? 36 : 44}%)`;
      ctx.fill();
      if (r >= 11) {
        ctx.font = `700 ${clamp(r * 0.58, 8, 22)}px ${palette.sans}`;
        ctx.fillStyle = `hsl(${node.hue} 35% 94%)`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(node.initials, x, y + 0.5);
      }
    }

    // Crisp rim
    if (showArt || hovered || selected || matched) {
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.lineWidth = hovered ? 3.0 : selected ? 2.8 : matched ? 2.2 : node.landmark ? 1.8 : clamp(r * 0.06, 1.1, 2.0);
      ctx.strokeStyle = hovered || selected || matched
        ? palette.accent
        : node.landmark
          ? (palette.dark ? "rgb(255 255 255 / 0.38)" : "rgb(20 19 17 / 0.28)")
          : (palette.dark ? "rgb(255 255 255 / 0.24)" : "rgb(20 19 17 / 0.18)");
      ctx.stroke();
    }

    ctx.restore();
  }

  private drawExternalLabels(
    ctx: CanvasRenderingContext2D,
    drawn: Node[],
    palette: Palette,
    focus: string | null,
    near: Set<string>,
    hasMatches: boolean,
    overview: number,
    landmarkDiscs: readonly AtlasDisc[],
  ) {
    const candidates: { node: Node; priority: number }[] = [];
    for (let i = 0; i < drawn.length; i++) {
      const node = drawn[i];
      const isSelected = node.id === this.selected;
      const isHovered = node.id === this.hovered;
      const isMatch = this.matches.has(node.id);
      const isNear = !!focus && near.has(node.id);
      const visibleAtZoom = node.landmark || (this.variant === "genre"
        ? node.drawR >= 14 || this.view.k >= 0.35
        : node.drawR >= 13 || this.view.k >= 0.45);
      if (!isSelected && !isHovered && !isMatch && !isNear && !visibleAtZoom) continue;
      const priority = isHovered ? 2e7
        : isSelected ? 1e7
          : isMatch ? 1e5
            : isNear ? 1e4 + node.drawR * 10
              : node.landmark ? 2000 + node.weightNorm * 1000 + node.weight
                : node.drawR * 100 + node.weight;
      candidates.push({ node, priority });
    }
    if (!candidates.length) return;
    candidates.sort((a, b) => b.priority - a.priority || a.node.id.localeCompare(b.node.id));

    const placed: AtlasBox[] = [];
    const overviewLimit = this.width < 640 ? 6 : this.width < 960 ? 12 : 18;
    const detailLimit = this.layout?.active ? 42 : 120;
    const limit = Math.round(detailLimit + (overviewLimit - detailLimit) * overview);

    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (let i = 0; i < candidates.length && placed.length < limit; i++) {
      const { node, priority } = candidates[i];
      const strong = priority >= 1e6;
      const text = truncateLabel(node.label, 24);
      ctx.font = strong ? `700 12px ${palette.sans}` : `600 10.5px ${palette.sans}`;
      const textW = strong ? ctx.measureText(text).width : (node.labelWidth ??= ctx.measureText(text).width);
      const w = Math.min(textW + 12, this.width - 12);
      const h = strong ? 20 : 17;
      const box = pickAtlasLabelPlacement(
        { id: node.id, x: node.drawX, y: node.drawY, r: node.drawR },
        { w, h },
        { width: this.width, height: this.height },
        placed,
        landmarkDiscs,
        strong,
      );
      if (!box) continue;
      placed.push(box);

      const dimmed = (focus && !near.has(node.id)) || (hasMatches && !this.matches.has(node.id) && !strong);
      ctx.save();
      ctx.globalAlpha = dimmed ? 0.22 : 0.94;
      ctx.fillStyle = strong ? palette.ink : palette.surface;
      ctx.beginPath();
      ctx.roundRect(box.x, box.y, box.w, box.h, 999);
      ctx.fill();
      if (!strong) {
        ctx.strokeStyle = palette.line;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      ctx.fillStyle = strong ? palette.paper : palette.ink;
      ctx.fillText(text, box.x + box.w / 2, box.y + box.h / 2 + 0.5, box.w - 10);
      ctx.restore();
    }
  }
}
