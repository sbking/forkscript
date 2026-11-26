// WebGPU WGSL ray-marched translucent Optical Chrono-Prism + 4 concentric orbital rings + RGB dispersion.
// Gracefully returns null if WebGPU is unavailable or shader validation fails so app.js boots prism-2d.js.

import { drawPrismOverlay } from "./prism-overlay.js"

const WGSL_SOURCE = /* wgsl */ `
struct Uniforms {
  data: array<vec4<f32>, 4>,
};

@group(0) @binding(0) var<uniform> uni: Uniforms;

struct VSOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vsMain(@builtin(vertex_index) vid: u32) -> VSOut {
  var coords = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0)
  );
  let p = coords[vid];
  var out: VSOut;
  out.pos = vec4<f32>(p, 0.0, 1.0);
  out.uv = p * 0.5 + vec2<f32>(0.5, 0.5);
  return out;
}

fn rot2(a: f32) -> mat2x2<f32> {
  let c = cos(a);
  let s = sin(a);
  return mat2x2<f32>(c, -s, s, c);
}

fn sdOctahedron(p: vec3<f32>, s: f32) -> f32 {
  let q = abs(p);
  return (q.x + q.y + q.z - s) * 0.57735027;
}

fn sdTorus(p: vec3<f32>, t: vec2<f32>) -> f32 {
  let q = vec2<f32>(length(p.xz) - t.x, p.y);
  return length(q) - t.y;
}

fn ringDist(p: vec3<f32>, radius: f32, tiltX: f32, tiltZ: f32, spin: f32) -> f32 {
  var q = p;
  let rz = rot2(tiltZ);
  let qxy = rz * q.xy;
  q = vec3<f32>(qxy.x, qxy.y, q.z);
  let rx = rot2(tiltX);
  let qyz = rx * q.yz;
  q = vec3<f32>(q.x, qyz.x, qyz.y);
  let ry = rot2(spin);
  let qxz = ry * q.xz;
  q = vec3<f32>(qxz.x, q.y, qxz.y);
  return sdTorus(q, vec2<f32>(radius, 0.009));
}

fn mapPrismOnly(p: vec3<f32>, time: f32, ringMode: f32) -> f32 {
  var q = p;
  let ry = rot2(time * 0.36 + ringMode * 0.72);
  let rx = rot2(0.46 + sin(time * 0.24) * 0.14);
  let qxz = ry * q.xz;
  q = vec3<f32>(qxz.x, q.y, qxz.y);
  let qyz = rx * q.yz;
  q = vec3<f32>(q.x, qyz.x, qyz.y);
  return sdOctahedron(q, 0.62);
}

fn mapScene(p: vec3<f32>, time: f32, ringMode: f32) -> vec2<f32> {
  let dPrism = mapPrismOnly(p, time, ringMode);
  let r0 = ringDist(p, 0.98, 1.12, -0.35, time * 0.18);
  let r1 = ringDist(p, 1.18, 0.96, 0.24, -time * 0.14);
  let r2 = ringDist(p, 1.38, 1.24, -0.58, time * 0.11);
  let r3 = ringDist(p, 1.58, 0.88, 0.62, -time * 0.09);

  var bestD = dPrism;
  var bestId = 1.0;

  if (r0 < bestD) { bestD = r0; bestId = 2.0; }
  if (r1 < bestD) { bestD = r1; bestId = 3.0; }
  if (r2 < bestD) { bestD = r2; bestId = 4.0; }
  if (r3 < bestD) { bestD = r3; bestId = 5.0; }

  return vec2<f32>(bestD, bestId);
}

fn calcPrismNormal(p: vec3<f32>, time: f32, ringMode: f32) -> vec3<f32> {
  let e = 0.0022;
  let k = vec2<f32>(1.0, -1.0);
  return normalize(
    k.xyy * mapPrismOnly(p + k.xyy * e, time, ringMode) +
    k.yyx * mapPrismOnly(p + k.yyx * e, time, ringMode) +
    k.yxy * mapPrismOnly(p + k.yxy * e, time, ringMode) +
    k.xxx * mapPrismOnly(p + k.xxx * e, time, ringMode)
  );
}

fn ringPalette(idx: i32) -> vec3<f32> {
  let m = ((idx % 4) + 4) % 4;
  if (m == 0) { return vec3<f32>(0.22, 0.95, 1.0); }
  if (m == 1) { return vec3<f32>(1.0, 0.75, 0.23); }
  if (m == 2) { return vec3<f32>(0.66, 0.44, 1.0); }
  return vec3<f32>(0.20, 0.96, 0.64);
}

fn hash21(p: vec2<f32>) -> f32 {
  let h = dot(p, vec2<f32>(127.1, 311.7));
  return fract(sin(h) * 43758.5453123);
}

fn causticField(uv: vec2<f32>, ptr: vec2<f32>, time: f32) -> f32 {
  var p = uv * 2.1 + (ptr - vec2<f32>(0.5, 0.5)) * 0.25;
  var acc = 0.0;
  var amp = 0.55;
  for (var i = 0; i < 4; i = i + 1) {
    let fi = f32(i);
    let r = rot2(0.55 + fi * 0.68 + time * 0.035);
    p = r * p * 1.44;
    p = p + vec2<f32>(sin(p.y * 1.2 + time * 0.22), cos(p.x * 1.2 - time * 0.18));
    acc = acc + amp * abs(sin(p.x + p.y));
    amp = amp * 0.52;
  }
  return acc;
}

fn backdropColor(uv: vec2<f32>, ptr: vec2<f32>, time: f32, accent: vec3<f32>, branches: f32) -> vec3<f32> {
  let cVal = causticField(uv, ptr, time);
  let deepObsidian = vec3<f32>(0.025, 0.030, 0.062);
  let slateNebula = vec3<f32>(0.052, 0.072, 0.145);
  var col = mix(deepObsidian, slateNebula, clamp(cVal * 0.42, 0.0, 1.0));

  let radialGlow = exp(-dot(uv, uv) * 2.2);
  col = col + accent * radialGlow * (0.13 + min(0.14, branches * 0.012));

  // Subtle right-side spectral dispersion fan
  let fanAngle = atan2(uv.y, max(0.06, uv.x));
  if (uv.x > 0.04) {
    let fanMask = exp(-abs(fanAngle) * 4.2) * smoothstep(0.04, 0.45, uv.x);
    let spectrum = 0.5 + 0.5 * cos(vec3<f32>(0.0, 2.094, 4.188) + fanAngle * 4.2 - time * 0.55);
    col = col + spectrum * fanMask * (0.13 + min(0.18, branches * 0.015));
  }

  // Subtle starfield dust
  let cell = floor(uv * 28.0);
  let f = fract(uv * 28.0) - vec2<f32>(0.5, 0.5);
  let rnd = hash21(cell);
  if (rnd > 0.965) {
    let star = exp(-dot(f, f) * 42.0) * (0.35 + 0.35 * sin(time * 1.6 + rnd * 30.0));
    col = col + vec3<f32>(0.85, 0.92, 1.0) * star;
  }
  return col;
}

@fragment
fn fsMain(in: VSOut) -> @location(0) vec4<f32> {
  let u0 = uni.data[0];
  let u1 = uni.data[1];
  let u2 = uni.data[2];

  let time = u0.x;
  let res = vec2<f32>(max(u0.y, 1.0), max(u0.z, 1.0));
  let ptr = u1.xy;
  let branches = u1.z;
  let ringMode = u1.w;
  let sealPulse = u2.x;
  let abortPulse = u2.y;

  let aspect = res.x / res.y;
  let centered = (in.uv - vec2<f32>(0.5, 0.49)) * vec2<f32>(aspect, 1.0);
  let activeIdx = i32(floor(ringMode));
  let accent = ringPalette(activeIdx);

  var col = backdropColor(centered, ptr, time, accent, branches);

  // Camera pulled back so prism + all 4 orbital rings sit cleanly inside viewport
  let ro = vec3<f32>((ptr.x - 0.5) * 0.32, (ptr.y - 0.5) * -0.22, 5.4);
  let rd = normalize(vec3<f32>(centered.x, -centered.y, -2.05));

  var t = 0.0;
  var hitId = 0.0;
  for (var step = 0; step < 64; step = step + 1) {
    let p = ro + rd * t;
    let d = mapScene(p, time, ringMode);
    if (d.x < 0.0022) {
      hitId = d.y;
      break;
    }
    if (t > 9.0) {
      break;
    }
    t = t + d.x * 0.9;
  }

  if (hitId > 0.5) {
    let hitPos = ro + rd * t;

    if (hitId < 1.5) {
      // Translucent optical crystal with RGB chromatic dispersion + internal core glow
      let n = calcPrismNormal(hitPos, time, ringMode);
      let fresnel = pow(1.0 - max(dot(n, -rd), 0.0), 2.6);

      let refrR = refract(rd, n, 0.76);
      let refrG = refract(rd, n, 0.80);
      let refrB = refract(rd, n, 0.85);

      let bgR = backdropColor(centered + refrR.xy * 0.24, ptr, time, accent, branches).x;
      let bgG = backdropColor(centered + refrG.xy * 0.24, ptr, time, accent, branches).y;
      let bgB = backdropColor(centered + refrB.xy * 0.24, ptr, time, accent, branches).z;
      var transmitted = vec3<f32>(bgR, bgG, bgB) * 1.45;

      // Internal luminous prism core + facet dispersion sheen
      let coreGlow = exp(-length(hitPos) * 3.4);
      let facetTint = vec3<f32>(
        0.5 + 0.5 * sin(n.x * 4.2 + time * 0.7),
        0.5 + 0.5 * sin(n.y * 4.2 + time * 0.7 + 2.1),
        0.5 + 0.5 * sin(n.z * 4.2 + time * 0.7 + 4.2)
      );
      transmitted = transmitted + accent * coreGlow * 0.42 + facetTint * 0.14;

      // Specular & crisp crystal bevel edges
      let lightDir = normalize(vec3<f32>(-0.65, 0.6, 0.55));
      let halfVec = normalize(lightDir - rd);
      let spec = pow(max(dot(n, halfVec), 0.0), 48.0);
      let edgeHighlight = smoothstep(0.18, 0.95, fresnel);

      let sealAmber = vec3<f32>(1.0, 0.75, 0.23) * sealPulse * (0.45 + fresnel * 0.85);
      let abortMagenta = vec3<f32>(1.0, 0.24, 0.54) * abortPulse * 0.7;

      col = mix(col, transmitted, 0.74) + (accent * 0.65 + vec3<f32>(0.25)) * edgeHighlight * 0.6 + vec3<f32>(spec * 0.85) + sealAmber + abortMagenta;
    } else {
      // One of the 4 concentric handler rings
      let ringIdx = i32(round(hitId - 2.0));
      let rColor = ringPalette(ringIdx);
      let isActive = ringIdx == activeIdx;
      let intensity = select(0.28, 0.92, isActive);
      col = mix(col, rColor * (0.7 + 0.3 * sin(time * 2.0 + hitPos.x * 3.0)), intensity);
    }
  }

  // Seal & abort radial waves
  let rDist = length(centered);
  col = col + vec3<f32>(1.0, 0.75, 0.23) * sealPulse * exp(-abs(rDist - (1.0 - sealPulse) * 0.55) * 16.0) * 0.35;
  col = col + vec3<f32>(1.0, 0.24, 0.54) * abortPulse * exp(-abs(rDist - (1.0 - abortPulse) * 0.75) * 14.0) * 0.4;

  // Soft cinematic vignette
  let vig = 1.0 - dot(in.uv - vec2<f32>(0.5, 0.5), in.uv - vec2<f32>(0.5, 0.5)) * 0.7;
  col = col * clamp(vig, 0.38, 1.0);

  return vec4<f32>(clamp(col, vec3<f32>(0.0), vec3<f32>(1.0)), 1.0);
}
`

