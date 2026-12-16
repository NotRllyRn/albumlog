export type GraphForces = {
  centerStrength: number;
  repelStrength: number;
  linkStrength: number;
  linkDistance: number;
};

export const DEFAULT_GRAPH_FORCES: GraphForces = {
  centerStrength: 0.013,
  repelStrength: 2500,
  linkStrength: 1.0,
  linkDistance: 600,
};

export const DEFAULT_HYBRID_MIN_SIMILARITY = 0.73;
export const SETTLED_SPEED = 0.005;
export const COLD_TICK_LIMIT = 4000;
export const WARM_TICK_LIMIT = 1500;

export type GraphPosition = [number, number];
export type GraphPositions = Record<string, GraphPosition>;
export type LayoutNode = { id: string; kind?: string };
export type LayoutEdge = { source: string; target: string; similarity: number; external?: boolean };
export type LayoutData = {
  positions: Float32Array<ArrayBuffer>;
  externalNodes: Uint8Array<ArrayBuffer>;
  endpoints: Int32Array<ArrayBuffer>;
  similarities: Float32Array<ArrayBuffer>;
  externalEdges: Uint8Array<ArrayBuffer>;
};

type LayoutOptions = {
  previousPositions?: GraphPositions;
  forces?: GraphForces;
  minSimilarity?: number;
  yieldControl?: () => Promise<void>;
};

export function graphNodeRadius(degree: number, large: boolean, external: boolean) {
  if (external) return 8;
  return large ? 1.6 + Math.min(34, degree ** 1.24 * 0.85)
    : 4.5 + Math.min(22, degree ** 0.95 * 1.45);
}

function hashId(id: string) {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
  return hash;
}

function scramble(value: number) {
  value = Math.imul(value ^ (value >>> 16), 0x7feb352d);
  value = Math.imul(value ^ (value >>> 15), 0x846ca68b);
  return (value ^ (value >>> 16)) >>> 0;
}

export function hasGraphPosition(x: unknown, y: unknown) {
  return typeof x === "number" && typeof y === "number" && Math.abs(x) <= 1e8 && Math.abs(y) <= 1e8;
}

export function createLayoutData(nodes: readonly LayoutNode[], edges: readonly LayoutEdge[], previous?: GraphPositions): LayoutData {
  const count = nodes.length;
  const positions = new Float32Array(count * 2);
  const externalNodes = new Uint8Array(count);
  const seeds = new Uint32Array(count);
  const seeded = new Uint8Array(count);
  const ids = new Map<string, number>();
  for (let i = 0; i < count; i++) {
    const { id, kind } = nodes[i];
    ids.set(id, i);
    externalNodes[i] = Number(kind === "external");
    seeds[i] = hashId(id);
    const prior = previous?.[id];
    if (Array.isArray(prior) && hasGraphPosition(prior[0], prior[1])) {
      positions[i * 2] = prior[0];
      positions[i * 2 + 1] = prior[1];
      seeded[i] = 1;
    }
  }

  const endpoints = new Int32Array(edges.length * 2);
  const similarities = new Float32Array(edges.length);
  const externalEdges = new Uint8Array(edges.length);
  const neighbors = new Int32Array(count).fill(-1);
  const ranks = new Uint32Array(count).fill(0xffffffff);
  const considerNeighbor = (index: number, neighbor: number) => {
    if (seeded[index] || !seeded[neighbor]) return;
    const rank = scramble(seeds[index] ^ Math.imul(seeds[neighbor], 0x9e3779b9));
    if (rank < ranks[index]) {
      ranks[index] = rank;
      neighbors[index] = neighbor;
    }
  };
  let used = 0;
  for (const edge of edges) {
    const source = ids.get(edge.source);
    const target = ids.get(edge.target);
    if (source === undefined || target === undefined || source === target || !Number.isFinite(edge.similarity)) continue;
    endpoints[used * 2] = source;
    endpoints[used * 2 + 1] = target;
    similarities[used] = edge.similarity;
    externalEdges[used] = Number(!!edge.external);
    used++;
    considerNeighbor(source, target);
    considerNeighbor(target, source);
  }
  for (let i = 0; i < count; i++) {
    if (seeded[i]) continue;
    const neighbor = neighbors[i];
    const x = neighbor >= 0 ? positions[neighbor * 2] : 0;
    const y = neighbor >= 0 ? positions[neighbor * 2 + 1] : 0;
    const angle = scramble(seeds[i]) / 0x100000000 * 2 * Math.PI;
    const spread = scramble(seeds[i] ^ 0x85ebca6b) / 0x100000000;
    const distance = neighbor >= 0 ? 32 + spread * 44 : 18 * Math.sqrt(count * spread + 1);
    positions[i * 2] = x + Math.cos(angle) * distance;
    positions[i * 2 + 1] = y + Math.sin(angle) * distance;
  }
  return { positions, externalNodes, endpoints: endpoints.subarray(0, used * 2),
    similarities: similarities.subarray(0, used), externalEdges: externalEdges.subarray(0, used) };
}

