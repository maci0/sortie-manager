// The airspace. Every entry point runs on WebGPU and on WebGL2: no storage buffers, no compute.
// Colours are linear light; `fs_present` maps them to the display.

struct Globals {
  view: mat4x4<f32>,
  eye: vec4<f32>,    // xyz, seconds
  right: vec4<f32>,  // xyz, world units per pixel at distance 1
  up: vec4<f32>,     // xyz, z of the instant shown
  area: vec4<f32>,   // half width, depth, height, lane spacing
  look: vec4<f32>,   // top of the scale, tick, flatness, focus
  size: vec4<f32>,   // pixels
}
struct Pose { a: vec4<f32>, b: vec4<f32> } // lane, altitude, shown, lamp; accent, climb, flow, -

@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<uniform> poses: array<Pose, 512>;

// The page's tokens (web/style.css) in linear light.
const NIGHT = vec3<f32>(0.0033, 0.0044, 0.0080);
const HAZE = vec3<f32>(0.0085, 0.0125, 0.0260);
const RULE = vec3<f32>(0.2874, 0.3372, 0.4621);
const CYAN = vec3<f32>(0.1620, 0.6038, 1.0);
const ROUTE = vec3<f32>(0.3420, 0.4072, 1.0);
const GREEN = vec3<f32>(0.0648, 0.7379, 0.4125);
const AMBER = vec3<f32>(0.9387, 0.5520, 0.1441);
const RED = vec3<f32>(1.0, 0.2462, 0.3050);
const IDLE = vec3<f32>(0.3325, 0.3916, 0.5395);

// Lamp order of core.rs: failed, caution, running, idle.
fn lamp(i: f32) -> vec3<f32> {
  if (i < 0.5) { return RED; }
  if (i < 1.5) { return AMBER; }
  if (i < 2.5) { return GREEN; }
  return IDLE;
}
// A running machine's trail is the measured quantity, in the page's trace colour.
fn trace(i: f32) -> vec3<f32> {
  if (i > 1.5 && i < 2.5) { return CYAN; }
  return lamp(i);
}
fn corner(i: u32) -> vec2<f32> {
  return vec2<f32>(select(0.0, 1.0, i == 1u || i == 2u || i == 4u), select(0.0, 1.0, i == 2u || i == 4u || i == 5u));
}
// The others step back while one machine is selected.
fn pose_at(slot: f32) -> u32 {
  return min(u32(max(slot, 0.0)), 511u);
}

fn weight(p: Pose) -> f32 {
  return p.a.z * mix(1.0, mix(0.34, 1.0, max(p.b.x, 0.0)), g.look.w);
}
fn haze(at: vec3<f32>) -> f32 {
  return 1.0 - exp(-max(length(at - g.eye.xyz) - 26.0, 0.0) * 0.022 * (1.0 - g.look.z));
}

// ---- sky and ground -------------------------------------------------------

struct Ground { @builtin(position) at: vec4<f32>, @location(0) world: vec3<f32> }

@vertex fn vs_ground(@builtin(vertex_index) i: u32) -> Ground {
  let c = corner(i) * 2.0 - 1.0;
  let w = vec3<f32>(c.x * 160.0, 0.0, c.y * 160.0 - g.area.y * 0.5);
  return Ground(g.view * vec4<f32>(w, 1.0), w);
}

// A line of `width` pixels wherever `x` is a whole number.
fn rule(x: f32, width: f32) -> f32 {
  let d = fwidth(x);
  let near = abs(fract(x - 0.5) - 0.5) / max(d, 1e-6);
  // Lines closer than a few pixels fade out instead of flickering.
  return clamp(width * 0.5 + 0.5 - near, 0.0, 1.0) * clamp(1.4 - d * 4.0, 0.0, 1.0);
}