export async function createPrismGPU(glCanvas, overlayCanvas, options = {}) {
  if (!navigator.gpu) return null
  try {
    const adapter = await navigator.gpu.requestAdapter()
    if (!adapter) return null
    const device = await adapter.requestDevice()
    const context = glCanvas.getContext("webgpu")
    if (!context) return null
    const format = navigator.gpu.getPreferredCanvasFormat()
    context.configure({ device, format, alphaMode: "opaque" })

    device.pushErrorScope("validation")
    const module = device.createShaderModule({ code: WGSL_SOURCE })
    const pipeline = await device.createRenderPipelineAsync({
      layout: "auto",
      vertex: { module, entryPoint: "vsMain" },
      fragment: { module, entryPoint: "fsMain", targets: [{ format }] },
      primitive: { topology: "triangle-list" },
    })

    const uniformBuffer = device.createBuffer({
      size: 64,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })

    const bindGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
    })

    const validationErr = await device.popErrorScope()
    if (validationErr) {
      device.destroy()
      return null
    }

    const overlayCtx = overlayCanvas.getContext("2d")
    const uniformData = new Float32Array(16)
    const state = {
      pointerX: 0.5,
      pointerY: 0.5,
      ringMode: 0,
      branches: options.initialBranches ?? [],
      sealPulse: 0,
      abortPulse: 0,
      fracture: 1,
      paused: false,
      reducedMotion: Boolean(options.reducedMotion),
      freezeSeconds: options.freezeSeconds ?? null,
    }

    let rafId = 0
    let startMs = performance.now()
    let stopped = false
    let width = 1
    let height = 1
    let dpr = 1

    function resize() {
      const rect = glCanvas.parentElement?.getBoundingClientRect()
      width = Math.max(1, Math.round(rect?.width || window.innerWidth))
      height = Math.max(1, Math.round(rect?.height || window.innerHeight))
      dpr = Math.min(window.devicePixelRatio || 1, 2)
      glCanvas.width = Math.round(width * dpr)
      glCanvas.height = Math.round(height * dpr)
      overlayCanvas.width = Math.round(width * dpr)
      overlayCanvas.height = Math.round(height * dpr)
      if (overlayCtx) overlayCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
    }

    function renderFrame(nowMs) {
      if (stopped) return
      const nowSec =
        state.freezeSeconds !== null
          ? state.freezeSeconds
          : state.reducedMotion
            ? 2.4
            : (nowMs - startMs) * 0.001

      state.sealPulse = Math.max(0, state.sealPulse * 0.93)
      state.abortPulse = Math.max(0, state.abortPulse * 0.91)

      uniformData[0] = nowSec
      uniformData[1] = width
      uniformData[2] = height
      uniformData[3] = state.fracture
      uniformData[4] = state.pointerX
      uniformData[5] = state.pointerY
      uniformData[6] = state.branches.length
      uniformData[7] = state.ringMode
      uniformData[8] = state.sealPulse
      uniformData[9] = state.abortPulse
      uniformData[10] = dpr
      uniformData[11] = state.reducedMotion ? 1 : 0

      device.queue.writeBuffer(uniformBuffer, 0, uniformData)
      const encoder = device.createCommandEncoder()
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: context.getCurrentTexture().createView(),
            clearValue: { r: 0.025, g: 0.03, b: 0.062, a: 1 },
            loadOp: "clear",
            storeOp: "store",
          },
        ],
      })
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, bindGroup)
      pass.draw(3)
      pass.end()
      device.queue.submit([encoder.finish()])

      if (overlayCtx) drawPrismOverlay(overlayCtx, width, height, state, nowSec)

      if (!state.paused && state.freezeSeconds === null && !state.reducedMotion) {
        rafId = requestAnimationFrame(renderFrame)
      }
    }

    resize()
    glCanvas.classList.add("is-live")

    return {
      backend: "webgpu",
      start() {
        stopped = false
        cancelAnimationFrame(rafId)
        renderFrame(performance.now())
      },
      stop() {
        stopped = true
        cancelAnimationFrame(rafId)
      },
      resize() {
        resize()
        if (state.paused || state.reducedMotion || state.freezeSeconds !== null) renderFrame(performance.now())
      },
      setPaused(p) {
        state.paused = Boolean(p)
        if (!state.paused) {
          startMs = performance.now()
          renderFrame(startMs)
        }
      },
      setPointer(nx, ny) {
        state.pointerX = nx
        state.pointerY = ny
      },
      setBranches(list) {
        state.branches = list
        if (state.paused || state.reducedMotion || state.freezeSeconds !== null) renderFrame(performance.now())
      },
      setRingMode(idx) {
        state.ringMode = idx | 0
        if (state.paused || state.reducedMotion || state.freezeSeconds !== null) renderFrame(performance.now())
      },
      triggerSeal() {
        state.sealPulse = 1
        if (state.paused || state.reducedMotion) renderFrame(performance.now())
      },
      triggerAbort() {
        state.abortPulse = 1
        if (state.paused || state.reducedMotion) renderFrame(performance.now())
      },
      destroy() {
        stopped = true
        cancelAnimationFrame(rafId)
        try {
          uniformBuffer.destroy()
          device.destroy()
        } catch {
          // ignore
        }
      },
    }
  } catch {
    return null
  }
}