const MAX_DEPTH = 14;
const THETA_SQUARED = 1.21;
const MAX_RADIUS = 36;

class QuadTree {
  private readonly child: Int32Array;
  private readonly head: Int32Array;
  private readonly next: Int32Array;
  private readonly mass: Int32Array;
  private readonly x: Float32Array;
  private readonly y: Float32Array;
  private readonly half: Float32Array;
  private readonly centerX: Float32Array;
  private readonly centerY: Float32Array;
  private readonly firstChild: Int32Array;
  private readonly after: Int32Array;
  private used = 0;

  constructor(count: number) {
    // At most count occupied cells at each depth, even when positions coincide.
    const capacity = 1 + count * MAX_DEPTH;
    this.child = new Int32Array(capacity * 4);
    this.head = new Int32Array(capacity);
    this.firstChild = new Int32Array(capacity);
    this.after = new Int32Array(capacity);
    this.next = new Int32Array(count);
    this.mass = new Int32Array(capacity);
    this.x = new Float32Array(capacity);
    this.y = new Float32Array(capacity);
    this.half = new Float32Array(capacity);
    this.centerX = new Float32Array(capacity);
    this.centerY = new Float32Array(capacity);
  }

  private cell(x: number, y: number, half: number) {
    const cell = this.used++;
    this.child.fill(-1, cell * 4, cell * 4 + 4);
    this.head[cell] = -1;
    this.mass[cell] = 0;
    this.x[cell] = x;
    this.y[cell] = y;
    this.half[cell] = half;
    this.centerX[cell] = 0;
    this.centerY[cell] = 0;
    return cell;
  }

  private branch(cell: number, x: number, y: number) {
    const right = x >= this.x[cell];
    const bottom = y >= this.y[cell];
    const slot = cell * 4 + Number(right) + 2 * Number(bottom);
    if (this.child[slot] < 0) {
      const half = this.half[cell] * 0.5;
      this.child[slot] = this.cell(this.x[cell] + (right ? half : -half), this.y[cell] + (bottom ? half : -half), half);
    }
    return this.child[slot];
  }

  build(positions: Float32Array, activeNodes?: Int32Array | null, activeNodeCount = 0) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    const total = activeNodes ? activeNodeCount : positions.length / 2;
    this.used = 0;
    if (total === 0) {
      this.cell(0, 0, 10);
      this.firstChild[0] = -1;
      this.after[0] = -1;
      return;
    }
    for (let k = 0; k < total; k++) {
      const i = activeNodes ? activeNodes[k] : k;
      const x = positions[i * 2];
      const y = positions[i * 2 + 1];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    this.cell((minX + maxX) * 0.5, (minY + maxY) * 0.5, Math.max(maxX - minX, maxY - minY, 10) * 0.5 + 1);
    for (let k = 0; k < total; k++) {
      const i = activeNodes ? activeNodes[k] : k;
      const x = positions[i * 2];
      const y = positions[i * 2 + 1];
      let cell = 0;
      for (let depth = 0; ; depth++) {
        const mass = this.mass[cell]++;
        this.centerX[cell] += x;
        this.centerY[cell] += y;
        if (!mass || depth === MAX_DEPTH) {
          this.next[i] = this.head[cell];
          this.head[cell] = i;
          break;
        }
        const previous = this.head[cell];
        if (previous >= 0) {
          const px = positions[previous * 2];
          const py = positions[previous * 2 + 1];
          const child = this.branch(cell, px, py);
          this.head[cell] = -1;
          this.head[child] = previous;
          this.mass[child] = 1;
          this.centerX[child] = px;
          this.centerY[child] = py;
        }
        cell = this.branch(cell, x, y);
      }
    }
    this.thread(0, -1);
  }

