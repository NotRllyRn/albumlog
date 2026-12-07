/**
 * Canvas force graph for the similarity map. Plain TypeScript, no React: the component hands it data and
 * listens for hover/select. The simulation cools like d3-force and the frame loop stops once it settles.
 */

export type NodeKind = "reviewed" | "pending_review" | "listen_to" | "external";
export type GraphInputNode = { id: string; title: string; kind: NodeKind };
export type GraphInputEdge = { source: string; target: string; similarity: number };
export type GraphForces = {
  centerStrength: number;
  repelStrength: number;
  linkStrength: number;
  linkDistance: number;
};

export const DEFAULT_GRAPH_FORCES: GraphForces = {
  centerStrength: 0.005,
  repelStrength: 1220,
  linkStrength: 0.92,
  linkDistance: 56,
};

type Quad = {
  x0: number; y0: number; x1: number; y1: number;
  cx: number; cy: number; mass: number;
  node: Node | null;
  children: (Quad | null)[] | null;
};

function makeQuad(x0: number, y0: number, x1: number, y1: number): Quad {
  return { x0, y0, x1, y1, cx: 0, cy: 0, mass: 0, node: null, children: null };
}

function quadInsert(q: Quad, node: Node, depth = 0) {
  if (q.mass === 0 && !q.children) {
    q.node = node;
    q.cx = node.x;
    q.cy = node.y;
    q.mass = 1;
    return;
  }
  const mx = (q.x0 + q.x1) * 0.5;
  const my = (q.y0 + q.y1) * 0.5;
  const place = (target: Node) => {
    const idx = (target.x >= mx ? 1 : 0) + (target.y >= my ? 2 : 0);
    let child = q.children![idx];
    if (!child) {
      child = makeQuad(
        idx & 1 ? mx : q.x0, idx & 2 ? my : q.y0,
        idx & 1 ? q.x1 : mx, idx & 2 ? q.y1 : my,
      );
      q.children![idx] = child;
    }
    quadInsert(child, target, depth + 1);
  };
  if (depth < 14) {
    if (!q.children) {
      q.children = [null, null, null, null];
      if (q.node) { const prev = q.node; q.node = null; place(prev); }
    }
    place(node);
  }
  const m = q.mass + 1;
  q.cx = (q.cx * q.mass + node.x) / m;
  q.cy = (q.cy * q.mass + node.y) / m;
  q.mass = m;
}

function quadRepel(q: Quad, node: Node, repel: number, alpha: number) {
  if (q.mass === 0 || q.node === node) return;
  const dx = q.cx - node.x;
  const dy = q.cy - node.y;
  const d2 = dx * dx + dy * dy;
  const size = q.x1 - q.x0;
  if (!q.children || (size * size) / Math.max(d2, 1) < 0.64) {
    const dist2 = Math.max(d2, 25);
    const force = (-repel * q.mass * alpha) / dist2;
    node.vx += (dx || 0.01) * force;
    node.vy += dy * force;
    if (q.node && d2 < (node.r + q.node.r + 7) ** 2) {
      const d = Math.sqrt(d2) || 0.01;
      const reach = node.r + q.node.r + 7;
      const push = ((reach - d) / d) * 0.28;
      node.x -= dx * push;
      node.y -= dy * push;
    }
    return;
  }
  for (let i = 0; i < 4; i++) {
    const child = q.children[i];
    if (child) quadRepel(child, node, repel, alpha);
  }
}

type Node = GraphInputNode & {
  x: number; y: number; vx: number; vy: number; r: number; degree: number;
  anchor?: string; added?: boolean; pinned?: boolean;
};
type View = { x: number; y: number; k: number };
type Circle = { id: string; x: number; y: number; r: number };
type Edge = { source: Node; target: Node; similarity: number; external: boolean };
type Palette = Record<"surface" | "ink" | "ink2" | "ink3" | "reviewed" | "pending" | "queued" | "external" | "edge" | "focusEdge" | "sans" | "mono", string>;
export type HoverInfo = { id: string; x: number; y: number } | null;
type Callbacks = { onHover: (hover: HoverInfo) => void; onSelect: (id: string | null) => void };