@fragment fn fs_ground(in: Ground) -> @location(0) vec4<f32> {
  let half_width = g.area.x + max(g.area.w, 0.6);
  let z = in.world.z;
  // An hour is a sixth of the depth.
  let hours = rule(z / (g.area.y / 6.0), 1.0);
  let inside = step(abs(in.world.x), half_width) * step(-g.area.y - 0.01, z) * step(z, 0.01);
  let edge = max(abs(in.world.x) - half_width, max(-g.area.y - z, z));
  let far = rule(in.world.x / 5.0, 1.0) * 0.5 + rule((z) / 5.0, 1.0) * 0.5;
  let outside = (1.0 - inside) * far * exp(-max(edge, 0.0) * 0.10) * 0.13;
  // The part of the six hours that has not been flown yet stays dark.
  let flown = step(z, g.up.w + 0.02);
  var c = NIGHT * 0.9 + RULE * (hours * inside * mix(0.05, 0.20, flown) + outside);
  c += HAZE * 0.5 * inside * flown;
  // The instant shown is a line across the lanes.
  let now = clamp(1.6 - abs(z - g.up.w) / max(fwidth(z), 1e-6), 0.0, 1.0) * step(abs(in.world.x), half_width);
  c += ROUTE * now * 0.55;
  // Away from the deck the ground turns into the sky's colour, in the flat views as well, so its end does not show.
  let away = 1.0 - exp(-max(edge, 0.0) * 0.05);
  return vec4<f32>(mix(c, mix(NIGHT, HAZE, 0.55), max(haze(in.world), away)), 1.0);
}

struct Screen { @builtin(position) at: vec4<f32>, @location(0) uv: vec2<f32> }

