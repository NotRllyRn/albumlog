export type Palette = Record<"surface" | "ink" | "ink2" | "ink3" | "reviewed" | "pending" | "queued" | "external" | "edge" | "focusEdge" | "sans" | "mono", string>;

export const enum EdgeStyle { Weak, Medium, Strong, Focused, External, ExternalDim }
export const enum NodeStyle { Reviewed, Pending, Queued, External, ExternalAdded }
export const EDGE_STYLE_COUNT = 6;
export const NODE_STYLE_COUNT = 5;

export function edgeColor(palette: Palette, style: EdgeStyle) {
  return style < EdgeStyle.Focused ? palette.edge : style === EdgeStyle.Focused ? palette.focusEdge : palette.external;
}

export function edgeAlpha(style: EdgeStyle, large: boolean, dim: boolean) {
  switch (style) {
    case EdgeStyle.Weak: return dim ? 0.1 : 0.2;
    case EdgeStyle.Medium: return dim ? 0.22 : 0.44;
    case EdgeStyle.Strong: return large ? (dim ? 0.4 : 0.86) : (dim ? 0.35 : 1);
    case EdgeStyle.ExternalDim: return 0.32;
    default: return 0.92;
  }
}

export function nodeColor(palette: Palette, style: NodeStyle) {
  switch (style) {
    case NodeStyle.Reviewed: return palette.reviewed;
    case NodeStyle.Pending: return palette.pending;
    case NodeStyle.External: return palette.external;
    default: return palette.queued;
  }
}

export function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}

export type DrawOptions = {
  width: number; height: number; zoom: number; palette: Palette; large: boolean; dim: boolean;
  edgeCapacity: number; nodeCapacity: number;
};

export interface GraphRenderer {
  begin(options: DrawOptions): void;
  edge(ax: number, ay: number, bx: number, by: number, style: EdgeStyle): void;
  node(x: number, y: number, r: number, style: NodeStyle, alpha: number, halo: number, match: boolean): void;
  end(): void;
}

function appendCircle(path: Path2D, x: number, y: number, r: number) {
  path.moveTo(x + r, y);
  path.arc(x, y, r, 0, 2 * Math.PI);
}

// Paths are built only for styles present in the frame.
type NodePaths = { body: Path2D; outline: Path2D | null };

export class CanvasGraphRenderer implements GraphRenderer {
  private options!: DrawOptions;
  private readonly edges: (Path2D | undefined)[] = new Array(EDGE_STYLE_COUNT);
  private readonly nodes: (NodePaths | undefined)[] = new Array(NODE_STYLE_COUNT * 2);
  private readonly halos: (Path2D | undefined)[] = new Array(NODE_STYLE_COUNT * 2);
  private matches: Path2D | null = null;

  constructor(private readonly ctx: CanvasRenderingContext2D) {}

  begin(options: DrawOptions) {
    this.options = options;
    this.edges.fill(undefined);
    this.nodes.fill(undefined);
    this.halos.fill(undefined);
    this.matches = null;
  }

  edge(ax: number, ay: number, bx: number, by: number, style: EdgeStyle) {
    const path = this.edges[style] ??= new Path2D();
    path.moveTo(ax, ay);
    path.lineTo(bx, by);
  }

  node(x: number, y: number, r: number, style: NodeStyle, alpha: number, halo: number, match: boolean) {
    const paths = this.nodes[style + (alpha < 1 ? NODE_STYLE_COUNT : 0)] ??= { body: new Path2D(), outline: null };
    appendCircle(paths.body, x, y, r);
    if (r >= 3.2 && (style === NodeStyle.Reviewed || style === NodeStyle.Queued)) {
      appendCircle(paths.outline ??= new Path2D(), x, y, r);
    }
    if (match) appendCircle(this.matches ??= new Path2D(), x, y, r + 7);
    if (halo) appendCircle(this.halos[style * 2 + Number(halo > 2)] ??= new Path2D(), x, y, r + 4.5);
  }

  end() {
    const { ctx, options: { palette, zoom, large, dim } } = this;
    ctx.lineCap = "butt";
    for (let i = 0; i < this.edges.length; i++) {
      const path = this.edges[i];
      if (!path) continue;
      ctx.strokeStyle = edgeColor(palette, i);
      ctx.globalAlpha = edgeAlpha(i, large, dim);
      ctx.lineWidth = i === EdgeStyle.Weak ? clamp(zoom * 0.8, 0.5, 0.95)
        : i === EdgeStyle.Medium ? clamp(zoom * 1.05, 0.75, 1.25)
          : i === EdgeStyle.Strong ? clamp(zoom * 1.3, 1.05, 1.75) : 1.6;
      ctx.setLineDash(i >= EdgeStyle.External ? [5, 4] : []);
      ctx.stroke(path);
    }
    ctx.setLineDash([]);
    if (this.matches) {
      ctx.globalAlpha = 0.22;
      ctx.fillStyle = palette.pending;
      ctx.fill(this.matches);
    }
    ctx.globalAlpha = 1;
    for (let i = 0; i < this.halos.length; i++) {
      const path = this.halos[i];
      if (!path) continue;
      ctx.strokeStyle = nodeColor(palette, Math.floor(i / 2));
      ctx.lineWidth = i % 2 ? 2.2 : 1.4;
      ctx.stroke(path);
    }
    for (let i = this.nodes.length - 1; i >= 0; i--) {
      const paths = this.nodes[i];
      if (!paths) continue;
      const style = i % NODE_STYLE_COUNT;
      const color = nodeColor(palette, style);
      const ring = style === NodeStyle.Pending || style >= NodeStyle.External;
      ctx.globalAlpha = i < NODE_STYLE_COUNT ? 1 : 0.2;
      ctx.fillStyle = ring ? palette.surface : color;
      ctx.fill(paths.body);
      if (ring) {
        ctx.setLineDash(style === NodeStyle.External ? [3, 2.5] : []);
        ctx.lineWidth = style === NodeStyle.Pending ? 1.35 : 1.8;
        ctx.strokeStyle = color;
        ctx.stroke(paths.body);
        ctx.setLineDash([]);
      } else if (paths.outline) {
        ctx.lineWidth = 1;
        ctx.strokeStyle = palette.surface;
        ctx.stroke(paths.outline);
      }
    }
    ctx.globalAlpha = 1;
  }
}