  // Thread the tree once so force traversals can skip a subtree without a stack.
  private thread(cell: number, after: number) {
    this.after[cell] = after;
    this.centerX[cell] /= this.mass[cell];
    this.centerY[cell] /= this.mass[cell];
    let child = after;
    if (this.head[cell] < 0) {
      const start = cell * 4;
      for (let slot = start; slot < start + 4; slot++) {
        const current = this.child[slot];
        if (current < 0) continue;
        this.thread(current, child);
        child = current;
      }
    }
    this.firstChild[cell] = child;
  }

  repel(index: number, positions: Float32Array, velocities: Float32Array, radii: Float32Array, repel: number, alpha: number) {
    const offset = index * 2;
    const x = positions[offset], y = positions[offset + 1];
    const radius = radii[index] + 7;
    let vx = 0, vy = 0;
    const { half: halves, head, next, after, firstChild, centerX, centerY, mass, x: cellX, y: cellY } = this;
    let cell = 0;
    while (cell >= 0) {
      const leaf = head[cell];
      if (leaf >= 0) {
        for (let node = leaf; node >= 0; node = next[node]) {
          if (node === index) continue;
          let dx = positions[node * 2] - x;
          let dy = positions[node * 2 + 1] - y;
          if (dx === 0 && dy === 0) {
            dx = index < node ? 0.1 : -0.1;
            dy = (index ^ node) & 1 ? dx : -dx;
          }
          const distance2 = dx * dx + dy * dy;
          const reach = radius + radii[node];
          let force = -repel / Math.max(distance2, 25);
          if (distance2 < reach * reach) force -= (reach / Math.sqrt(distance2) - 1) * 0.28 * alpha;
          vx += dx * force;
          vy += dy * force;
        }
      } else {
        const half = halves[cell];
        const dx = centerX[cell] - x;
        const dy = centerY[cell] - y;
        const d2 = dx * dx + dy * dy;
        const reach = radius + MAX_RADIUS + half;
        if (d2 * THETA_SQUARED <= 4 * half * half || d2 <= reach * reach ||
          (Math.abs(x - cellX[cell]) <= half && Math.abs(y - cellY[cell]) <= half)) {
          cell = firstChild[cell];
          continue;
        }
        const force = (-repel * mass[cell]) / Math.max(d2, 25);
        vx += dx * force;
        vy += dy * force;
      }
      cell = after[cell];
    }
    velocities[offset] += vx;
    velocities[offset + 1] += vy;
  }
}

export class GraphLayout {
  readonly positions: Float32Array<ArrayBuffer>;
  private readonly velocities: Float32Array;
  private readonly tree: QuadTree;
  private readonly radii: Float32Array;
  private readonly degree: Int32Array;
  private readonly bias: Float32Array;
  private readonly distance: Float32Array;
  private readonly weight: Float32Array;
  private readonly activeEdges: Int32Array;
  private readonly edgeActive: Uint8Array;
  private readonly normalization: Float32Array;
  private readonly activeNodes: Int32Array;
  private readonly adjOffset: Int32Array;
  private readonly adjEdge: Int32Array;
  private readonly nodeStamp: Int32Array;
  private readonly edgeStamp: Int32Array;
  private readonly touchedNodes: Int32Array;
  private stamp = 0;
  private activeCount = 0;
  private activeMask: Uint8Array | null = null;
  private activeNodeCount = 0;
  private threshold = NaN;
  private forces = DEFAULT_GRAPH_FORCES;
  private alpha = 0;
  private limit = WARM_TICK_LIMIT;
  private pinned = -1;
  private slowTicks = 0;
  ticks = 0;
  maxSpeed = 0;
  active = false;

