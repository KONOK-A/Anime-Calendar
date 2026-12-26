import fragment from './cover.frag?raw';

export interface Frame {
  id: number;
  width: number;
  height: number;
  detail: boolean;
  paper: number[];
  printSize: number[];
  orbit: number[];
  sourceAspect: number;
  dark: boolean;
  bitmap?: ImageBitmap;
}
export interface Exposure { id: number; shade: ImageBitmap; sun: ImageBitmap; coating: ImageBitmap }

const vertex = `#version 300 es
out vec2 uv;
void main() {
  vec2 p = vec2(gl_VertexID == 1 ? 2. : 0., gl_VertexID == 2 ? 2. : 0.);
  uv = vec2(p.x, 1. - p.y);
  gl_Position = vec4(2. * p - 1., 0., 1.);
}`;

function createRenderer() {
  const surface = new OffscreenCanvas(1, 1);
  const gl = surface.getContext('webgl2', {
    alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, powerPreference: 'low-power',
  });
  if (!gl) throw Error('WebGL2 unavailable');
  surface.addEventListener('webglcontextlost', () => self.postMessage(null));
  const program = gl.createProgram()!;
  for (const [kind, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(kind)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error('Cover light program unavailable');
  gl.useProgram(program);
  const location = (name: string) => gl.getUniformLocation(program, name);
  const size = location('size'), paper = location('paper'), orbit = location('orbit');
  const dark = location('dark'), light = location('light');
  const detail = location('detail'), printSize = location('printSize');
  const coatingPass = location('coatingPass'), sourceAspect = location('sourceAspect');
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);

  const resize = (w: number, h: number) => {
    if (surface.width !== w) surface.width = w;
    if (surface.height !== h) surface.height = h;
    gl.viewport(0, 0, w, h);
  };
  return (frame: Frame) => {
    const { width, height, bitmap } = frame;
    // The full-resolution cover, text and hairlines stay in the DOM.
    const scale = Math.min(.86, Math.sqrt(300_000 / (width * height)));
    resize(Math.round(width * scale), Math.round(height * scale));
    if (bitmap) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
      gl.generateMipmap(gl.TEXTURE_2D);
    }
    gl.uniform2f(size, width, height);
    gl.uniform4fv(paper, frame.paper);
    gl.uniform1i(detail, Number(frame.detail));
    gl.uniform2fv(printSize, frame.printSize);
    gl.uniform3fv(orbit, frame.orbit);
    gl.uniform1f(dark, Number(frame.dark));
    gl.uniform1i(coatingPass, 0);
    // Bake two exposures from identical coordinates. No idle WebGL frame loop.
    const expose = (strength: number) => {
      gl.uniform1f(light, strength);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      return surface.transferToImageBitmap();
    };
    const shade = expose(.04), sun = expose(1.);
    // The fine bevel is in local print coordinates, separate from the full-size DOM image.
    resize(frame.printSize[0] * 2, frame.printSize[1] * 2);
    gl.uniform1i(coatingPass, 1);
    gl.uniform1f(sourceAspect, frame.sourceAspect);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const coating = surface.transferToImageBitmap();
    if (gl.isContextLost()) {
      shade.close();
      sun.close();
      coating.close();
      return self.postMessage(null);
    }
    self.postMessage({ id: frame.id, shade, sun, coating } satisfies Exposure, { transfer: [shade, sun, coating] });
  };
}

let render: ReturnType<typeof createRenderer> | undefined;
self.onmessage = ({ data }: MessageEvent<Frame>) => {
  try {
    render ??= createRenderer();
    render(data);
  } catch {
    self.postMessage(null);
  } finally {
    data.bitmap?.close();
  }
};
