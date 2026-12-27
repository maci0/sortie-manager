//! Draws the airspace with wgpu: WebGPU, or WebGL2 where the browser has none.
//!
//! The scene goes into its own multisampled target with more range than the display, then through a
//! bloom chain, and egui's pass presents the result behind the interface.

use std::sync::{Arc, Mutex};

use bytemuck::{Pod, Zeroable, bytes_of, cast_slice};
use eframe::egui_wgpu::{CallbackResources, CallbackTrait, RenderState, ScreenDescriptor};
use wgpu::util::DeviceExt as _;

use crate::core::MAX;
use crate::scene::{Flyer, Globals, Pose, Segment, Wire};

const DEPTH: wgpu::TextureFormat = wgpu::TextureFormat::Depth24Plus;
/// Pixels drawn at most; past it (4K and up) the scene is drawn smaller and scaled, the interface is not.
const PIXELS: f32 = 4.4e6;
const LEVELS: usize = 3;
const WIRES: usize = 32;

/// Scene payload uploaded only when the 3D airspace actually changed.
pub struct SceneDraw {
    pub globals: Globals,
    /// Only the active fleet poses (`<= MAX`), avoiding 16 KiB copies for small fleets.
    pub poses: Vec<Pose>,
    pub wires: Vec<Wire>,
    /// New geometry, with its number, once per fleet update.
    pub geometry: Option<(u32, Vec<Segment>, Vec<Flyer>)>,
    /// Lanes are drawn far to near; from the other side their order turns round.
    pub reversed: bool,
}

/// One frame, handed from the interface to the renderer.
/// When `draw` is `None` and the viewport size is unchanged, `Paint::prepare` skips all uploads
/// and offscreen 3D/bloom passes and `Paint::paint` blits the cached scene texture in 1 draw call.
pub struct Frame {
    pub draw: Option<SceneDraw>,
}

#[derive(Clone, Copy, Pod, Zeroable)]
#[repr(C)]
struct Vertex {
    at: [f32; 4],
    normal: [f32; 4],
}

/// The delta of the sortie mark as a folded dart. `at[3]` is how hot the surface is, from the engine.
fn dart() -> Vec<Vertex> {
    let (nose, left, right, notch) = ([0.0, 0.0, 1.05], [-0.82, 0.04, -0.72], [0.82, 0.04, -0.72], [0.0, 0.03, -0.42]);
    let (ridge, keel, fold_l, fold_r) = ([0.0, 0.20, -0.40], [0.0, -0.26, -0.50], [-0.13, 0.03, -0.46], [0.13, 0.03, -0.46]);
    type Face = ([f32; 3], [f32; 3], [f32; 3], [f32; 3]);
    let faces: [Face; 8] = [
        (nose, ridge, left, [0.0, 0.1, 0.0]),
        (nose, right, ridge, [0.0, 0.0, 0.1]),
        (left, ridge, notch, [0.0, 0.5, 1.0]),
        (right, notch, ridge, [0.0, 1.0, 0.5]),
        (nose, left, fold_l, [0.0, 0.0, 0.6]),
        (nose, fold_r, right, [0.0, 0.6, 0.0]),
        (nose, fold_l, keel, [0.0, 0.6, 0.8]),
        (nose, keel, fold_r, [0.0, 0.8, 0.6]),
    ];
    let mut out = Vec::new();
    for (a, b, c, hot) in faces {
        let (u, v) = ([b[0] - a[0], b[1] - a[1], b[2] - a[2]], [c[0] - a[0], c[1] - a[1], c[2] - a[2]]);
        let n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
        for (p, heat) in [a, b, c].into_iter().zip(hot) {
            out.push(Vertex { at: [p[0], p[1], p[2], heat], normal: [n[0], n[1], n[2], 0.0] });
        }
    }
    out
}

/// Textures of one window size.
struct Targets {
    size: [u32; 2],
    textures: Vec<wgpu::Texture>,
    color: wgpu::TextureView,
    resolved: Option<wgpu::TextureView>,
    depth: wgpu::TextureView,
    levels: Vec<wgpu::TextureView>,
    shrink: Vec<wgpu::BindGroup>,
    grow: Vec<wgpu::BindGroup>,
    present: wgpu::BindGroup,
}