  constructor(private readonly data: LayoutData) {
    this.positions = data.positions;
    this.velocities = new Float32Array(this.positions.length);
    const nodes = data.externalNodes.length;
    const edges = data.similarities.length;
    this.tree = new QuadTree(nodes);
    this.radii = new Float32Array(nodes);
    this.degree = new Int32Array(nodes);
    this.bias = new Float32Array(edges);
    this.distance = new Float32Array(edges);
    this.weight = new Float32Array(edges);
    this.activeEdges = new Int32Array(edges);
    this.edgeActive = new Uint8Array(edges);
    this.normalization = new Float32Array(nodes);
    this.activeNodes = new Int32Array(nodes);
    this.nodeStamp = new Int32Array(nodes);
    this.edgeStamp = new Int32Array(edges);
    this.touchedNodes = new Int32Array(nodes);

    // Precompute CSR adjacency once so incremental live-build spawns run in O(deg) instead of O(E).
    this.adjOffset = new Int32Array(nodes + 1);
    const { endpoints } = data;
    for (let e = 0; e < edges; e++) {
      this.adjOffset[endpoints[e * 2] + 1]++;
      this.adjOffset[endpoints[e * 2 + 1] + 1]++;
    }
    for (let i = 0; i < nodes; i++) {
      this.adjOffset[i + 1] += this.adjOffset[i];
    }
    this.adjEdge = new Int32Array(edges * 2);
    const cursor = this.adjOffset.slice(0, nodes);
    for (let e = 0; e < edges; e++) {
      const a = endpoints[e * 2];
      const b = endpoints[e * 2 + 1];
      this.adjEdge[cursor[a]++] = e;
      this.adjEdge[cursor[b]++] = e;
      const sim = Math.min(1, Math.max(0, data.similarities[e]));
      this.distance[e] = 0.28 + (1 - sim) ** 1.7 * 2.2;
      this.weight[e] = data.externalEdges[e] ? 1 : 0.03 + sim ** 3 * 1.45;
    }
  }

  configure(forces: GraphForces, minSimilarity: number) {
    this.forces = forces;
    if (this.threshold === minSimilarity) return;
    this.threshold = minSimilarity;
    this.rebuildActiveGraph();
  }

  setActiveMask(mask: Uint8Array | null) {
    this.activeMask = mask;
    this.activeNodeCount = 0;
    if (mask) {
      for (let i = 0; i < mask.length; i++) {
        if (mask[i]) this.activeNodes[this.activeNodeCount++] = i;
      }
    }
    this.velocities.fill(0);
    if (!Number.isNaN(this.threshold)) this.rebuildActiveGraph();
  }

