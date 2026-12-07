import { EDGE_STYLE_COUNT, NODE_STYLE_COUNT, edgeAlpha, edgeColor, nodeColor, EdgeStyle, NodeStyle, type DrawOptions, type GraphRenderer, type Palette } from "./graph-renderer";

const edgeVertex = `#version 300 es
layout(location = 0) in vec4 a_line;
uniform vec2 u_size;
flat out int v_style;
out float v_distance;
void main() {
  gl_Position = vec4(a_line.xy / u_size * vec2(2., -2.) + vec2(-1., 1.), 0., 1.);
  v_style = int(a_line.z);
  v_distance = a_line.w;
}`;

const edgeFragment = `#version 300 es
precision highp float;
flat in int v_style;
in float v_distance;
uniform vec4 u_colors[${EDGE_STYLE_COUNT}];
out vec4 color;
void main() {
  if (v_style >= ${EdgeStyle.External} && mod(v_distance, 9.) > 5.) discard;
  vec4 tint = u_colors[v_style];
  color = vec4(tint.rgb * tint.a, tint.a);
}`;

const nodeVertex = `#version 300 es
layout(location = 0) in vec4 a_circle;
layout(location = 1) in vec3 a_effects;
uniform vec2 u_size;
out vec2 v_offset;
flat out vec4 v_circle;
flat out float v_match;
void main() {
  vec2 corner = vec2((gl_VertexID & 1) == 0 ? -1. : 1., gl_VertexID < 2 ? -1. : 1.);
  float pad = (a_effects.z > 0. ? 8. : a_effects.y > 0. ? 7. : 2.);
  v_offset = corner * (a_circle.z + pad);
  v_circle = vec4(a_circle.zw, a_effects.xy);
  v_match = a_effects.z;
  gl_Position = vec4((a_circle.xy + v_offset) / u_size * vec2(2., -2.) + vec2(-1., 1.), 0., 1.);
}`;

const nodeFragment = `#version 300 es
precision highp float;
in vec2 v_offset;
flat in vec4 v_circle;
flat in float v_match;
uniform vec4 u_colors[${NODE_STYLE_COUNT}];
uniform vec4 u_surface;
uniform vec4 u_match;
out vec4 color;
vec4 over(vec4 top, vec4 bottom) {
  return top + bottom * (1. - top.a);
}
vec4 coverage(vec4 base, float alpha) {
  float a = base.a * alpha;
  return vec4(base.rgb * a, a);
}
float disk(float d, float radius, float aa) {
  return 1. - smoothstep(radius - aa, radius + aa, d);
}
void main() {
  float d = length(v_offset);
  float aa = max(fwidth(d) * .5, .25);
  float r = v_circle.x;
  int style = int(v_circle.y);
  float alpha = v_circle.z;
  float halo = v_circle.w;
  vec4 tint = u_colors[style];
  float outer = r + (v_match > 0. ? 7. : halo > 0. ? 4.5 + halo * .5 : 1.);
  if (d > outer + aa) discard;
  vec4 result = v_match > 0. ? coverage(u_match, .22 * disk(d, r + 7., aa)) : vec4(0.);
  if (halo > 0.) {
    float outline = disk(d, r + 4.5 + halo * .5, aa) - disk(d, r + 4.5 - halo * .5, aa);
    result = over(coverage(tint, outline * alpha), result);
  }
  if (style == ${NodeStyle.Pending} || style >= ${NodeStyle.External}) {
    float halfStroke = style == ${NodeStyle.Pending} ? .675 : .9;
    float fill = disk(d, r, aa);
    float ring = disk(d, r + halfStroke, aa) - disk(d, r - halfStroke, aa);
    if (style == ${NodeStyle.External} && ring > 0.) {
      float dx = v_offset.x == 0. ? 1e-6 : v_offset.x;
      float dash = mod((atan(v_offset.y, dx) + 3.14159) * r, 5.5);
      ring *= 1. - smoothstep(2.7, 3.3, dash);
    }
    result = over(coverage(tint, ring * alpha), over(coverage(u_surface, fill * alpha), result));
  } else {
    float fill = disk(d, r, aa);
    if (r >= 3.2) {
      float outline = disk(d, r + .5, aa) - disk(d, r - .5, aa);
      result = over(coverage(u_surface, outline * alpha), over(coverage(tint, fill * alpha), result));
    } else {
      result = over(coverage(tint, fill * alpha), result);
    }
  }
  color = result;
}`;