@vertex fn vs_screen(@builtin(vertex_index) i: u32) -> Screen {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return Screen(vec4<f32>(p * 2.0 - 1.0, 1.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}

@fragment fn fs_sky(in: Screen) -> @location(0) vec4<f32> {
  // It darkens from the horizon up, where it has the colour the haze gives the ground.
  let ahead = normalize(cross(vec3<f32>(0.0, 1.0, 0.0), g.right.xyz));
  let level = g.view * vec4<f32>(ahead, 0.0);
  let horizon = level.y / select(level.w, 1e-6, abs(level.w) < 1e-6);
  let up = 1.0 - 2.0 * in.uv.y - horizon;
  return vec4<f32>(mix(mix(NIGHT, HAZE, 0.55), NIGHT * 0.72, smoothstep(0.0, 1.4, up)), 1.0);
}

// ---- trails ---------------------------------------------------------------

struct Trail {
  @builtin(position) at: vec4<f32>,
  @location(0) world: vec3<f32>,
  @location(1) across: vec2<f32>,       // height share, side of the line
  @location(2) @interpolate(flat) slot: u32,
}

@vertex fn vs_curtain(@builtin(vertex_index) i: u32, @location(0) z: vec2<f32>, @location(1) v: vec2<f32>, @location(2) slot: f32) -> Trail {
  let c = corner(i);
  let s = pose_at(slot);
  let p = poses[s];
  let top = mix(v.x, v.y, c.x) / max(g.look.x, 1e-6) * g.area.z;
  let w = vec3<f32>(p.a.x, top * c.y, mix(z.x, z.y, c.x));
  return Trail(g.view * vec4<f32>(w, 1.0), w, vec2<f32>(c.y, top), s);
}

@fragment fn fs_curtain(in: Trail) -> @location(0) vec4<f32> {
  let p = poses[min(in.slot, 511u)];
  let tick_h = max(g.look.y / max(g.look.x, 1e-6) * g.area.z, 1e-6);
  let tick = rule(in.world.y / tick_h, 1.0);
  let past = smoothstep(-g.area.y, -g.area.y * 0.72, in.world.z);
  if (in.world.z > g.up.w) { discard; }
  let h = in.across.x;
  let flat_view = g.look.z;
  let w = weight(p) * past;
  let glow = 0.05 + 0.30 * h * h * h + tick * 0.10 + p.b.x * (0.05 + 0.12 * h);
  let c = trace(p.a.w) * glow * mix(1.0, 0.35, flat_view);
  // Opaque enough to stand in front of the trails behind it, which is what gives the fleet depth.
  let cover = mix(0.66, 0.0, flat_view) * w;
  return vec4<f32>(mix(NIGHT * cover + c * w, HAZE * 0.4 * w, haze(in.world)), cover);
}

// A strip `width` pixels wide between two world points, whatever their distance.
fn strip(a: vec3<f32>, b: vec3<f32>, c: vec2<f32>, width: f32) -> vec4<f32> {
  var pa = g.view * vec4<f32>(a, 1.0);
  var pb = g.view * vec4<f32>(b, 1.0);
  let near_w = 0.01;
  if (pa.w <= near_w && pb.w <= near_w) {
    return vec4<f32>(0.0, 0.0, 2.0, 1.0);
  }
  if (pa.w < near_w) {
    let t = (near_w - pa.w) / max(pb.w - pa.w, 1e-6);
    pa = mix(pa, pb, t);
  } else if (pb.w < near_w) {
    let t = (near_w - pb.w) / max(pa.w - pb.w, 1e-6);
    pb = mix(pb, pa, t);
  }
  let sz = max(g.size.xy, vec2<f32>(1.0, 1.0));
  let sa = pa.xy / pa.w * sz;
  let sb = pb.xy / pb.w * sz;
  var along = sb - sa;
  along = along / max(length(along), 1e-4);
  let side = vec2<f32>(-along.y, along.x) * (c.y * 2.0 - 1.0) * width;
  // Reaching past the ends closes the bends.
  let cap = along * (c.x * 2.0 - 1.0) * width * 0.35;
  let p = mix(pa, pb, c.x);
  return vec4<f32>(p.xy + (side + cap) / sz * p.w, p.z, p.w);
}

@vertex fn vs_line(@builtin(vertex_index) i: u32, @location(0) z: vec2<f32>, @location(1) v: vec2<f32>, @location(2) slot: f32) -> Trail {
  let c = corner(i);
  let s = pose_at(slot);
  let p = poses[s];
  let y = v / max(g.look.x, 1e-6) * g.area.z;
  let a = vec3<f32>(p.a.x, y.x, z.x);
  let b = vec3<f32>(p.a.x, y.y, z.y);
  let width = 3.0 + 1.6 * p.b.x;
  return Trail(strip(a, b, c, width), mix(a, b, c.x), vec2<f32>(width, c.y * 2.0 - 1.0), s);
}

@fragment fn fs_line(in: Trail) -> @location(0) vec4<f32> {
  let p = poses[min(in.slot, 511u)];
  if (in.world.z > g.up.w) { discard; }
  let past = smoothstep(-g.area.y, -g.area.y * 0.72, in.world.z);
  let edge = clamp((1.0 - abs(in.across.y)) * in.across.x, 0.0, 1.0);
  // Pulses run back along the trail, faster for a faster machine.
  let phase = fract((in.world.z - g.up.w) * 0.22 + g.eye.w * p.b.z);
  let pulse = exp(-phase * 9.0) * step(0.001, p.b.z) * (1.0 - g.look.z);
  let near = exp((in.world.z - g.up.w) * 0.28);
  let bright = 0.62 + 0.9 * near + 1.9 * pulse + 0.7 * p.b.x;
  let a = edge * weight(p) * past * (1.0 - haze(in.world));
  return vec4<f32>(trace(p.a.w) * bright * a, a);
}

// ---- reference lines ------------------------------------------------------

struct Wire { @builtin(position) at: vec4<f32>, @location(0) alpha: f32 }

@vertex fn vs_wire(@builtin(vertex_index) i: u32, @location(0) a: vec4<f32>, @location(1) b: vec4<f32>) -> Wire {
  return Wire(strip(a.xyz, b.xyz, corner(i), a.w), b.w);
}
@fragment fn fs_wire(in: Wire) -> @location(0) vec4<f32> {
  return vec4<f32>(RULE * in.alpha, in.alpha) * 0.55;
}

// ---- marks at the instant shown: bar, ring, engine ------------------------

struct Mark {
  @builtin(position) at: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) @interpolate(flat) slot: u32,
  @location(2) @interpolate(flat) kind: u32,
}

@vertex fn vs_mark(@builtin(vertex_index) i: u32, @location(0) who: vec2<f32>) -> Mark {
  let c = corner(i % 6u);
  let kind = i / 6u;
  let slot = pose_at(who.x);
  let p = poses[slot];
  let foot = vec3<f32>(p.a.x, 0.0, g.up.w);
  let s = clamp(g.area.w, 0.2, 1.5);
  var w = foot;
  if (kind == 0u) {
    // The bar turns to the viewer about its own axis.
    let r = normalize(vec3<f32>(g.right.x, 0.0, g.right.z) + vec3<f32>(1e-4, 0.0, 0.0));
    w = foot + r * (c.x - 0.5) * s * 0.30 + vec3<f32>(0.0, p.a.y * c.y, 0.0);
  } else if (kind == 1u) {
    w = foot + vec3<f32>(c.x - 0.5, 0.0, c.y - 0.5) * s * 1.9 + vec3<f32>(0.0, 0.012, 0.0);
  } else {
    let r = s * (0.9 + 0.8 * p.b.z);
    w = vec3<f32>(p.a.x, p.a.y, g.up.w - s * 0.30) + (g.right.xyz * (c.x - 0.5) + g.up.xyz * (c.y - 0.5)) * r;
  }
  // Escorts share the instance buffer and have no marks of their own.
  let pos = select(vec4<f32>(0.0, 0.0, 2.0, 1.0), g.view * vec4<f32>(w, 1.0), who.y < 0.5);
  return Mark(pos, c, slot, kind);
}

@fragment fn fs_mark(in: Mark) -> @location(0) vec4<f32> {
  let p = poses[min(in.slot, 511u)];
  let w = weight(p);
  let d = length(in.uv * 2.0 - 1.0);
  let aa = max(fwidth(d), 1e-4);
  if (in.kind == 0u) {
    // Seen along the lanes the bars would stand in one another.
    let facing = g.right.x * g.right.x;
    let side = 1.0 - smoothstep(0.86, 1.0, abs(in.uv.x * 2.0 - 1.0));
    let a = w * facing * side * mix(0.20 + 0.30 * in.uv.y, 0.55 + 0.35 * in.uv.y, g.look.z);
    return vec4<f32>(trace(p.a.w) * a, a * 0.85);
  }
  if (in.kind == 1u) {
    // Only what needs a look moves: failed machines ring.
    let failed = 1.0 - step(0.5, p.a.w);
    let wave = fract(g.eye.w * 0.55);
    let ring = clamp(1.5 - abs(d - 0.62) / aa, 0.0, 1.0) * p.b.x
      + clamp(1.5 - abs(d - wave) / aa, 0.0, 1.0) * (1.0 - wave) * failed;
    let pool = exp(-d * d * 5.0) * 0.22 * (1.0 - g.look.z);
    let c = mix(lamp(p.a.w), ROUTE, step(0.01, p.b.x) * (1.0 - failed)) * ring * 1.3 + lamp(p.a.w) * pool;
    return vec4<f32>(c * w, 0.0);
  }
  let hot = exp(-d * d * 26.0) * 2.2 + exp(-d * d * 7.0) * 0.32;
  return vec4<f32>(mix(CYAN, vec3<f32>(1.0), 0.35) * hot * w * min(p.b.z, 1.6) * (1.0 - g.look.z), 0.0);
}

// ---- aircraft -------------------------------------------------------------

struct Craft {
  @builtin(position) at: vec4<f32>,
  @location(0) world: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) hot: f32,
  @location(3) @interpolate(flat) slot: u32,
}