  spawnNodes(spawns: ReadonlyArray<{ index: number; x: number; y: number }>, heat = 0.55) {
    if (!spawns.length) return;
    const mask = this.activeMask;
    const prevLarge = (mask ? this.activeNodeCount : this.degree.length) > 250;
    const { endpoints, similarities, externalEdges, externalNodes } = this.data;

    let stamp = ++this.stamp;
    if (stamp >= 0x7fffffff) {
      this.nodeStamp.fill(0);
      this.edgeStamp.fill(0);
      stamp = this.stamp = 1;
    }
    let touchedCount = 0;
    const markTouched = (node: number) => {
      if (this.nodeStamp[node] === stamp) return;
      this.nodeStamp[node] = stamp;
      this.touchedNodes[touchedCount++] = node;
    };

    const newlyActivatedStart = this.activeNodeCount;
    for (const { index, x, y } of spawns) {
      this.positions[index * 2] = x;
      this.positions[index * 2 + 1] = y;
      this.velocities[index * 2] = 0;
      this.velocities[index * 2 + 1] = 0;
      if (mask && !mask[index]) {
        mask[index] = 1;
        this.activeNodes[this.activeNodeCount++] = index;
        markTouched(index);
      }
    }

    if (mask && !Number.isNaN(this.threshold)) {
      const threshold = Math.fround(this.threshold);
      for (let k = newlyActivatedStart; k < this.activeNodeCount; k++) {
        const u = this.activeNodes[k];
        const start = this.adjOffset[u];
        const end = this.adjOffset[u + 1];
        for (let pos = start; pos < end; pos++) {
          const e = this.adjEdge[pos];
          if (this.edgeActive[e]) continue;
          if (!externalEdges[e] && similarities[e] < threshold) continue;
          const a = endpoints[e * 2];
          const b = endpoints[e * 2 + 1];
          if (!mask[a] || !mask[b]) continue;
          this.edgeActive[e] = 1;
          this.activeEdges[this.activeCount++] = e;
          this.bias[e] = -1;
          this.degree[a]++;
          this.degree[b]++;
          markTouched(a);
          markTouched(b);
        }
      }

      const nextLarge = this.activeNodeCount > 250;
      if (prevLarge !== nextLarge) {
        for (let k = 0; k < this.activeNodeCount; k++) {
          const i = this.activeNodes[k];
          this.radii[i] = graphNodeRadius(this.degree[i], nextLarge, !!externalNodes[i]);
        }
      } else {
        for (let t = 0; t < touchedCount; t++) {
          const i = this.touchedNodes[t];
          this.radii[i] = graphNodeRadius(this.degree[i], nextLarge, !!externalNodes[i]);
        }
      }

      // Incrementally update bias and normalization only for active edges incident to touched nodes.
      for (let t = 0; t < touchedCount; t++) {
        const u = this.touchedNodes[t];
        const start = this.adjOffset[u];
        const end = this.adjOffset[u + 1];
        for (let pos = start; pos < end; pos++) {
          const e = this.adjEdge[pos];
          if (!this.edgeActive[e] || this.edgeStamp[e] === stamp) continue;
          this.edgeStamp[e] = stamp;
          const a = endpoints[e * 2];
          const b = endpoints[e * 2 + 1];
          const newBias = this.degree[a] / (this.degree[a] + this.degree[b]);
          const oldBias = this.bias[e];
          const w = this.weight[e];
          if (oldBias >= 0) {
            const delta = w * (newBias - oldBias);
            this.normalization[a] -= delta;
            this.normalization[b] += delta;
          } else {
            this.normalization[a] += w * (1 - newBias);
            this.normalization[b] += w * newBias;
          }
          this.bias[e] = newBias;
        }
      }
    }
    this.reheat(heat, COLD_TICK_LIMIT);
  }

  private rebuildActiveGraph() {
    const { endpoints, similarities, externalEdges, externalNodes } = this.data;
    const mask = this.activeMask;
    this.degree.fill(0);
    this.edgeActive.fill(0);
    const threshold = Math.fround(this.threshold);
    this.activeCount = 0;
    for (let e = 0; e < similarities.length; e++) {
      if (!externalEdges[e] && similarities[e] < threshold) continue;
      const a = endpoints[e * 2], b = endpoints[e * 2 + 1];
      if (mask && (!mask[a] || !mask[b])) continue;
      this.edgeActive[e] = 1;
      this.activeEdges[this.activeCount++] = e;
      this.degree[a]++;
      this.degree[b]++;
    }
    this.normalization.fill(0);
    for (let i = 0; i < this.activeCount; i++) {
      const e = this.activeEdges[i];
      const a = endpoints[e * 2], b = endpoints[e * 2 + 1];
      const bias = this.degree[a] / (this.degree[a] + this.degree[b]);
      this.bias[e] = bias;
      this.normalization[a] += this.weight[e] * (1 - bias);
      this.normalization[b] += this.weight[e] * bias;
    }
    const large = (mask ? this.activeNodeCount : this.degree.length) > 250;
    for (let i = 0; i < this.degree.length; i++) {
      this.radii[i] = graphNodeRadius(this.degree[i], large, !!externalNodes[i]);
    }
  }

  reheat(alpha: number, limit = WARM_TICK_LIMIT) {
    this.alpha = Math.max(this.active ? this.alpha : 0, alpha);
    this.ticks = 0;
    this.slowTicks = 0;
    this.limit = limit;
    this.active = this.positions.length > 0;
  }

  move(index: number, x: number, y: number, pinned: boolean) {
    this.pinned = pinned ? index : -1;
    this.positions[index * 2] = x;
    this.positions[index * 2 + 1] = y;
    this.velocities[index * 2] = 0;
    this.velocities[index * 2 + 1] = 0;
    this.reheat(0.28);
  }

