//! The airspace: where each machine flies, how the camera sees it, and the data the GPU draws.
//!
//! World axes: x is the lane of a machine, y is altitude (its token rate), z is time, with now at 0
//! and the past behind it. From the front that is a bar chart, from the side a line chart.

use bytemuck::{Pod, Zeroable};

use crate::core::{Cam, Core, Lamp, MAX, NONE, PICK_H, PICK_W, Slot, View};
use crate::data::{Machine, SPANS};

/// Depth of six hours and height of the top of the scale, in world units.
pub const DEPTH: f32 = 15.0;
pub const HEIGHT: f32 = 5.0;
/// Pieces a trail is drawn with between two readings.
const CURVE: usize = 2;
/// Escorts drawn per machine; the label carries the exact count.
const ESCORTS: usize = 8;

pub type V3 = [f32; 3];

pub fn dot(a: V3, b: V3) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
fn cross(a: V3, b: V3) -> V3 {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}
fn sub(a: V3, b: V3) -> V3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

/// A piece of a trail: the instants and rates of its two ends, and whose it is.
#[derive(Clone, Copy, Pod, Zeroable, PartialEq, Debug)]
#[repr(C)]
pub struct Segment {
    pub z: [f32; 2],
    /// Tokens per second; the shader divides by the scale, so a new scale needs no new segments.
    pub v: [f32; 2],
    pub slot: f32,
}

/// An aircraft: `place` 0 leads, the others escort it.
#[derive(Clone, Copy, Pod, Zeroable, PartialEq, Debug)]
#[repr(C)]
pub struct Flyer {
    pub slot: f32,
    pub place: f32,
}

/// A reference line of the scale. `a[3]` is its width in pixels, `b[3]` its opacity.
#[derive(Clone, Copy, Pod, Zeroable)]
#[repr(C)]
pub struct Wire {
    pub a: [f32; 4],
    pub b: [f32; 4],
}

/// The shader's `Globals`, field for field.
#[derive(Clone, Copy, Pod, Zeroable)]
#[repr(C)]
pub struct Globals {
    pub view: [[f32; 4]; 4],
    /// Eye position, then seconds of motion.
    pub eye: [f32; 4],
    /// Camera right, then world units per pixel at distance 1.
    pub right: [f32; 4],
    /// Camera up, then the z of the instant shown.
    pub up: [f32; 4],
    /// Half the fleet's width, depth, altitude of the top of the scale, lane spacing.
    pub area: [f32; 4],
    /// Top of the scale in tokens per second, a tick of it, how flat the view is, how far one machine stands out.
    pub look: [f32; 4],
    /// Width, height in pixels, then unused.
    pub size: [f32; 4],
}

/// Per machine, eased towards what the data says.
#[derive(Clone, Copy, Pod, Zeroable, Default, Debug)]
#[repr(C)]
pub struct Pose {
    pub lane: f32,
    pub altitude: f32,
    /// 0 hidden by the search, 1 shown.
    pub shown: f32,
    pub lamp: f32,
    /// How far it stands out: 1 selected, less under the pointer.
    pub accent: f32,
    /// Nose angle: the slope of its rate.
    pub climb: f32,
    /// Speed of the pulses along its trail; 0 for a machine that has no rate.
    pub flow: f32,
    pub spare: f32,
}

/// Where the machines stand; built when the fleet changes.
#[derive(Default, Clone)]
pub struct Layout {
    pub lanes: Vec<f32>,
    pub spacing: f32,
    pub width: f32,
    /// Hubs: name, machines, first and last lane.
    pub hubs: Vec<(String, usize, f32, f32)>,
}

impl Layout {
    pub fn of(fleet: &[Machine]) -> Self {
        let n = fleet.len();
        // The scene keeps its proportions: a big fleet flies closer together, not in a mile-wide row.
        let spacing = (26.0 / n.max(1) as f32).clamp(0.16, 2.1);
        let mut out = Self { spacing, ..Self::default() };
        let mut x = 0.0;
        for (i, m) in fleet.iter().enumerate() {
            if i > 0 {
                x += if m.hub == fleet[i - 1].hub { spacing } else { spacing * 1.7 };
            }
            out.lanes.push(x);
            match out.hubs.last_mut() {
                Some((hub, count, _, end)) if *hub == m.hub => (*count, *end) = (*count + 1, x),
                _ => out.hubs.push((m.hub.clone(), 1, x, x)),
            }
        }
        let half = x / 2.0;
        for lane in &mut out.lanes {
            *lane -= half;
        }
        for hub in &mut out.hubs {
            (hub.2, hub.3) = (hub.2 - half, hub.3 - half);
        }
        out.width = x;
        out
    }
}