@vertex fn vs_craft(@location(0) at: vec4<f32>, @location(1) normal: vec4<f32>, @location(2) who: vec2<f32>) -> Craft {
  let slot = pose_at(who.x);
  let p = poses[slot];
  let s = clamp(g.area.w * 0.46, 0.13, 0.66);
  let t = g.eye.w;
  let row = ceil(who.y * 0.5);
  let side = select(-1.0, 1.0, (u32(who.y) & 1u) == 1u);
  let escort = step(0.5, who.y);
  let size = s * mix(1.0 + 0.18 * p.b.x, 0.34, escort);
  let airborne = step(0.001, p.b.z);
  let roll = sin(t * 0.9 + who.x * 1.7 + who.y * 2.3) * 0.10 * airborne;
  let cr = cos(roll);
  let sr = sin(roll);
  let cc = cos(p.b.y);
  let sc = sin(p.b.y);
  let v = at.xyz * size;
  let rolled = vec3<f32>(v.x * cr - v.y * sr, v.x * sr + v.y * cr, v.z);
  let turned = vec3<f32>(rolled.x, rolled.y * cc + rolled.z * sc, rolled.z * cc - rolled.y * sc);
  let place = vec3<f32>(side * (0.62 + 0.52 * row), 0.10 * row, -0.72 * row - 0.2) * s * escort;
  let sway = vec3<f32>(sin(t * 0.7 + who.y), cos(t * 0.9 + who.y * 1.3), 0.0) * 0.03 * s * escort * airborne;
  // On its belly, a parked machine still stands clear of the ground.
  let w = vec3<f32>(p.a.x, max(p.a.y, 0.16 * s), g.up.w) + turned + place + sway;
  let n0 = vec3<f32>(normal.x * cr - normal.y * sr, normal.x * sr + normal.y * cr, normal.z);
  let n = vec3<f32>(n0.x, n0.y * cc + n0.z * sc, n0.z * cc - n0.y * sc);
  // A machine the search hides has no aircraft at all.
  let pos = select(vec4<f32>(0.0, 0.0, 2.0, 1.0), g.view * vec4<f32>(w, 1.0), p.a.z >= 0.02);
  return Craft(pos, w, n, at.w * airborne, slot);
}