impl Drop for Targets {
    fn drop(&mut self) {
        for t in &self.textures {
            t.destroy();
        }
    }
}

struct Pipelines {
    sky: wgpu::RenderPipeline,
    ground: wgpu::RenderPipeline,
    wire: wgpu::RenderPipeline,
    curtain: wgpu::RenderPipeline,
    line: wgpu::RenderPipeline,
    craft: wgpu::RenderPipeline,
    mark: wgpu::RenderPipeline,
    bright: wgpu::RenderPipeline,
    shrink: wgpu::RenderPipeline,
    grow: wgpu::RenderPipeline,
    present: wgpu::RenderPipeline,
}

pub struct Renderer {
    format: wgpu::TextureFormat,
    samples: u32,
    bloom_levels: usize,
    scale_3d: f32,
    pipes: Pipelines,
    globals: wgpu::Buffer,
    poses: wgpu::Buffer,
    world: wgpu::BindGroup,
    image_layout: wgpu::BindGroupLayout,
    sampler: wgpu::Sampler,
    dart: wgpu::Buffer,
    darts: u32,
    wires: wgpu::Buffer,
    wire_n: u32,
    /// Trails in lane order and against it.
    segments: [Option<wgpu::Buffer>; 2],
    segment_n: u32,
    flyers: Option<wgpu::Buffer>,
    flyer_n: u32,
    version: u32,
    targets: Option<Targets>,
    /// Viewport size for which `targets` holds a valid rendered scene.
    rendered_size: Option<[u32; 2]>,
    /// High-water pose count uploaded so shrunk fleets zero old slots once.
    uploaded_poses: usize,
}

/// What the browser gave us, for the interface to name.
pub fn backend(state: &RenderState) -> &'static str {
    match state.adapter.get_info().backend {
        wgpu::Backend::BrowserWebGpu => "WebGPU",
        wgpu::Backend::Gl => "WebGL2",
        _ => "GPU",
    }
}

impl Renderer {
    pub fn install(state: &RenderState) {
        let renderer = Self::new(state);
        state.renderer.write().callback_resources.insert(renderer);
    }