type Batch = {
  program: WebGLProgram;
  vao: WebGLVertexArrayObject;
  buffer: WebGLBuffer;
  size: WebGLUniformLocation | null;
  colors: WebGLUniformLocation | null;
  vertices: Float32Array<ArrayBuffer>;
  used: number;
  capacity: number;
};

function shader(gl: WebGL2RenderingContext, type: number, source: string) {
  const handle = gl.createShader(type);
  if (!handle) throw new Error("Could not create graph shader");
  gl.shaderSource(handle, source);
  gl.compileShader(handle);
  if (gl.getShaderParameter(handle, gl.COMPILE_STATUS)) return handle;
  const message = gl.getShaderInfoLog(handle);
  gl.deleteShader(handle);
  throw new Error(message ?? "Graph shader compilation failed");
}

function batch(gl: WebGL2RenderingContext, vertex: string, fragment: string, attributes: number[], instanced: boolean): Batch {
  const vs = shader(gl, gl.VERTEX_SHADER, vertex);
  let fs: WebGLShader | undefined;
  const program = gl.createProgram();
  const vao = gl.createVertexArray();
  const buffer = gl.createBuffer();
  try {
    if (!program || !vao || !buffer) throw new Error("Could not create graph buffers");
    fs = shader(gl, gl.FRAGMENT_SHADER, fragment);
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? "Graph shader linking failed");
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    const stride = attributes.reduce((total, count) => total + count * 4, 0);
    let offset = 0;
    attributes.forEach((count, i) => {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, count, gl.FLOAT, false, stride, offset);
      if (instanced) gl.vertexAttribDivisor(i, 1);
      offset += count * 4;
    });
    gl.bindVertexArray(null);
    return { program, vao, buffer, size: gl.getUniformLocation(program, "u_size"),
      colors: gl.getUniformLocation(program, "u_colors[0]"), vertices: new Float32Array(0), used: 0, capacity: 0 };
  } catch (error) {
    gl.deleteProgram(program);
    gl.deleteVertexArray(vao);
    gl.deleteBuffer(buffer);
    throw error;
  } finally {
    gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
  }
}

function deleteBatch(gl: WebGL2RenderingContext, data: Batch) {
  gl.deleteVertexArray(data.vao);
  gl.deleteBuffer(data.buffer);
  gl.deleteProgram(data.program);
}

export class WebGLGraphRenderer implements GraphRenderer {
  private readonly edges: Batch;
  private readonly nodes: Batch;
  private readonly surfaceUniform: WebGLUniformLocation | null;
  private readonly matchUniform: WebGLUniformLocation | null;
  private readonly baseEdges = new Float32Array(EDGE_STYLE_COUNT * 4);
  private readonly edgeColors = new Float32Array(EDGE_STYLE_COUNT * 4);
  private readonly nodeColors = new Float32Array(NODE_STYLE_COUNT * 4);
  private readonly surface = new Float32Array(4);
  private readonly match = new Float32Array(4);
  private palette: Palette | undefined;
  private options!: DrawOptions;

  static create(canvas: HTMLCanvasElement) {
    try {
      const gl = canvas.getContext("webgl2", {
        alpha: true, antialias: false, depth: false, stencil: false, failIfMajorPerformanceCaveat: true,
      });
      return gl ? new WebGLGraphRenderer(gl) : null;
    } catch {
      return null;
    }
  }