@fragment fn fs_craft(in: Craft) -> @location(0) vec4<f32> {
  let p = poses[min(in.slot, 511u)];
  let d_eye = g.eye.xyz - in.world;
  let eye = d_eye / max(length(d_eye), 1e-6);
  var n = in.normal / max(length(in.normal), 1e-6);
  n = select(-n, n, dot(n, eye) >= 0.0);
  let key = max(dot(n, normalize(vec3<f32>(-0.45, 0.85, 0.42))), 0.0);
  let rim = pow(1.0 - max(dot(n, eye), 0.0), 3.0);
  let tint = lamp(p.a.w);
  let skin = mix(vec3<f32>(0.62, 0.68, 0.84), tint, 0.38);
  var c = skin * (0.10 + 0.62 * key) + tint * rim * 0.9;
  c += mix(CYAN, vec3<f32>(1.0), 0.5) * in.hot * in.hot * 2.4;
  c += ROUTE * p.b.x * 0.35;
  let w = weight(p);
  return vec4<f32>(mix(NIGHT * 1.6, c, w), 1.0);
}

// ---- bloom and the way to the display -------------------------------------

@group(0) @binding(0) var image: texture_2d<f32>;
@group(0) @binding(1) var smooth_sampler: sampler;
@group(0) @binding(2) var bloom: texture_2d<f32>;

fn tap(uv: vec2<f32>) -> vec3<f32> {
  return textureSampleLevel(image, smooth_sampler, uv, 0.0).rgb;
}

// Five bilinear taps: a wide soft kernel once repeated down the chain.
fn shrink_sample(uv: vec2<f32>) -> vec3<f32> {
  let t = 1.0 / vec2<f32>(textureDimensions(image));
  return tap(uv) * 0.5 + (tap(uv + t) + tap(uv - t) + tap(uv + vec2<f32>(t.x, -t.y)) + tap(uv + vec2<f32>(-t.x, t.y))) * 0.125;
}
@fragment fn fs_shrink(in: Screen) -> @location(0) vec4<f32> {
  return vec4<f32>(shrink_sample(in.uv), 1.0);
}
// The first step also keeps only what is brighter than paper white would be, so text-like lines stay crisp.
@fragment fn fs_bright(in: Screen) -> @location(0) vec4<f32> {
  let c = shrink_sample(in.uv);
  let l = max(c.r, max(c.g, c.b));
  return vec4<f32>(c * smoothstep(0.35, 1.25, l), 1.0);
}
@fragment fn fs_grow(in: Screen) -> @location(0) vec4<f32> {
  let t = 1.0 / vec2<f32>(textureDimensions(image));
  var c = tap(in.uv) * 0.25;
  c += (tap(in.uv + vec2<f32>(t.x, 0.0)) + tap(in.uv - vec2<f32>(t.x, 0.0)) + tap(in.uv + vec2<f32>(0.0, t.y)) + tap(in.uv - vec2<f32>(0.0, t.y))) * 0.125;
  c += (tap(in.uv + t) + tap(in.uv - t) + tap(in.uv + vec2<f32>(t.x, -t.y)) + tap(in.uv + vec2<f32>(-t.x, t.y))) * 0.0625;
  return vec4<f32>(c, 1.0);
}

@fragment fn fs_present(in: Screen) -> @location(0) vec4<f32> {
  let base = tap(in.uv);
  let halo = textureSampleLevel(bloom, smooth_sampler, in.uv, 0.0).rgb;
  var c = base + halo * 0.55;
  // Straight up to 0.7, then a shoulder: the page's colours arrive unchanged.
  let over = max(c - vec3<f32>(0.7), vec3<f32>(0.0));
  c = min(c, vec3<f32>(0.7)) + 0.3 * over / (over + vec3<f32>(0.3));
  let low = c * 12.92;
  let high = 1.055 * pow(max(c, vec3<f32>(1e-6)), vec3<f32>(1.0 / 2.4)) - 0.055;
  let shown = select(high, low, c < vec3<f32>(0.0031308));
  // Dark gradients band on 8 bits without a little noise.
  let noise = fract(52.9829189 * fract(dot(in.at.xy, vec2<f32>(0.06711056, 0.00583715)))) - 0.5;
  return vec4<f32>(shown + noise / 255.0, 1.0);
}