    fn new(state: &RenderState) -> Self {
        let device = &state.device;
        // Bloom needs values above white. A WebGL2 without float targets draws without that range.
        let hdr = wgpu::TextureFormat::Rgba16Float;
        let usable = |format: wgpu::TextureFormat| {
            let f = state.adapter.get_texture_format_features(format);
            (f.allowed_usages.contains(wgpu::TextureUsages::RENDER_ATTACHMENT) && f.flags.contains(wgpu::TextureFormatFeatureFlags::FILTERABLE | wgpu::TextureFormatFeatureFlags::BLENDABLE)).then_some(f.flags)
        };
        let msaa = wgpu::TextureFormatFeatureFlags::MULTISAMPLE_X4 | wgpu::TextureFormatFeatureFlags::MULTISAMPLE_RESOLVE;
        let (format, flags) = usable(hdr).map_or_else(
            || (wgpu::TextureFormat::Rgba8Unorm, state.adapter.get_texture_format_features(wgpu::TextureFormat::Rgba8Unorm).flags),
            |f| (hdr, f),
        );
        let is_webgl = state.adapter.get_info().backend == wgpu::Backend::Gl;
        let depth_msaa = state.adapter.get_texture_format_features(DEPTH).flags.contains(wgpu::TextureFormatFeatureFlags::MULTISAMPLE_X4);
        // Keep 4x MSAA + 3-level HDR bloom on WebGPU; on WebGL2 skip bloom passes and render 3D at 0.5x (UI stays 100% native).
        let samples = if !is_webgl && flags.contains(msaa) && depth_msaa { 4 } else { 1 };
        let bloom_levels = if is_webgl { 0 } else { LEVELS };
        let scale_3d = if is_webgl { 0.5 } else { 1.0 };

        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("airspace"), source: wgpu::ShaderSource::Wgsl(include_str!("scene.wgsl").into()) });
        let uniform = |binding, size| wgpu::BindGroupLayoutEntry {
            binding,
            visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
            ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: wgpu::BufferSize::new(size) },
            count: None,
        };
        let world_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor { label: Some("world"), entries: &[uniform(0, size_of::<Globals>() as u64), uniform(1, size_of::<[Pose; MAX]>() as u64)] });
        let texture = |binding| wgpu::BindGroupLayoutEntry {
            binding,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Float { filterable: true }, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false },
            count: None,
        };
        let image_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("image"),
            entries: &[texture(0), wgpu::BindGroupLayoutEntry { binding: 1, visibility: wgpu::ShaderStages::FRAGMENT, ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering), count: None }, texture(2)],
        });

        let buffer = |label, size: usize, usage| device.create_buffer(&wgpu::BufferDescriptor { label: Some(label), size: size as u64, usage: usage | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
        let globals = buffer("globals", size_of::<Globals>(), wgpu::BufferUsages::UNIFORM);
        let poses = buffer("poses", size_of::<[Pose; MAX]>(), wgpu::BufferUsages::UNIFORM);
        let world = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("world"),
            layout: &world_layout,
            entries: &[wgpu::BindGroupEntry { binding: 0, resource: globals.as_entire_binding() }, wgpu::BindGroupEntry { binding: 1, resource: poses.as_entire_binding() }],
        });
        let mesh = dart();
        Self {
            format,
            samples,
            bloom_levels,
            scale_3d,
            pipes: Pipelines::new(device, &shader, &world_layout, &image_layout, format, samples, state.target_format),
            globals,
            poses,
            world,
            image_layout,
            sampler: device.create_sampler(&wgpu::SamplerDescriptor { label: Some("smooth"), mag_filter: wgpu::FilterMode::Linear, min_filter: wgpu::FilterMode::Linear, ..Default::default() }),
            darts: mesh.len() as u32,
            dart: device.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: Some("dart"), contents: cast_slice(&mesh), usage: wgpu::BufferUsages::VERTEX }),
            wires: buffer("wires", size_of::<Wire>() * WIRES, wgpu::BufferUsages::VERTEX),
            wire_n: 0,
            segments: [None, None],
            segment_n: 0,
            flyers: None,
            flyer_n: 0,
            version: 0,
            targets: None,
            rendered_size: None,
            uploaded_poses: 0,
        }
    }

    fn resize(&mut self, device: &wgpu::Device, size: [u32; 2]) {
        if self.targets.as_ref().is_some_and(|t| t.size == size) {
            return;
        }
        let mut textures = Vec::new();
        let mut make = |label, [width, height]: [u32; 2], format, samples, usage| {
            let tex = device.create_texture(&wgpu::TextureDescriptor {
                label: Some(label),
                size: wgpu::Extent3d { width, height, depth_or_array_layers: 1 },
                mip_level_count: 1,
                sample_count: samples,
                dimension: wgpu::TextureDimension::D2,
                format,
                usage,
                view_formats: &[],
            });
            let view = tex.create_view(&Default::default());
            textures.push(tex);
            view
        };
        let (draw, read) = (wgpu::TextureUsages::RENDER_ATTACHMENT, wgpu::TextureUsages::TEXTURE_BINDING);
        let color = make("scene", size, self.format, self.samples, if self.samples > 1 { draw } else { draw | read });
        let resolved = (self.samples > 1).then(|| make("scene resolved", size, self.format, 1, draw | read));
        let depth = make("scene depth", size, DEPTH, self.samples, draw);
        let mut levels: Vec<_> = (1..=self.bloom_levels).map(|i| make("bloom", size.map(|s| (s >> i).max(1)), self.format, 1, draw | read)).collect();
        // When bloom is disabled (WebGL2 fast path), provide a 1x1 black texture for the present bind group.
        if levels.is_empty() {
            levels.push(make("bloom_zero", [1, 1], self.format, 1, draw | read));
        }
        let bind = |image: &wgpu::TextureView, bloom: &wgpu::TextureView| {
            device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("image"),
                layout: &self.image_layout,
                entries: &[
                    wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(image) },
                    wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::Sampler(&self.sampler) },
                    wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::TextureView(bloom) },
                ],
            })
        };
        let image = resolved.as_ref().unwrap_or(&color);
        // A pass may not sample the texture it draws into, also not one it leaves unused.
        let shrink = (0..self.bloom_levels).map(|i| { let from = if i == 0 { image } else { &levels[i - 1] }; bind(from, from) }).collect();
        let grow = (0..self.bloom_levels.saturating_sub(1)).map(|i| bind(&levels[i + 1], &levels[i + 1])).collect();
        let present = bind(image, &levels[0]);
        self.targets = Some(Targets { size, textures, color, resolved, depth, levels, shrink, grow, present });
        self.rendered_size = None;
    }

    fn upload(&mut self, device: &wgpu::Device, queue: &wgpu::Queue, draw: &mut SceneDraw) {
        queue.write_buffer(&self.globals, 0, bytes_of(&draw.globals));
        let cur_n = draw.poses.len().min(MAX);
        if cur_n > 0 {
            queue.write_buffer(&self.poses, 0, cast_slice(&draw.poses[..cur_n]));
        }
        if self.uploaded_poses > cur_n {
            let zero_n = (self.uploaded_poses - cur_n).min(MAX - cur_n);
            let zeros = vec![Pose::default(); zero_n];
            queue.write_buffer(&self.poses, (cur_n * size_of::<Pose>()) as u64, cast_slice(&zeros));
        }
        self.uploaded_poses = cur_n;
        self.wire_n = draw.wires.len().min(WIRES) as u32;
        if self.wire_n > 0 {
            queue.write_buffer(&self.wires, 0, cast_slice(&draw.wires[..self.wire_n as usize]));
        }
        if let Some((version, mut segments, flyers)) = draw.geometry.take()
            && version != self.version
        {
            self.version = version;
            (self.segment_n, self.flyer_n) = (segments.len() as u32, flyers.len() as u32);
            let make = |label, contents: &[u8]| (!contents.is_empty()).then(|| device.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: Some(label), contents, usage: wgpu::BufferUsages::VERTEX }));
            let near_last = make("trails", cast_slice(&segments));
            segments.reverse();
            self.segments = [near_last, make("trails reversed", cast_slice(&segments))];
            self.flyers = make("aircraft", cast_slice(&flyers));
        }
    }

    fn encode(&self, encoder: &mut wgpu::CommandEncoder, reversed: bool) {
        let Some(t) = &self.targets else { return };
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("airspace"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &t.color,
                    depth_slice: None,
                    resolve_target: t.resolved.as_ref(),
                    ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::BLACK), store: if t.resolved.is_some() { wgpu::StoreOp::Discard } else { wgpu::StoreOp::Store } },
                })],
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment { view: &t.depth, depth_ops: Some(wgpu::Operations { load: wgpu::LoadOp::Clear(1.0), store: wgpu::StoreOp::Discard }), stencil_ops: None }),
                ..Default::default()
            });
            pass.set_bind_group(0, &self.world, &[]);
            pass.set_pipeline(&self.pipes.sky);
            pass.draw(0..3, 0..1);
            pass.set_pipeline(&self.pipes.ground);
            pass.draw(0..6, 0..1);
            if self.wire_n > 0 {
                pass.set_pipeline(&self.pipes.wire);
                pass.set_vertex_buffer(0, self.wires.slice(..));
                pass.draw(0..6, 0..self.wire_n);
            }
            if let Some(flyers) = &self.flyers {
                pass.set_pipeline(&self.pipes.craft);
                pass.set_vertex_buffer(0, self.dart.slice(..));
                pass.set_vertex_buffer(1, flyers.slice(..));
                pass.draw(0..self.darts, 0..self.flyer_n);
            }
            if let Some(segments) = &self.segments[usize::from(reversed)] {
                pass.set_vertex_buffer(0, segments.slice(..));
                pass.set_pipeline(&self.pipes.curtain);
                pass.draw(0..6, 0..self.segment_n);
                pass.set_pipeline(&self.pipes.line);
                pass.draw(0..6, 0..self.segment_n);
            }
            if let Some(flyers) = &self.flyers {
                pass.set_pipeline(&self.pipes.mark);
                pass.set_vertex_buffer(0, flyers.slice(..));
                pass.draw(0..18, 0..self.flyer_n);
            }
        }
        let mut blit = |pipe: &wgpu::RenderPipeline, group: &wgpu::BindGroup, to: &wgpu::TextureView, load| {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("bloom"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment { view: to, depth_slice: None, resolve_target: None, ops: wgpu::Operations { load, store: wgpu::StoreOp::Store } })],
                ..Default::default()
            });
            pass.set_pipeline(pipe);
            pass.set_bind_group(0, group, &[]);
            pass.draw(0..3, 0..1);
        };
        for i in 0..self.bloom_levels {
            blit(if i == 0 { &self.pipes.bright } else { &self.pipes.shrink }, &t.shrink[i], &t.levels[i], wgpu::LoadOp::Clear(wgpu::Color::BLACK));
        }
        for i in (0..self.bloom_levels.saturating_sub(1)).rev() {
            blit(&self.pipes.grow, &t.grow[i], &t.levels[i], wgpu::LoadOp::Load);
        }
    }
}