/// A round top for the scale above `peak`, and the tick that divides it.
pub fn scale(peak: f64) -> (f32, f32) {
    if !(peak.is_finite() && peak > 0.0) {
        return (100.0, 50.0);
    }
    let peak = peak.clamp(1e-6, 1e30);
    let unit = 10f64.powf(peak.log10().floor());
    let (top, ticks) = [(1.0, 2.0), (1.5, 3.0), (2.0, 2.0), (3.0, 3.0), (4.0, 2.0), (5.0, 2.0), (6.0, 3.0), (8.0, 2.0), (10.0, 2.0)]
        .into_iter()
        .find(|(m, _)| m * unit >= peak * 0.999)
        .unwrap_or((10.0, 2.0));
    ((top * unit) as f32, (top * unit / ticks) as f32)
}

/// A machine's rate over the last six hours as a curve through the readings that never leaves
/// their range (monotone cubic), with gaps where there is no reading.
#[derive(Clone, Default)]
pub struct Trail {
    values: Vec<Option<f32>>,
    slopes: Vec<f32>,
}

impl Trail {
    pub fn of(m: &Machine) -> Self {
        let Some(run) = &m.run else { return Self::default() };
        let clean = |v: Option<f64>| v.map(|v| v.max(0.0) as f32).filter(|v| v.is_finite());
        let mut values: Vec<Option<f32>> = run.trend.iter().map(|v| clean(*v)).collect();
        if values.len() != SPANS {
            let Some(rate) = clean(run.rate()) else { return Self::default() };
            values = vec![None; SPANS];
            values[SPANS - 1] = Some(rate);
            return Self { values, slopes: vec![0.0; SPANS] };
        }
        // The aircraft stands at the rate the list shows.
        values[SPANS - 1] = clean(run.rate()).or(values[SPANS - 1]);
        let mut slopes = vec![0.0; SPANS];
        for i in 1..SPANS - 1 {
            if let (Some(a), Some(b), Some(c)) = (values[i - 1], values[i], values[i + 1]) {
                let (left, right) = (f64::from(b) - f64::from(a), f64::from(c) - f64::from(b));
                if (left > 0.0 && right > 0.0) || (left < 0.0 && right < 0.0) {
                    let s = 2.0 / (1.0 / left + 1.0 / right);
                    if s.is_finite() {
                        slopes[i] = s as f32;
                    }
                }
            }
        }
        Self { values, slopes }
    }
    fn eval_span(&self, span: usize, f: f32) -> Option<(f32, f32)> {
        let (a, b) = (*self.values.get(span)?, *self.values.get(span + 1)?);
        let (a, b) = match (a, b) {
            (Some(a), Some(b)) => (a, b),
            (Some(a), None) if f == 0.0 => return Some((a, 0.0)),
            (None, Some(b)) if f == 1.0 => return Some((b, 0.0)),
            _ => return None,
        };
        let (m, n) = (self.slopes[span], self.slopes[span + 1]);
        let (f2, f3) = (f * f, f * f * f);
        let value = (2.0 * f3 - 3.0 * f2 + 1.0) * a + (f3 - 2.0 * f2 + f) * m + (3.0 * f2 - 2.0 * f3) * b + (f3 - f2) * n;
        Some((value.max(0.0), b - a))
    }
    /// The rate at `t` (0 is six hours ago, 1 is now) and its change per span.
    pub fn at(&self, t: f32) -> Option<(f32, f32)> {
        if !t.is_finite() {
            return None;
        }
        let x = t.clamp(0.0, 1.0) * (SPANS - 1) as f32;
        let i = (x as usize).min(SPANS - 2);
        self.eval_span(i, x - i as f32)
    }
    pub fn peak(&self) -> f32 {
        self.values.iter().flatten().fold(0.0, |a, b| a.max(*b))
    }
    fn draw(&self, slot: Slot, out: &mut Vec<Segment>) {
        let pieces = (SPANS - 1) * CURVE;
        for i in 0..pieces {
            let (t0, t1) = (i as f32 / pieces as f32, (i + 1) as f32 / pieces as f32);
            // Within one gap-free span only, or a line would bridge missing readings.
            let span = i / CURVE;
            let f0 = (i % CURVE) as f32 / CURVE as f32;
            let f1 = (i % CURVE + 1) as f32 / CURVE as f32;
            if let (Some(Some(_)), Some(Some(_))) = (self.values.get(span), self.values.get(span + 1))
                && let (Some((a, _)), Some((b, _))) = (self.eval_span(span, f0), self.eval_span(span, f1))
            {
                out.push(Segment { z: [(t0 - 1.0) * DEPTH, (t1 - 1.0) * DEPTH], v: [a, b], slot: f32::from(slot) });
            }
        }
    }
}