  tick() {
    if (!this.active) return;
    const { positions, velocities, tree, radii, alpha, pinned, activeMask, activeNodes } = this;
    const { endpoints, externalEdges } = this.data;
    const { centerStrength, repelStrength, linkStrength, linkDistance } = this.forces;
    const nodeCount = activeMask ? this.activeNodeCount : radii.length;
    if (nodeCount > 1) {
      tree.build(positions, activeMask ? activeNodes : null, nodeCount);
      for (let k = 0; k < nodeCount; k++) {
        const node = activeMask ? activeNodes[k] : k;
        if (node !== pinned) tree.repel(node, positions, velocities, radii, repelStrength * alpha, alpha);
      }
    }
    for (let i = 0; i < this.activeCount; i++) {
      const e = this.activeEdges[i];
      const a = endpoints[e * 2], b = endpoints[e * 2 + 1];
      const ai = a * 2, bi = b * 2;
      const dx = positions[bi] - positions[ai];
      const dy = positions[bi + 1] - positions[ai + 1];
      const d = Math.sqrt(dx * dx + dy * dy) || 0.01;
      const rest = externalEdges[e] ? 76 : linkDistance * this.distance[e];
      const pull = (d - rest) / d * alpha * linkStrength * this.weight[e];
      // Cap total spring stiffness per node so dense clusters stay stable at high link strength.
      const towardB = pull * (1 - this.bias[e]) / Math.max(1, this.normalization[a] * linkStrength);
      const towardA = pull * this.bias[e] / Math.max(1, this.normalization[b] * linkStrength);
      velocities[ai] += dx * towardB;
      velocities[ai + 1] += dy * towardB;
      velocities[bi] -= dx * towardA;
      velocities[bi + 1] -= dy * towardA;
    }
    let maxSpeedSquared = 0;
    for (let k = 0; k < nodeCount; k++) {
      const index = activeMask ? activeNodes[k] : k;
      const i = index * 2;
      if (index === pinned) {
        velocities[i] = velocities[i + 1] = 0;
        continue;
      }
      const vx = (velocities[i] - positions[i] * centerStrength * alpha) * 0.6;
      const vy = (velocities[i + 1] - positions[i + 1] * centerStrength * alpha) * 0.6;
      const speedSquared = vx * vx + vy * vy;
      const scale = speedSquared > 6400 ? 80 / Math.sqrt(speedSquared) : 1;
      positions[i] += velocities[i] = vx * scale;
      positions[i + 1] += velocities[i + 1] = vy * scale;
      maxSpeedSquared = Math.max(maxSpeedSquared, Math.min(speedSquared, 6400));
    }
    this.maxSpeed = Math.sqrt(maxSpeedSquared);
    this.ticks++;
    // Give the layout time to untangle globally before cooling smoothly down to a near-zero stop speed.
    if (this.ticks > 20) this.alpha *= 0.992;
    this.slowTicks = this.maxSpeed < SETTLED_SPEED ? this.slowTicks + 1 : 0;
    this.active = this.slowTicks < 6 && this.ticks < this.limit;
  }
}

export async function computeGraphLayout(nodes: readonly LayoutNode[], edges: readonly LayoutEdge[], options: LayoutOptions = {}) {
  const { previousPositions, forces = DEFAULT_GRAPH_FORCES, minSimilarity = 0, yieldControl } = options;
  const layout = new GraphLayout(createLayoutData(nodes, edges, previousPositions));
  layout.configure(forces, minSimilarity);
  const warm = previousPositions !== undefined;
  layout.reheat(warm ? 0.03 : 1, warm ? WARM_TICK_LIMIT : COLD_TICK_LIMIT);
  let deadline = performance.now() + 12;
  while (layout.active) {
    layout.tick();
    if (yieldControl && layout.active && performance.now() >= deadline) {
      await yieldControl();
      deadline = performance.now() + 12;
    }
  }
  const positions = Object.create(null) as GraphPositions;
  nodes.forEach(({ id }, i) => { positions[id] = [layout.positions[i * 2], layout.positions[i * 2 + 1]]; });
  return { positions, ticks: layout.ticks, maxSpeed: layout.maxSpeed };
}