impl Pipelines {
    fn new(device: &wgpu::Device, shader: &wgpu::ShaderModule, world: &wgpu::BindGroupLayout, image: &wgpu::BindGroupLayout, format: wgpu::TextureFormat, samples: u32, display: wgpu::TextureFormat) -> Self {
        const SEGMENT: [wgpu::VertexAttribute; 3] = wgpu::vertex_attr_array![0 => Float32x2, 1 => Float32x2, 2 => Float32];
        const WIRE: [wgpu::VertexAttribute; 2] = wgpu::vertex_attr_array![0 => Float32x4, 1 => Float32x4];
        const VERTEX: [wgpu::VertexAttribute; 2] = wgpu::vertex_attr_array![0 => Float32x4, 1 => Float32x4];
        const FLYER: [wgpu::VertexAttribute; 1] = wgpu::vertex_attr_array![2 => Float32x2];
        const MARK: [wgpu::VertexAttribute; 1] = wgpu::vertex_attr_array![0 => Float32x2];
        let per_instance = |stride: usize, attributes| wgpu::VertexBufferLayout { array_stride: stride as u64, step_mode: wgpu::VertexStepMode::Instance, attributes };
        let over = wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING;
        let add = wgpu::BlendComponent { src_factor: wgpu::BlendFactor::One, dst_factor: wgpu::BlendFactor::One, operation: wgpu::BlendOperation::Add };
        let layout_of = |group| device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: None, bind_group_layouts: &[Some(group)], immediate_size: 0 });
        let (world, image) = (layout_of(world), layout_of(image));

        struct Kind<'a> {
            layout: &'a wgpu::PipelineLayout,
            stages: [&'static str; 2],
            buffers: &'a [Option<wgpu::VertexBufferLayout<'a>>],
            format: wgpu::TextureFormat,
            blend: Option<wgpu::BlendState>,
            /// Writes and tests depth; none for passes without a depth buffer.
            depth: Option<(bool, wgpu::CompareFunction)>,
            samples: u32,
        }
        let make = |k: Kind<'_>| {
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(k.stages[1]),
                layout: Some(k.layout),
                vertex: wgpu::VertexState { module: shader, entry_point: Some(k.stages[0]), compilation_options: Default::default(), buffers: k.buffers },
                fragment: Some(wgpu::FragmentState { module: shader, entry_point: Some(k.stages[1]), compilation_options: Default::default(), targets: &[Some(wgpu::ColorTargetState { format: k.format, blend: k.blend, write_mask: wgpu::ColorWrites::ALL })] }),
                primitive: Default::default(),
                depth_stencil: k.depth.map(|(write, compare)| wgpu::DepthStencilState { format: DEPTH, depth_write_enabled: Some(write), depth_compare: Some(compare), stencil: Default::default(), bias: Default::default() }),
                multisample: wgpu::MultisampleState { count: k.samples, ..Default::default() },
                multiview_mask: None,
                cache: None,
            })
        };
        let scene = |stages, buffers: &[Option<wgpu::VertexBufferLayout<'_>>], blend, write, compare| make(Kind { layout: &world, stages, buffers, format, blend, depth: Some((write, compare)), samples });
        let blit = |fragment, format, blend| make(Kind { layout: &image, stages: ["vs_screen", fragment], buffers: &[], format, blend, depth: None, samples: 1 });
        use wgpu::CompareFunction::{Always, LessEqual};
        Self {
            sky: scene(["vs_screen", "fs_sky"], &[], None, false, Always),
            ground: scene(["vs_ground", "fs_ground"], &[], None, true, LessEqual),
            wire: scene(["vs_wire", "fs_wire"], &[Some(per_instance(size_of::<Wire>(), &WIRE))], Some(over), false, LessEqual),
            curtain: scene(["vs_curtain", "fs_curtain"], &[Some(per_instance(size_of::<Segment>(), &SEGMENT))], Some(over), false, LessEqual),
            line: scene(["vs_line", "fs_line"], &[Some(per_instance(size_of::<Segment>(), &SEGMENT))], Some(over), false, LessEqual),
            craft: scene(
                ["vs_craft", "fs_craft"],
                &[Some(wgpu::VertexBufferLayout { array_stride: size_of::<Vertex>() as u64, step_mode: wgpu::VertexStepMode::Vertex, attributes: &VERTEX }), Some(per_instance(size_of::<Flyer>(), &FLYER))],
                None,
                true,
                LessEqual,
            ),
            mark: scene(["vs_mark", "fs_mark"], &[Some(per_instance(size_of::<Flyer>(), &MARK))], Some(over), false, LessEqual),
            bright: blit("fs_bright", format, None),
            shrink: blit("fs_shrink", format, None),
            grow: blit("fs_grow", format, Some(wgpu::BlendState { color: add, alpha: add })),
            present: blit("fs_present", display, None),
        }
    }
}