/// What the camera resolves to for one frame.
#[derive(Clone, Copy)]
pub struct Lens {
    pub view: [[f32; 4]; 4],
    pub eye: V3,
    pub right: V3,
    pub up: V3,
    /// World units per pixel at distance 1.
    pub pixel: f32,
    size: [f32; 2],
}

/// The part of the window no panel covers, in points: left, top, right, bottom.
pub type Free = [f32; 4];

fn basis(cam: &Cam) -> (V3, V3, V3) {
    let (sy, cy) = cam.yaw.sin_cos();
    let (sp, cp) = cam.pitch.sin_cos();
    let back = [sy * cp, sp, cy * cp];
    let right = [cy, 0.0, -sy];
    (right, cross(back, right), back)
}

impl Lens {
    pub fn new(cam: &Cam, size: [f32; 2], free: Free) -> Self {
        let (right, up, back) = basis(cam);
        let dist = cam.dist.max(0.1);
        let eye = [0, 1, 2].map(|i| cam.target[i] + back[i] * dist);
        let [w, h] = [size[0].max(1.0), size[1].max(1.0)];
        let tan = (cam.fov / 2.0).tan().max(1e-4);
        let aspect = w / h;
        // The target stands in the middle of the free area, not of the window.
        let shift = [(free[0] + free[2]) / w - 1.0, 1.0 - (free[1] + free[3]) / h];
        let reach = dist + 90.0;
        let near = (dist - 90.0).max(0.08);
        let (sx, sy) = (1.0 / (tan * aspect), 1.0 / tan);
        let depth = reach / (near - reach);
        let mut view = [[0.0; 4]; 4];
        for i in 0..3 {
            view[i] = [sx * right[i] - shift[0] * back[i], sy * up[i] - shift[1] * back[i], depth * back[i], -back[i]];
        }
        let (r, u, b) = (dot(right, eye), dot(up, eye), dot(back, eye));
        view[3] = [-sx * r + shift[0] * b, -sy * u + shift[1] * b, -depth * b + near * depth, b];
        Self { view, eye, right, up, pixel: 2.0 * tan / h, size: [w, h] }
    }
    /// Window position of a world point, in points; `None` behind the camera.
    pub fn project(&self, p: V3) -> Option<[f32; 2]> {
        let row = |k: usize| self.view[0][k] * p[0] + self.view[1][k] * p[1] + self.view[2][k] * p[2] + self.view[3][k];
        let w = row(3);
        if !(w > 0.05 && row(2) >= 0.0) {
            return None;
        }
        let xy = [(row(0) / w + 1.0) / 2.0 * self.size[0], (1.0 - row(1) / w) / 2.0 * self.size[1]];
        (xy[0].is_finite() && xy[1].is_finite()).then_some(xy)
    }
}

/// The camera of each view that holds the whole fleet in the free area.
pub fn presets(layout: &Layout, size: [f32; 2], free: Free) -> ([Cam; 4], f32) {
    let half = layout.width / 2.0 + layout.spacing.max(0.6);
    let [sw, sh] = [size[0].max(1.0), size[1].max(1.0)];
    let wide = [(free[2] - free[0]).max(80.0) / sw, (free[3] - free[1]).max(80.0) / sh];
    let make = |view: View| {
        // The flat views stand far back with a narrow lens, which leaves next to no perspective.
        let (yaw, pitch, fov, margin) = match view {
            View::Airspace => (-0.66, 0.40, 0.56, 0.90),
            View::Front => (0.0, 0.035, 0.05, 0.86),
            View::Side => (-std::f32::consts::FRAC_PI_2, 0.03, 0.05, 0.86),
            View::Top => (0.0, 1.54, 0.05, 0.86),
        };
        let mut cam = Cam { yaw, pitch, dist: 1.0, fov, target: [0.0, HEIGHT * 0.42, -DEPTH * 0.5] };
        let (right, up, back) = basis(&cam);
        let tan = (fov / 2.0).tan();
        let reach = [tan * sw / sh * wide[0] * margin, tan * wide[1] * margin];
        for corner in 0..8 {
            let pick = |bit: usize, a: f32, b: f32| if corner >> bit & 1 == 0 { a } else { b };
            let p = sub([pick(0, -half, half), pick(1, 0.0, HEIGHT), pick(2, -DEPTH, 0.6)], cam.target);
            let near = dot(p, back);
            cam.dist = cam.dist.max(dot(p, right).abs() / reach[0] + near).max(dot(p, up).abs() / reach[1] + near);
        }
        cam
    };
    let all = View::ALL.map(make);
    (all, (all[0].dist * 0.72).max(9.0))
}