const alphaMin = 0.004;
const labelZoom = 0.45;
const tapSlop = 5;

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}

export class GraphEngine {
  private readonly ctx: CanvasRenderingContext2D;
  private nodes = new Map<string, Node>();
  private list: Node[] = [];
  private edges: Edge[] = [];
  private drawnCircles: Circle[] = [];
  private view: View = { x: 0, y: 0, k: 1 };
  private width = 0;
  private height = 0;
  private dpr = 1;
  private alpha = 0;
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
  private readonly observer: ResizeObserver;
  private readonly reduced: boolean;
  private readonly cleanup: (() => void)[] = [];

  constructor(private readonly canvas: HTMLCanvasElement, private readonly callbacks: Callbacks) {
    this.ctx = canvas.getContext("2d")!;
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

  private listen<K extends keyof HTMLElementEventMap>(
    target: HTMLElement, type: K, handler: (event: HTMLElementEventMap[K]) => void, options?: AddEventListenerOptions,
  ) {
    const bound = handler.bind(this);
    target.addEventListener(type, bound, options);
    this.cleanup.push(() => target.removeEventListener(type, bound, options));
  }

  destroy() {
    cancelAnimationFrame(this.frame);
    this.observer.disconnect();
    for (const remove of this.cleanup) remove();
  }

  // ---------- Data ----------

  setGraph(input: GraphInputNode[], links: GraphInputEdge[]) {
    if (this.gesture?.node) this.gesture.node.pinned = false;
    this.gesture = null;
    const captured = [...this.pointers.keys()];
    this.pointers.clear();
    for (const pointerId of captured) {
      if (this.canvas.hasPointerCapture(pointerId)) this.canvas.releasePointerCapture(pointerId);
    }
    const previous = this.nodes;
    const next = new Map<string, Node>();
    const neighbors = new Map<string, string[]>();
    for (const { source, target } of links) {
      neighbors.set(source, [...neighbors.get(source) ?? [], target]);
      neighbors.set(target, [...neighbors.get(target) ?? [], source]);
    }
    input.forEach((item, index) => {
      const old = previous.get(item.id);
      const seed = neighbors.get(item.id)?.map((id) => previous.get(id)).find(Boolean);
      const angle = index * 2.399963;
      const ring = 14 * Math.sqrt(index + 1);
      next.set(item.id, {
        ...item, vx: 0, vy: 0, r: 7, degree: 0,
        x: old?.x ?? (seed ? seed.x + Math.cos(angle) * 34 : Math.cos(angle) * ring),
        y: old?.y ?? (seed ? seed.y + Math.sin(angle) * 34 : Math.sin(angle) * ring),
      });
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
    this.reindex();
    if (!this.fitted && this.list.length > 0) {
      this.fit(false);
      this.fitAfterSettle = this.fitted;
    }
    this.heat(1);
    this.requestDraw();
  }

  addExternal(anchorId: string, items: { id: string; title: string; similarity: number | null }[]) {
    const anchor = this.nodes.get(anchorId);
    if (!anchor) return;
    const fresh = items.filter(({ id }) => !this.nodes.has(id));
    fresh.forEach((item, index) => {
      const angle = (index / Math.max(1, fresh.length)) * Math.PI * 2;
      const node: Node = {
        id: item.id, title: item.title, kind: "external", anchor: anchorId,
        x: anchor.x + Math.cos(angle) * 76, y: anchor.y + Math.sin(angle) * 76, vx: 0, vy: 0, r: 8, degree: 0,
      };
      this.nodes.set(item.id, node);
      this.edges.push({ source: anchor, target: node, similarity: item.similarity ?? 0.5, external: true });
    });
    this.reindex();
    this.heat(0.5);
    // Zoom in on the new neighborhood so ghost labels have room.
    this.centerOn(anchorId, 1.4);
  }

  markAdded(id: string) {
    const node = this.nodes.get(id);
    if (node) { node.added = true; this.requestDraw(); }
  }

  private reindex() {
    this.list = [...this.nodes.values()];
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
      node.r = node.kind === "external" ? 8
        : large ? 1.6 + Math.min(34, Math.pow(node.degree, 1.24) * 0.85)
          : 4.5 + Math.min(22, Math.pow(node.degree, 0.95) * 1.45);
    }
  }

  setHidden(kinds: Set<NodeKind>) {
    this.hidden = kinds;
    if (this.hovered && this.isHidden(this.nodes.get(this.hovered))) this.setHover(null);
    this.recomputeDegrees();
    this.requestDraw();
  }

  setMinSimilarity(value: number) {
    const next = clamp(value, 0, 1);
    if (next === this.minSimilarity) return;
    this.minSimilarity = next;
    this.recomputeDegrees();
    if (this.list.length > 0) this.heat(0.45);
    this.requestDraw();
  }

  setForces(forces: GraphForces, reheat = true) {
    this.forces = {
      centerStrength: clamp(forces.centerStrength, 0.001, 0.25),
      repelStrength: clamp(forces.repelStrength, 30, 6000),
      linkStrength: clamp(forces.linkStrength, 0.02, 2.5),
      linkDistance: clamp(forces.linkDistance, 16, 600),
    };
    if (reheat && this.list.length > 0) this.heat(0.65);
    else this.requestDraw();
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
    this.requestDraw();
  }

  // ---------- View ----------

  private resize() {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const before = { w: this.width, h: this.height };
    this.dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    this.width = rect.width;
    this.height = rect.height;
    this.canvas.width = Math.round(rect.width * this.dpr);
    this.canvas.height = Math.round(rect.height * this.dpr);
    if (!this.fitted) this.fit(false);
    else { this.view.x += (this.width - before.w) / 2; this.view.y += (this.height - before.h) / 2; }
    this.requestDraw();
  }

  private toWorld(x: number, y: number) {
    return { x: (x - this.view.x) / this.view.k, y: (y - this.view.y) / this.view.k };
  }

  screenOf(id: string) {
    if (this.reduced && this.alpha > alphaMin) {
      const circle = this.drawnCircles.find((item) => item.id === id);
      if (circle) return { x: circle.x, y: circle.y };
    }
    const node = this.nodes.get(id);
    return node ? { x: node.x * this.view.k + this.view.x, y: node.y * this.view.k + this.view.y } : null;
  }

  private animateView(to: View) {
    this.fitAfterSettle = false;
    if (this.reduced) { this.view = to; this.requestDraw(); return; }
    this.tween = { from: { ...this.view }, to, start: performance.now() };
    this.wake();
  }

  private labelText(title: string) {
    return title.length > 28 ? `${title.slice(0, 26)}…` : title;
  }

  fit(animate = true) {
    this.fitAfterSettle = false;
    const visible = this.list.filter((node) => !this.isHidden(node));
    if (!visible.length || !this.width || !this.height) return;
    this.fitted = true;
    const palette = this.palette ??= this.readPalette();
    const { ctx } = this;
    ctx.font = `500 11px ${palette.sans}`;
    const labelH = 16;
    const measured = visible.map((node) => ({
      node,
      halfLabelW: (ctx.measureText(this.labelText(node.title)).width + 10) / 2,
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
      for (const { node, halfLabelW } of framed) {
        const r = Math.max(this.list.length > 250 ? 1.6 : 3.5, node.r * Math.pow(k, this.list.length > 250 ? 0.44 : 0.55));
        const halfW = this.list.length > 250 ? r : Math.max(r, halfLabelW);
        const cx = node.x * k;
        const cy = node.y * k;
        minX = Math.min(minX, cx - halfW);
        maxX = Math.max(maxX, cx + halfW);
        minY = Math.min(minY, cy - r);
        maxY = Math.max(maxY, cy + r + (this.list.length > 250 ? 4 : 5 + labelH));
      }
      return { minX, maxX, minY, maxY, w: maxX - minX, h: maxY - minY };
    };

    let lo = 0.02;
    let hi = 2.2;
    for (let step = 0; step < 20; step++) {
      const mid = (lo + hi) / 2;
      const box = boundsAt(mid);
      if (box.w <= availW && box.h <= availH) lo = mid;
      else hi = mid;
    }
    const k = clamp(lo, 0.02, 2.2);
    const box = boundsAt(k);
    const to = {
      k,
      x: marginX + (availW - box.w) / 2 - box.minX,
      y: marginTop + (availH - box.h) / 2 - box.minY,
    };
    if (animate) this.animateView(to);
    else { this.view = to; this.requestDraw(); }
  }

  zoomBy(factor: number, cx = this.width / 2, cy = this.height / 2) {
    const k = clamp(this.view.k * factor, 0.02, 5);
    const world = this.toWorld(cx, cy);
    this.view = { k, x: cx - world.x * k, y: cy - world.y * k };
    this.fitAfterSettle = false;
    this.tween = null;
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

  private heat(alpha: number) {
    this.alpha = Math.max(this.alpha, alpha);
    this.wake();
  }

  private tick() {
    const nodes = this.list;
    const alpha = this.alpha;
    const { centerStrength, repelStrength, linkStrength, linkDistance } = this.forces;

    if (nodes.length > 1) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const n of nodes) {
        if (n.x < minX) minX = n.x;
        if (n.y < minY) minY = n.y;
        if (n.x > maxX) maxX = n.x;
        if (n.y > maxY) maxY = n.y;
      }
      const span = Math.max(maxX - minX, maxY - minY, 10) * 0.5 + 1;
      const midX = (minX + maxX) * 0.5;
      const midY = (minY + maxY) * 0.5;
      const root = makeQuad(midX - span, midY - span, midX + span, midY + span);
      for (const n of nodes) quadInsert(root, n);
      for (const n of nodes) {
        if (!n.pinned) quadRepel(root, n, repelStrength, alpha);
      }
    }

    for (const { source, target, similarity, external } of this.edges) {
      if (!external && similarity < this.minSimilarity) continue;
      const dx = target.x - source.x || 0.01;
      const dy = target.y - source.y;
      const d = Math.hypot(dx, dy);
      const sim = clamp(similarity, 0, 1);
      const rest = external ? 76 : linkDistance * (0.28 + Math.pow(1 - sim, 1.7) * 2.2);
      const weight = external ? 1 : 0.03 + Math.pow(sim, 3.0) * 1.45;
      const pull = ((d - rest) / d) * alpha * linkStrength * weight;
      const bias = source.degree / Math.max(1, source.degree + target.degree);
      target.vx -= dx * pull * bias; target.vy -= dy * pull * bias;
      source.vx += dx * pull * (1 - bias); source.vy += dy * pull * (1 - bias);
    }
    for (const node of nodes) {
      if (node.pinned) { node.vx = node.vy = 0; continue; }
      node.vx -= node.x * centerStrength * alpha;
      node.vy -= node.y * centerStrength * alpha;
      node.vx *= 0.6; node.vy *= 0.6;
      const speed = Math.hypot(node.vx, node.vy);
      if (speed > 80) { const s = 80 / speed; node.vx *= s; node.vy *= s; }
      node.x += node.vx; node.y += node.vy;
    }
    this.alpha += (0 - this.alpha) * 0.0228;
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
    const settling = this.alpha > alphaMin;
    if (settling) {
      const deadline = performance.now() + 8;
      const tickLimit = this.reduced || this.fitAfterSettle ? 10 : 1;
      for (let i = 0; i < tickLimit && this.alpha > alphaMin; i++) {
        this.tick();
        if (performance.now() >= deadline) break;
      }
      if (this.fitAfterSettle && this.alpha <= alphaMin) this.fit(false);
    }
    let active = false;
    if (this.tween) {
      const t = clamp((now - this.tween.start) / 420, 0, 1);
      const ease = 1 - (1 - t) ** 3;
      const { from, to } = this.tween;
      this.view = { k: from.k + (to.k - from.k) * ease, x: from.x + (to.x - from.x) * ease, y: from.y + (to.y - from.y) * ease };
      if (t < 1) active = true; else { this.tween = null; this.emitHover(); }
      this.needsDraw = true;
    }
    // In reduced-motion mode, redraw for input and once the layout has settled.
    if (this.needsDraw || (settling && (!this.reduced || this.alpha <= alphaMin))) {
      this.needsDraw = false;
      this.draw();
      if (this.reduced && this.hovered) this.emitHover();
    }
    if (active || this.alpha > alphaMin) this.wake();
  };

  // ---------- Pointer ----------

  private isHidden(node: Node | undefined) {
    return !node || this.hidden.has(node.kind);
  }

  private radiusOnScreen(node: Node) {
    const floor = this.list.length > 250 ? 1.6 : 3.5;
    const exp = this.list.length > 250 ? 0.44 : 0.55;
    return Math.max(floor, node.r * Math.pow(this.view.k, exp));
  }

  private nodeAt(x: number, y: number) {
    let best: Node | null = null;
    let bestDistance = Infinity;
    for (const circle of this.drawnCircles) {
      const node = this.nodes.get(circle.id);
      if (!node || this.isHidden(node)) continue;
      const distance = Math.hypot(circle.x - x, circle.y - y);
      if (distance <= circle.r + 6 && distance < bestDistance) {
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
    if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      if (this.gesture?.node) this.gesture.node.pinned = false;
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
      this.requestDraw();
    } else if (gesture.node) {
      const world = this.toWorld(point.x, point.y);
      gesture.node.pinned = true;
      gesture.node.x = world.x;
      gesture.node.y = world.y;
      if (!this.reduced) this.alpha = Math.max(this.alpha, 0.25);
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
    if (gesture.node) gesture.node.pinned = false;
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
      ArrowLeft: () => { this.view.x += pan; }, ArrowRight: () => { this.view.x -= pan; },
      ArrowUp: () => { this.view.y += pan; }, ArrowDown: () => { this.view.y -= pan; },
      Escape: () => { this.selected = null; this.callbacks.onSelect(null); },
    };
    const action = actions[event.key];
    if (!action) return;
    event.preventDefault();
    this.fitAfterSettle = false;
    action();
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

  private nodeColor(node: Node, palette: Palette) {
    return node.kind === "external" ? (node.added ? palette.queued : palette.external)
      : node.kind === "listen_to" ? palette.queued : node.kind === "pending_review" ? palette.pending : palette.reviewed;
  }

  private draw() {
    const palette = this.palette ??= this.readPalette();
    const { ctx, view, width, height } = this;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const focus = this.hovered ?? this.selected;
    const near = new Set<string>();
    if (focus) {
      near.add(focus);
      for (const edge of this.edges) {
        if (!edge.external && edge.similarity < this.minSimilarity) continue;
        if (edge.source.id === focus) near.add(edge.target.id);
        if (edge.target.id === focus) near.add(edge.source.id);
      }
    }
    const vibe = this.matches.size > 0;
    const sx = (node: Node) => node.x * view.k + view.x;
    const sy = (node: Node) => node.y * view.k + view.y;
    const onScreen = (x: number, y: number, pad = 40) => x > -pad && y > -pad && x < width + pad && y < height + pad;

    // Edges: 3-tier hierarchy (faint background threads, medium bridges, crisp strong intra-cluster links).
    ctx.lineCap = "round";
    const largeGraph = this.list.length > 250;
    const weakPath = new Path2D();
    const midPath = new Path2D();
    const strongPath = new Path2D();
    const loud: Edge[] = [];
    for (const edge of this.edges) {
      if (this.isHidden(edge.source) || this.isHidden(edge.target)) continue;
      if (!edge.external && edge.similarity < this.minSimilarity) continue;
      if (edge.external || (focus && (edge.source.id === focus || edge.target.id === focus))) { loud.push(edge); continue; }
      const targetPath = !largeGraph ? strongPath
        : edge.similarity < 0.55 ? weakPath
          : edge.similarity < 0.72 ? midPath : strongPath;
      targetPath.moveTo(sx(edge.source), sy(edge.source));
      targetPath.lineTo(sx(edge.target), sy(edge.target));
    }
    ctx.strokeStyle = palette.edge;
    if (largeGraph) {
      ctx.globalAlpha = focus || vibe ? 0.1 : 0.2;
      ctx.lineWidth = clamp(view.k * 0.8, 0.5, 0.95);
      ctx.stroke(weakPath);
      ctx.globalAlpha = focus || vibe ? 0.22 : 0.44;
      ctx.lineWidth = clamp(view.k * 1.05, 0.75, 1.25);
      ctx.stroke(midPath);
      ctx.globalAlpha = focus || vibe ? 0.4 : 0.86;
      ctx.lineWidth = clamp(view.k * 1.4, 1.05, 1.75);
      ctx.stroke(strongPath);
    } else {
      ctx.globalAlpha = focus || vibe ? 0.35 : 1;
      ctx.lineWidth = clamp(view.k * 1.25, 1.0, 1.8);
      ctx.stroke(strongPath);
    }
    ctx.globalAlpha = 1;
    for (const edge of loud) {
      const focused = focus && (edge.source.id === focus || edge.target.id === focus);
      ctx.beginPath();
      ctx.setLineDash(edge.external ? [5, 4] : []);
      ctx.moveTo(sx(edge.source), sy(edge.source));
      ctx.lineTo(sx(edge.target), sy(edge.target));
      ctx.strokeStyle = edge.external ? palette.external : palette.focusEdge;
      ctx.globalAlpha = focused || !focus ? 0.92 : 0.32;
      ctx.lineWidth = edge.external ? 1.6 : 1.4 + clamp(edge.similarity, 0, 1) * 2.2;
      ctx.stroke();
      if (focused && !edge.external && view.k >= 0.7) {
        const mx = (sx(edge.source) + sx(edge.target)) / 2;
        const my = (sy(edge.source) + sy(edge.target)) / 2;
        const text = `${Math.round(edge.similarity * 100)}%`;
        ctx.setLineDash([]);
        ctx.font = `600 10px ${palette.mono}`;
        const w = ctx.measureText(text).width + 8;
        ctx.globalAlpha = 0.95;
        ctx.fillStyle = palette.surface;
        ctx.beginPath(); ctx.roundRect(mx - w / 2, my - 7, w, 14, 4); ctx.fill();
        ctx.fillStyle = palette.ink2; ctx.textAlign = "center"; ctx.textBaseline = "middle";
        ctx.fillText(text, mx, my + 0.5);
      }
    }
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;

    // Nodes
    const circles: Circle[] = [];
    const labels: { node: Node; x: number; y: number; r: number; priority: number; alpha: number }[] = [];
    const sparse = this.list.length <= 24;
    for (const node of this.list) {
      if (this.isHidden(node)) continue;
      const x = sx(node);
      const y = sy(node);
      if (!onScreen(x, y)) continue;
      const r = this.radiusOnScreen(node);
      circles.push({ id: node.id, x, y, r });
      const color = this.nodeColor(node, palette);
      const selected = node.id === this.selected;
      const hovered = node.id === this.hovered;
      const match = this.matches.get(node.id);
      const dim = (focus && !near.has(node.id)) || (vibe && match === undefined && !selected && !hovered);
      const alpha = dim ? 0.2 : 1;
      ctx.globalAlpha = alpha;
      if (match !== undefined) {
        ctx.beginPath(); ctx.arc(x, y, r + 7, 0, Math.PI * 2);
        ctx.fillStyle = palette.pending; ctx.globalAlpha = 0.22; ctx.fill(); ctx.globalAlpha = alpha;
      }
      if (selected || hovered) {
        ctx.beginPath(); ctx.arc(x, y, r + 4.5, 0, Math.PI * 2);
        ctx.strokeStyle = color; ctx.lineWidth = selected ? 2.2 : 1.4; ctx.stroke();
      }
      ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
      if (node.kind === "external") {
        ctx.fillStyle = palette.surface; ctx.fill();
        ctx.setLineDash(node.added ? [] : [3, 2.5]); ctx.strokeStyle = color; ctx.lineWidth = 1.8; ctx.stroke(); ctx.setLineDash([]);
        const arm = Math.max(1.8, r * 0.45);
        ctx.beginPath();
        if (node.added) { ctx.moveTo(x - arm, y); ctx.lineTo(x - arm * 0.2, y + arm * 0.7); ctx.lineTo(x + arm, y - arm * 0.6); }
        else { ctx.moveTo(x - arm, y); ctx.lineTo(x + arm, y); ctx.moveTo(x, y - arm); ctx.lineTo(x, y + arm); }
        ctx.lineWidth = 1.4; ctx.stroke();
      } else if (node.kind === "pending_review") {
        ctx.fillStyle = palette.surface; ctx.fill();
        ctx.strokeStyle = color; ctx.lineWidth = Math.max(1.2, r * 0.34); ctx.stroke();
      } else {
        ctx.fillStyle = color; ctx.fill();
        if (r >= 3.2) { ctx.strokeStyle = palette.surface; ctx.lineWidth = Math.min(1.4, r * 0.25); ctx.stroke(); }
        if (node.kind === "reviewed" && r > 4) {
          ctx.beginPath(); ctx.arc(x, y, Math.max(1.4, r * 0.24), 0, Math.PI * 2); ctx.fillStyle = palette.surface; ctx.fill();
        }
      }
      const priority = selected ? 1e7 : hovered ? 1e6 : node.kind === "external" ? 1e5 : match !== undefined ? 1e4 + match * 100
        : focus && near.has(node.id) ? 1e3 + node.degree : node.degree * 10 + node.r;
      // Every label competes for space; at far zoom only the important and well-connected ones are tried.
      if (sparse || priority >= 1e3 || view.k >= labelZoom || node.degree >= 3) labels.push({ node, x, y, r, priority, alpha });
    }
    this.drawnCircles = circles;
    ctx.globalAlpha = 1;

    // Greedy label placement: highest priority first, trying below/above/right/left and avoiding both other labels and node circles.
    labels.sort((a, b) => b.priority - a.priority);
    const placed: { x: number; y: number; w: number; h: number }[] = [];
    const limit = 260;
    const nodeHits = (box: { x: number; y: number; w: number; h: number }) => {
      let hits = 0;
      for (const circle of circles) {
        const nx = clamp(circle.x, box.x, box.x + box.w);
        const ny = clamp(circle.y, box.y, box.y + box.h);
        const dx = circle.x - nx;
        const dy = circle.y - ny;
        const pad = circle.r + 3.5;
        if (dx * dx + dy * dy < pad * pad) hits++;
      }
      return hits;
    };
    const labelClashes = (box: { x: number; y: number; w: number; h: number }) =>
      placed.some((other) => box.x < other.x + other.w + 3 && box.x + box.w + 3 > other.x && box.y < other.y + other.h + 3 && box.y + box.h + 3 > other.y);

    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (const label of labels.slice(0, 600)) {
      if (placed.length >= limit) break;
      const strong = label.priority >= 1e6;
      const text = this.labelText(label.node.title);
      ctx.font = `${strong ? 700 : 500} ${strong ? 12.5 : 11}px ${palette.sans}`;
      const w = Math.min(ctx.measureText(text).width + 10, width - 8);
      if (w <= 10 || height < 26) continue;
      const h = strong ? 18 : 16;
      const gap = 5;
      const candidates = [
        { x: label.x - w / 2, y: label.y + label.r + gap, w, h },
        { x: label.x - w / 2, y: label.y - label.r - gap - h, w, h },
        { x: label.x + label.r + gap + 1, y: label.y - h / 2, w, h },
        { x: label.x - label.r - gap - 1 - w, y: label.y - h / 2, w, h },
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
        if (nodeHits(candidate) > 0) continue;
        if (labelClashes(candidate)) continue;
        chosen = candidate;
        break;
      }
      if (!chosen && strong) {
        // Selected or hovered label still gets drawn, picking the candidate with fewest node overlaps.
        let bestHits = Infinity;
        for (const candidate of candidates) {
          const clamped = { ...candidate, y: clamp(candidate.y, 4, height - h - 4) };
          const hits = nodeHits(clamped);
          if (hits < bestHits) { bestHits = hits; chosen = clamped; }
        }
      }
      if (!chosen) continue;

      placed.push(chosen);
      ctx.globalAlpha = label.alpha * 0.9;
      ctx.fillStyle = palette.surface;
      ctx.beginPath(); ctx.roundRect(chosen.x, chosen.y, w, h, 5); ctx.fill();
      ctx.globalAlpha = label.alpha;
      ctx.fillStyle = label.node.kind === "external" ? palette.external : strong ? palette.ink : palette.ink2;
      ctx.fillText(text, chosen.x + w / 2, chosen.y + (strong ? 3 : 2.5), w - 10);
    }
    ctx.globalAlpha = 1;
  }
}