  private constructor(private readonly gl: WebGL2RenderingContext) {
    this.edges = batch(gl, edgeVertex, edgeFragment, [4], false);
    try {
      this.nodes = batch(gl, nodeVertex, nodeFragment, [4, 3], true);
    } catch (error) {
      deleteBatch(gl, this.edges);
      throw error;
    }
    this.surfaceUniform = gl.getUniformLocation(this.nodes.program, "u_surface");
    this.matchUniform = gl.getUniformLocation(this.nodes.program, "u_match");
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(0, 0, 0, 0);
  }

  destroy() {
    deleteBatch(this.gl, this.edges);
    deleteBatch(this.gl, this.nodes);
  }

  private readColors(palette: Palette) {
    const pixel = document.createElement("canvas");
    pixel.width = pixel.height = 1;
    const ctx = pixel.getContext("2d", { willReadFrequently: true })!;
    const read = (color: string, target: Float32Array, offset = 0) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const { data } = ctx.getImageData(0, 0, 1, 1);
      for (let i = 0; i < 4; i++) target[offset + i] = data[i] / 255;
    };
    for (let i = 0; i < EDGE_STYLE_COUNT; i++) read(edgeColor(palette, i), this.baseEdges, i * 4);
    for (let i = 0; i < NODE_STYLE_COUNT; i++) read(nodeColor(palette, i), this.nodeColors, i * 4);
    read(palette.surface, this.surface);
    read(palette.pending, this.match);
  }

  begin(options: DrawOptions) {
    this.options = options;
    if (this.palette !== options.palette) {
      this.palette = options.palette;
      this.readColors(options.palette);
    }
    this.edgeColors.set(this.baseEdges);
    for (let i = 0; i < EDGE_STYLE_COUNT; i++) this.edgeColors[i * 4 + 3] *= edgeAlpha(i, options.large, options.dim);
    this.prepare(this.edges, options.edgeCapacity * 8);
    this.prepare(this.nodes, options.nodeCapacity * 7);
  }

  private prepare(data: Batch, size: number) {
    data.used = 0;
    if (data.vertices.length < size) data.vertices = new Float32Array(size);
  }

  edge(ax: number, ay: number, bx: number, by: number, style: EdgeStyle) {
    const { vertices, used } = this.edges;
    vertices[used] = ax;
    vertices[used + 1] = ay;
    vertices[used + 2] = style;
    vertices[used + 3] = 0;
    vertices[used + 4] = bx;
    vertices[used + 5] = by;
    vertices[used + 6] = style;
    vertices[used + 7] = style >= EdgeStyle.External ? Math.hypot(bx - ax, by - ay) : 0;
    this.edges.used += 8;
  }

  node(x: number, y: number, r: number, style: NodeStyle, alpha: number, halo: number, match: boolean) {
    const { vertices, used } = this.nodes;
    vertices[used] = x;
    vertices[used + 1] = y;
    vertices[used + 2] = r;
    vertices[used + 3] = style;
    vertices[used + 4] = alpha;
    vertices[used + 5] = halo;
    vertices[used + 6] = Number(match);
    this.nodes.used += 7;
  }

  private upload(data: Batch, colors: Float32Array) {
    const { gl, options } = this;
    gl.useProgram(data.program);
    gl.bindVertexArray(data.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, data.buffer);
    if (data.capacity < data.vertices.length) {
      data.capacity = data.vertices.length;
      gl.bufferData(gl.ARRAY_BUFFER, data.vertices.byteLength, gl.DYNAMIC_DRAW);
    }
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, data.vertices, 0, data.used);
    gl.uniform2f(data.size, options.width, options.height);
    gl.uniform4fv(data.colors, colors);
  }

  end() {
    const { gl, edges, nodes } = this;
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (edges.used) {
      this.upload(edges, this.edgeColors);
      gl.drawArrays(gl.LINES, 0, edges.used / 4);
    }
    if (nodes.used) {
      this.upload(nodes, this.nodeColors);
      gl.uniform4fv(this.surfaceUniform, this.surface);
      gl.uniform4fv(this.matchUniform, this.match);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, nodes.used / 7);
    }
  }
}