#[derive(PartialEq)]
struct RestKey {
    version: u32,
    time_bits: u32,
    selected: Slot,
    hover: Slot,
    visible: crate::core::Bits,
    goal: Cam,
    free: Free,
    playing: bool,
}

/// The scene between two frames: poses that ease, and the geometry of the last data.
pub struct Scene {
    pub layout: Layout,
    trails: Vec<Trail>,
    lamps: Vec<Lamp>,
    flight: Vec<f64>,
    pub poses: Box<[Pose; MAX]>,
    pub cam: Cam,
    pub free: Free,
    size: [f32; 2],
    top: (f32, f32),
    shown_top: f32,
    focus: f32,
    pub seconds: f32,
    /// Counts new geometry, so that the renderer uploads it once.
    pub version: u32,
    pub segments: Vec<Segment>,
    pub flyers: Vec<Flyer>,
    fitted: Option<([f32; 2], Free, u32)>,
    /// Reusable distance buffer for [`Scene::index`] (eliminates 23 KiB per-frame allocation).
    pick_best: Box<[f32; PICK_W * PICK_H]>,
    /// Cached per-machine `(altitude, climb, flow)` keyed by `(version, time_bits, shown_top_bits)`.
    target_cache_key: (u32, u32, u32),
    target_cache: Vec<(f32, f32, f32)>,
    /// Snapshot of inputs when `step` last returned `false` (resting fast-path: O(1) return).
    resting_key: Option<RestKey>,
}

impl Default for Scene {
    fn default() -> Self {
        Self {
            layout: Layout::default(),
            trails: Vec::new(),
            lamps: Vec::new(),
            flight: Vec::new(),
            poses: Box::new([Pose::default(); MAX]),
            cam: Cam::ZERO,
            free: [0.0; 4],
            size: [1.0; 2],
            top: scale(0.0),
            shown_top: scale(0.0).0,
            focus: 0.0,
            seconds: 0.0,
            version: 0,
            segments: Vec::new(),
            flyers: Vec::new(),
            fitted: None,
            pick_best: Box::new([f32::INFINITY; PICK_W * PICK_H]),
            target_cache_key: (u32::MAX, 0, 0),
            target_cache: Vec::new(),
            resting_key: None,
        }
    }
}

fn ease(from: &mut f32, to: f32, k: f32) -> bool {
    if !to.is_finite() {
        return false;
    }
    if !from.is_finite() {
        *from = to;
        return true;
    }
    let gap = to - *from;
    // Close enough to stop: a frame that moves nothing is not drawn again.
    if gap.abs() <= 1e-3 * (1.0 + to.abs()) {
        let moved = *from != to;
        *from = to;
        return moved;
    }
    *from += gap * k;
    true
}

impl Scene {
    /// Takes a new fleet: lanes, trails, scale and aircraft.
    pub fn ingest(&mut self, fleet: &[Machine]) {
        let fleet = &fleet[..fleet.len().min(MAX)];
        self.layout = Layout::of(fleet);
        self.trails = fleet.iter().map(Trail::of).collect();
        self.lamps = fleet.iter().map(Machine::lamp).collect();
        self.flight = fleet.iter().map(|m| m.run.as_ref().map_or(0.0, |r| r.in_flight)).collect();
        let peak = self.trails.iter().fold(0.0f32, |a, t| a.max(t.peak()));
        self.top = scale(f64::from(peak));
        self.segments.clear();
        self.flyers.clear();
        for (i, trail) in self.trails.iter().enumerate() {
            trail.draw(i as Slot, &mut self.segments);
            self.flyers.push(Flyer { slot: i as f32, place: 0.0 });
            for place in 1..=(self.flight[i].max(0.0) as usize).min(ESCORTS) {
                self.flyers.push(Flyer { slot: i as f32, place: place as f32 });
            }
            self.poses[i].lane = self.layout.lanes[i];
        }
        for pose in &mut self.poses[fleet.len()..] {
            *pose = Pose::default();
        }
        self.version += 1;
        self.resting_key = None;
    }