/// egui's hook: draws the scene before its pass and presents it inside.
pub struct Paint(pub Arc<Mutex<Frame>>);

impl CallbackTrait for Paint {
    fn prepare(&self, device: &wgpu::Device, queue: &wgpu::Queue, screen: &ScreenDescriptor, encoder: &mut wgpu::CommandEncoder, resources: &mut CallbackResources) -> Vec<wgpu::CommandBuffer> {
        if let (Some(renderer), Ok(mut frame)) = (resources.get_mut::<Renderer>(), self.0.lock()) {
            let max_u32 = device.limits().max_texture_dimension_2d.max(1);
            let max_dim = max_u32 as f32;
            let [w, h] = screen.size_in_pixels.map(|s| s.max(1) as f32);
            let shrink = (PIXELS / (w * h)).sqrt().min(max_dim / w).min(max_dim / h).min(renderer.scale_3d);
            let size = [w * shrink, h * shrink].map(|s| (s as u32).clamp(1, max_u32));
            renderer.resize(device, size);
            if let Some(draw) = &mut frame.draw {
                draw.globals.size = [size[0] as f32, size[1] as f32, 0.0, 0.0];
                renderer.upload(device, queue, draw);
                renderer.encode(encoder, draw.reversed);
                renderer.rendered_size = Some(size);
            } else if renderer.rendered_size != Some(size) {
                // Viewport resized while static: re-encode using existing GPU buffers.
                renderer.encode(encoder, false);
                renderer.rendered_size = Some(size);
            }
        }
        Vec::new()
    }
    fn paint(&self, _info: egui::PaintCallbackInfo, pass: &mut wgpu::RenderPass<'static>, resources: &CallbackResources) {
        if let Some(renderer) = resources.get::<Renderer>()
            && let Some(targets) = &renderer.targets
        {
            pass.set_pipeline(&renderer.pipes.present);
            pass.set_bind_group(0, &targets.present, &[]);
            pass.draw(0..3, 0..1);
        }
    }
}