    /// Fits the cameras when the window, the panels or the fleet changed.
    pub fn fit(&mut self, core: &mut Core, size: [f32; 2], free: Free) {
        let key = (size, free, self.version);
        if self.fitted != Some(key) {
            self.fitted = Some(key);
            let (all, close) = presets(&self.layout, size, free);
            core.place(&self.layout.lanes, all, close);
            if self.cam == Cam::ZERO {
                self.cam = core.cam;
                self.free = free;
            }
        }
        self.size = size;
    }

    /// Moves everything `dt` seconds on. Says whether anything still moves.
    pub fn step(&mut self, core: &Core, free: Free, dt: f32, motion: bool) -> bool {
        let dt = if dt.is_finite() { dt.max(0.0) } else { 0.0 };
        if motion {
            self.seconds = (self.seconds + dt) % 3600.0;
        }
        let goal = core.cam;
        let rest_key = RestKey { version: self.version, time_bits: core.time.to_bits(), selected: core.selected, hover: core.hover, visible: core.visible, goal, free, playing: core.playing };
        if self.resting_key.as_ref() == Some(&rest_key) {
            return false;
        }
        // Precompute all easing factors once per frame (7 exp() calls instead of ~2,056).
        let (k5, k6, k7, k8, k9, k12, k16) = if motion {
            (
                1.0 - (-dt * 5.0).exp(),
                1.0 - (-dt * 6.0).exp(),
                1.0 - (-dt * 7.0).exp(),
                1.0 - (-dt * 8.0).exp(),
                1.0 - (-dt * 9.0).exp(),
                1.0 - (-dt * 12.0).exp(),
                1.0 - (-dt * 16.0).exp(),
            )
        } else {
            (1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0)
        };
        let mut moves = false;
        moves |= ease(&mut self.cam.yaw, goal.yaw, k7);
        moves |= ease(&mut self.cam.pitch, goal.pitch, k7);
        for i in 0..3 {
            moves |= ease(&mut self.cam.target[i], goal.target[i], k7);
        }
        // Distance and lens move together in proportion, so a change of view reads as one dolly zoom.
        let (mut dist, mut fov) = (self.cam.dist.max(0.1).ln(), self.cam.fov.max(1e-4).ln());
        moves |= ease(&mut dist, goal.dist.max(0.1).ln(), k7);
        moves |= ease(&mut fov, goal.fov.max(1e-4).ln(), k7);
        (self.cam.dist, self.cam.fov) = (dist.exp(), fov.exp());
        for (at, to) in self.free.iter_mut().zip(free) {
            moves |= ease(at, to, k9);
        }
        moves |= ease(&mut self.shown_top, self.top.0, k5);
        let shown_top = self.shown_top.max(1e-6);
        moves |= ease(&mut self.focus, if core.selected == NONE { 0.0 } else { 1.0 }, k8);

        // Cache trail readings (altitude, climb, flow) across camera-only frames (orbit/select).
        let tkey = (self.version, core.time.to_bits(), shown_top.to_bits());
        if self.target_cache_key != tkey {
            self.target_cache_key = tkey;
            self.target_cache.clear();
            let inv_top = 1.0 / shown_top;
            let slope_mul = HEIGHT / (DEPTH / (SPANS - 1) as f32) * inv_top;
            for (i, trail) in self.trails.iter().enumerate() {
                let reading = trail.at(core.time);
                let (rate, slope) = reading.unwrap_or((0.0, 0.0));
                let altitude = rate * inv_top * HEIGHT;
                let climb = (slope * slope_mul).atan().clamp(-0.6, 0.6);
                let flow = if reading.is_some() && self.lamps[i] == Lamp::Running { 0.35 + 1.4 * (rate * inv_top) } else { 0.0 };
                self.target_cache.push((altitude, climb, flow));
            }
        }
        let immediate = core.playing || core.time < 1.0;
        for (i, &(altitude, climb, flow)) in self.target_cache.iter().enumerate() {
            let slot = i as Slot;
            let pose = &mut self.poses[i];
            pose.lamp = f32::from(self.lamps[i] as u8);
            if immediate {
                pose.altitude = altitude;
            } else {
                moves |= ease(&mut pose.altitude, altitude, k6);
            }
            // A machine without a rate stays in view on the ground; only the search hides one.
            moves |= ease(&mut pose.shown, if core.visible.get(slot) { 1.0 } else { 0.0 }, k12);
            let accent = if slot == core.selected { 1.0 } else if slot == core.hover { 0.6 } else { 0.0 };
            moves |= ease(&mut pose.accent, accent, k16);
            moves |= ease(&mut pose.climb, climb, k6);
            pose.flow = flow;
        }
        self.resting_key = (!moves).then_some(rest_key);
        moves
    }

    pub fn lens(&self) -> Lens {
        Lens::new(&self.cam, self.size, self.free)
    }
    /// How much of a flat chart the view is: 0 in the airspace, 1 in the narrow-lens views.
    pub fn flatness(&self) -> f32 {
        ((0.40 - self.cam.fov) / 0.34).clamp(0.0, 1.0)
    }
    pub fn rate_at(&self, slot: Slot, time: f32) -> Option<f32> {
        self.trails.get(slot as usize)?.at(time).map(|(v, _)| v)
    }
    /// Values of the scale to label, in tokens per second, with their altitude.
    pub fn ticks(&self) -> impl Iterator<Item = (f32, f32)> + '_ {
        let (top, tick) = self.top;
        let shown_top = self.shown_top.max(1e-6);
        let count = if tick > 0.0 { ((top / tick).round() as usize).min(10) } else { 0 };
        (1..=count).map(move |i| (tick * i as f32, tick * i as f32 / shown_top * HEIGHT))
    }
    pub fn head(&self, slot: Slot, time: f32) -> V3 {
        let p = &self.poses[slot as usize % MAX];
        [p.lane, p.altitude, (time - 1.0) * DEPTH]
    }

    pub fn globals(&self, lens: &Lens, time: f32, pixels: [f32; 2]) -> Globals {
        let v4 = |v: V3, w: f32| [v[0], v[1], v[2], w];
        Globals {
            view: lens.view,
            eye: v4(lens.eye, self.seconds),
            right: v4(lens.right, 2.0 * (self.cam.fov / 2.0).tan() / pixels[1].max(1.0)),
            up: v4(lens.up, (time - 1.0) * DEPTH),
            area: [self.layout.width / 2.0, DEPTH, HEIGHT, self.layout.spacing],
            look: [self.shown_top, self.top.1, self.flatness(), self.focus],
            size: [pixels[0], pixels[1], 0.0, 0.0],
        }
    }

    /// The scale's lines on the wall behind the fleet and down its far side.
    pub fn wires(&self, lens: &Lens) -> Vec<Wire> {
        let half = self.layout.width / 2.0 + self.layout.spacing.max(0.6);
        // The wall that stands behind the fleet as seen from here.
        let far = if lens.right[2] >= 0.0 { half } else { -half };
        let mut out = Vec::new();
        for (_, y) in self.ticks() {
            out.push(Wire { a: [-half, y, -DEPTH, 1.0], b: [half, y, -DEPTH, 0.34] });
            out.push(Wire { a: [far, y, -DEPTH, 1.0], b: [far, y, 0.0, 0.34] });
        }
        for x in [-half, half] {
            out.push(Wire { a: [x, 0.0, -DEPTH, 1.0], b: [x, 0.0, 0.0, 0.5] });
        }
        out
    }

    /// Fills the hover grid from the projected aircraft and their labels, so that pointing at one
    /// is a lookup. The nearest to a cell's middle wins it.
    pub fn index(&mut self, core: &mut Core, lens: &Lens, labels: &[(Slot, [f32; 4])]) {
        core.pick.fill(NONE);
        if !(self.size[0] > 0.0 && self.size[1] > 0.0) {
            return;
        }
        let cell = [self.size[0] / PICK_W as f32, self.size[1] / PICK_H as f32];
        let trails_len = self.trails.len();
        let poses = &self.poses;
        self.pick_best.fill(f32::INFINITY);
        let best = &mut *self.pick_best;
        let mut claim = |core: &mut Core, slot: Slot, x: f32, y: f32, rx: f32, ry: f32| {
            if !(x.is_finite() && y.is_finite() && rx.is_finite() && ry.is_finite() && rx >= 0.0 && ry >= 0.0) {
                return;
            }
            let span = |at: f32, r: f32, cell: f32, n: usize| {
                let low = ((at - r) / cell).floor().max(0.0) as usize;
                low..(((at + r) / cell).ceil().max(0.0) as usize).min(n)
            };
            for cy in span(y, ry, cell[1], PICK_H) {
                for cx in span(x, rx, cell[0], PICK_W) {
                    let (dx, dy) = ((cx as f32 + 0.5) * cell[0] - x, (cy as f32 + 0.5) * cell[1] - y);
                    let d = dx * dx + dy * dy;
                    let i = cy * PICK_W + cx;
                    if d < best[i] {
                        best[i] = d;
                        core.pick[i] = slot;
                    }
                }
            }
        };
        let visible = core.visible;
        let z_now = (core.time - 1.0) * DEPTH;
        for slot in visible.iter() {
            let idx = slot as usize;
            if idx < trails_len {
                let p = &poses[idx % MAX];
                if let Some([x, y]) = lens.project([p.lane, p.altitude, z_now]) {
                    claim(core, slot, x, y, 26.0, 26.0);
                }
            }
        }
        for &(slot, [x0, y0, x1, y1]) in labels {
            if (slot as usize) < trails_len {
                let (lx, rx) = (x0.min(x1), x0.max(x1));
                let (ty, by) = (y0.min(y1), y0.max(y1));
                claim(core, slot, (lx + rx) / 2.0, (ty + by) / 2.0, (rx - lx) / 2.0, (by - ty) / 2.0);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::data::{Item, Run};

    fn machine(id: &str, trend: Vec<Option<f64>>, rate: Option<f64>) -> Machine {
        Machine { item: Item { id: id.into(), machine: "running".into(), ..Item::default() }, name: id.into(), hub: "grok".into(), run: Some(Run { trend, tok_per_s: rate, in_flight: 3.0, ..Run::default() }), ..Machine::default() }
    }
    fn ramp() -> Vec<Option<f64>> {
        (0..SPANS).map(|i| (i >= 10).then_some((i * 10) as f64)).collect()
    }

    #[test]
    fn a_missing_reading_leaves_a_gap() {
        let trail = Trail::of(&machine("a", ramp(), Some(350.0)));
        let mut out = Vec::new();
        trail.draw(0, &mut out);
        assert_eq!(out.len(), (SPANS - 1 - 10) * CURVE);
        assert!(trail.at(0.1).is_none());
        assert!((trail.at(1.0).expect("now").0 - 350.0).abs() < 0.01);
        assert!(Trail::of(&Machine::default()).at(1.0).is_none(), "no run is no reading, not zero");
        let hole: Vec<Option<f64>> = (0..SPANS).map(|i| (i != 20).then_some(5.0)).collect();
        out.clear();
        Trail::of(&machine("b", hole, Some(5.0))).draw(0, &mut out);
        assert_eq!(out.len(), (SPANS - 1 - 2) * CURVE, "both spans that touch the hole are open");
    }

    /// The curve is drawn data: it may not show a rate above or below the readings beside it.
    #[test]
    fn the_curve_stays_between_its_readings() {
        let values: Vec<Option<f64>> = (0..SPANS).map(|i| Some([0.0, 900.0, 20.0, 20.0, 1500.0][i % 5])).collect();
        let last = values[SPANS - 1];
        let trail = Trail::of(&machine("a", values.clone(), last));
        for i in 0..=3500 {
            let t = i as f32 / 3500.0;
            let span = ((t * (SPANS - 1) as f32) as usize).min(SPANS - 2);
            let (a, b) = (values[span].expect("set"), values[span + 1].expect("set"));
            let v = f64::from(trail.at(t).expect("inside").0);
            assert!(v >= a.min(b) - 0.2 && v <= a.max(b) + 0.2, "{t}: {v} outside {a}..{b}");
        }
    }

    #[test]
    fn the_scale_is_round_and_holds_the_peak() {
        for peak in [0.4, 9.0, 99.0, 100.0, 473.0, 1424.7, 1500.0, 1501.0, 98_000.0] {
            let (top, tick) = scale(peak);
            assert!(f64::from(top) >= peak * 0.998 && f64::from(top) <= peak * 2.6, "{peak} -> {top}");
            assert!((top / tick).fract() < 1e-3);
        }
        assert_eq!(scale(1424.7), (1500.0, 500.0));
        assert_eq!(scale(f64::NAN).0, 100.0);
    }

    /// Whatever the window and the panels, each view shows the whole fleet beside the panels.
    #[test]
    fn every_view_holds_the_fleet_in_the_free_area() {
        for n in [1, 6, 60, MAX] {
            let fleet: Vec<Machine> = (0..n).map(|i| machine(&i.to_string(), ramp(), Some(350.0))).collect();
            let layout = Layout::of(&fleet);
            let half = layout.width / 2.0;
            for (size, free) in [([1600.0, 1000.0], [330.0, 56.0, 1220.0, 1000.0]), ([900.0, 1200.0], [0.0, 56.0, 900.0, 800.0]), ([2560.0, 700.0], [330.0, 56.0, 2560.0, 400.0])] {
                for cam in presets(&layout, size, free).0 {
                    let lens = Lens::new(&cam, size, free);
                    for p in [[-half, 0.0, 0.0], [half, HEIGHT, 0.0], [-half, HEIGHT, -DEPTH], [half, 0.0, -DEPTH]] {
                        let [x, y] = lens.project(p).expect("in front");
                        assert!(x >= free[0] - 1.0 && x <= free[2] + 1.0 && y >= free[1] - 1.0 && y <= free[3] + 1.0, "{n} machines, {size:?}: {p:?} at {x},{y}");
                    }
                }
            }
        }
    }

    /// The front view is a bar chart and the side view a line chart: left to right must be the
    /// lanes and the time, and up must be more.
    #[test]
    fn the_flat_views_read_as_charts() {
        let layout = Layout::of(&(0..6).map(|i| machine(&i.to_string(), ramp(), None)).collect::<Vec<_>>());
        let (size, free) = ([1600.0, 1000.0], [0.0, 0.0, 1600.0, 1000.0]);
        let all = presets(&layout, size, free).0;
        let at = |view: View, p: V3| Lens::new(&all[view as usize], size, free).project(p).expect("in front");
        assert!(at(View::Front, [-1.0, 0.0, 0.0])[0] < at(View::Front, [1.0, 0.0, 0.0])[0]);
        assert!(at(View::Side, [0.0, 0.0, -DEPTH])[0] < at(View::Side, [0.0, 0.0, 0.0])[0]);
        for view in [View::Airspace, View::Front, View::Side] {
            assert!(at(view, [0.0, HEIGHT, 0.0])[1] < at(view, [0.0, 0.0, 0.0])[1]);
        }
        // Equal rates stand level across the lanes, or the bars could not be compared.
        let (a, b) = (at(View::Front, [-5.0, 3.0, 0.0]), at(View::Front, [5.0, 3.0, 0.0]));
        assert!((a[1] - b[1]).abs() < 0.5);
    }

    #[test]
    fn pointing_finds_the_aircraft_under_the_pointer() {
        let fleet: Vec<Machine> = (0..6).map(|i| machine(&i.to_string(), ramp(), Some(f64::from(i) * 60.0))).collect();
        let mut core = Core::default();
        core.ingest(fleet.iter().map(Machine::entry).collect());
        let mut scene = Scene::default();
        scene.ingest(&fleet);
        let (size, free) = ([1600.0, 1000.0], [330.0, 56.0, 1220.0, 1000.0]);
        scene.fit(&mut core, size, free);
        core.apply(crate::core::Op::Scrub(1.0));
        scene.step(&core, free, 1.0, false);
        let lens = scene.lens();
        scene.index(&mut core, &lens, &[]);
        for slot in 0..6 {
            let [x, y] = lens.project(scene.head(slot, 1.0)).expect("in front");
            core.apply(crate::core::Op::Point((x / size[0] * PICK_W as f32) as u16, (y / size[1] * PICK_H as f32) as u16));
            assert_eq!(core.hover, slot);
        }
        core.apply(crate::core::Op::Point(0, 0));
        assert_eq!(core.hover, NONE);
    }

    #[test]
    fn a_resting_scene_stops_moving() {
        let fleet = vec![machine("a", ramp(), Some(350.0))];
        let mut core = Core::default();
        core.ingest(fleet.iter().map(Machine::entry).collect());
        core.apply(crate::core::Op::Scrub(1.0));
        let mut scene = Scene::default();
        scene.ingest(&fleet);
        let (size, free) = ([1600.0, 1000.0], [0.0, 0.0, 1600.0, 1000.0]);
        scene.fit(&mut core, size, free);
        let frames = (0..2000).take_while(|_| scene.step(&core, free, 0.016, true)).count();
        assert!(frames < 400, "still moving after {frames} frames");
    }
}
