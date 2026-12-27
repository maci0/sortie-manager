//! The Flight deck interface: connects the interaction [`Core`], the 3D [`Scene`], the wgpu
//! [`Renderer`], the [`Net`] layer and the [`Term`] dock inside an `eframe::App`.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use egui::{Align, Align2, Color32, Frame, Key, KeyboardShortcut, Layout, Margin, Modifiers, Rect, RichText, ScrollArea, Sense, Stroke, Ui, pos2, vec2};
use fastframe_ui::{AlertDialog, AlertDialogAction, Button, Command, CommandDialog, CommandGroup, CommandItem, Icon, Input, Size};

use crate::core::{Action, Core, Lamp, NONE, Op, PICK_H, PICK_W, Panel, Query, Slot, Sort, View};
use crate::data::{self, Card, Info, Machine, Meta, Metrics, NA, PaseoStatus, Run, Stat};
use crate::dialogs::Dialogs;
use crate::gpu::{self, Renderer};
use crate::lab::{BUDGET_NS, CASES, full_fleet, time};
use crate::net::{Event, Net, initial_session_id, now_ms, prefers_reduced_motion, sync_url_hash};
use crate::scene::{DEPTH, Free, Lens, Scene};
use crate::term::{Term, TermKind, TermStatus};
use crate::theme::{self, AMBER, BODY, CYAN, DIM, FIGURE, GREEN, IDLE, PANEL, RAISED, RED, ROUTE, SEAM, SELECT, SMALL, TEXT, TITLE, beacon, bold, choice, focus_ring, icon_button, lamp, mono, plain, text};

const SESSIONS_POLL_S: f64 = 10.0;
const GAUNTLET_POLL_S: f64 = 15.0;
const QUEUE_POLL_S: f64 = 5.0;
const REPLAY_DURATION_S: f32 = 3.5;
const TOAST_TTL_S: f64 = 6.0;

struct Toast {
    message: String,
    ok: bool,
    until: f64,
}

struct RowGalleys {
    ver: u32,
    width_px: u32,
    rate: Arc<egui::Galley>,
    name: Arc<egui::Galley>,
    sub: Arc<egui::Galley>,
}

#[derive(Default)]
struct LiveStats {
    info: Option<Info>,
    metrics: Option<Metrics>,
    down: Option<String>,
}

pub struct FlightApp {
    core: Core,
    scene: Scene,
    net: Net,
    backend: &'static str,
    backend_label: String,
    fleet_rate_str: String,

    meta: Meta,
    fleet: Vec<Machine>,
    over_cap: usize,
    fleet_run: Run,
    warnings: Vec<String>,
    load_error: Option<String>,
    unauthorized: Option<String>,
    pending_select_id: Option<String>,

    /// Last probe cards per machine id.
    cards: BTreeMap<String, Result<Vec<Card>, String>>,
    /// Grok usage per session id.
    usage: BTreeMap<String, Result<serde_json::Value, String>>,
    /// Paseo daemon status per session id.
    paseo: BTreeMap<String, Result<PaseoStatus, String>>,
    /// Previous machine state per id for Activity poll diffs.
    prev_states: BTreeMap<String, String>,
    /// Live `/ws/stats` for the currently selected machine.
    stats: LiveStats,
    /// Modal dialogs and fleet tool windows.
    dialogs: Dialogs,

    /// Search box backing text.
    search: String,

    /// Bottom terminal dock state.
    term: Term,
    term_kind: TermKind,
    term_target: Option<(String, TermKind)>,

    /// Speed panel benchmark results (`name`, `ns/op`).
    bench: Vec<(&'static str, f64)>,
    last_dt_ms: f32,
    last_ui_ms: f32,

    /// Polling clocks (in egui `input.time` seconds).
    next_sessions: Option<f64>,
    next_gauntlet: Option<f64>,
    next_queue: Option<f64>,
    last_uploaded_version: u32,
    last_free: Free,
    last_pixels: [f32; 2],
    scene_rendered_once: bool,
    pick_stale: bool,
    /// Deferred selection I/O (`Some(Some((id, profile, up)))` or `Some(None)` on deselect)
    /// flushed after the click frame paints so WebSocket/fetch/history never stall click-to-pixel.
    pending_select_io: Option<Option<(String, String, bool)>>,
    toasts: Vec<Toast>,
    /// Reusable per-frame scratch buffers (zero heap allocations during steady frames).
    shown_scratch: Vec<Slot>,
    overlay_placed: Vec<Rect>,
    overlay_boxes: Vec<(Slot, [f32; 4])>,
    overlay_order: Vec<Slot>,
    /// Cached shaped galleys for aircraft callout pills keyed by `(scene_version, rate_bits)`.
    callout_cache: Vec<Option<(u32, u32, Arc<egui::Galley>)>>,
    /// Cached shaped galleys for fleet list rows keyed by `(scene_version, width_px)`.
    row_cache: Vec<Option<RowGalleys>>,
    /// Cached shaped galleys for hub labels keyed by `scene_version`.
    hub_cache: (u32, Vec<Arc<egui::Galley>>),
    /// Cached shaped galleys for scale ticks keyed by `top_bits`.
    tick_cache: (u32, Vec<Arc<egui::Galley>>),
}

impl FlightApp {
    pub fn new(cc: &eframe::CreationContext<'_>) -> Self {
        let motion = !prefers_reduced_motion();
        theme::install(&cc.egui_ctx, motion);
        let backend = cc.wgpu_render_state.as_ref().map_or("GPU", |rs| {
            Renderer::install(rs);
            gpu::backend(rs)
        });

        let mut core = Core::default();
        if !motion {
            core.apply(Op::Toggle(Panel::Motion));
            core.apply(Op::Scrub(1.0));
        }

        let mut net = Net::new(cc.egui_ctx.clone());
        net.fetch_meta();
        net.fetch_sessions();
        net.fetch_profiles();
        net.fetch_provisioning();

        Self {
            core,
            scene: Scene::default(),
            net,
            backend,
            backend_label: format!("FLIGHT · {backend}"),
            fleet_rate_str: format!("{NA} tok/s"),
            meta: Meta::default(),
            fleet: Vec::new(),
            over_cap: 0,
            fleet_run: Run::default(),
            warnings: Vec::new(),
            load_error: None,
            unauthorized: None,
            pending_select_id: initial_session_id(),
            cards: BTreeMap::new(),
            usage: BTreeMap::new(),
            paseo: BTreeMap::new(),
            prev_states: BTreeMap::new(),
            stats: LiveStats::default(),
            dialogs: Dialogs::default(),
            search: String::new(),
            term: Term::default(),
            term_kind: TermKind::Attach,
            term_target: None,
            bench: Vec::new(),
            last_dt_ms: 16.0,
            last_ui_ms: 0.0,
            next_sessions: None,
            next_gauntlet: None,
            next_queue: None,
            last_uploaded_version: 0,
            last_free: [300.0, 48.0, 1280.0, 800.0],
            last_pixels: [0.0, 0.0],
            scene_rendered_once: false,
            pick_stale: true,
            pending_select_io: None,
            toasts: Vec::new(),
            shown_scratch: Vec::with_capacity(64),
            overlay_placed: Vec::with_capacity(32),
            overlay_boxes: Vec::with_capacity(32),
            overlay_order: Vec::with_capacity(32),
            callout_cache: Vec::new(),
            row_cache: Vec::new(),
            hub_cache: (u32::MAX, Vec::new()),
            tick_cache: (u32::MAX, Vec::new()),
        }
    }

    fn selected_machine(&self) -> Option<&Machine> {
        (self.core.selected != NONE).then(|| self.fleet.get(self.core.selected as usize)).flatten()
    }

    fn fetch_sessions_now(&mut self, now_s: f64) {
        self.next_sessions = Some(now_s + SESSIONS_POLL_S);
        self.net.fetch_sessions();
    }

    fn fetch_gauntlet_now(&mut self, now_s: f64) {
        self.next_gauntlet = Some(now_s + GAUNTLET_POLL_S);
        let ids: Vec<String> = self
            .fleet
            .iter()
            .filter(|m| m.is_gauntlet() && m.item.machine == "running")
            .map(|m| m.item.id.clone())
            .collect();
        if ids.is_empty() {
            self.fleet_run = Run::default();
            self.fleet_rate_str = format!("{NA} tok/s");
        }
        self.net.fetch_gauntlet(&ids);
    }

    fn sync_fleet(&mut self, consume_pending: bool) {
        let entries = self.fleet.iter().map(Machine::entry).collect();
        self.core.ingest(entries);
        self.scene.ingest(&self.fleet);
        if consume_pending
            && let Some(id) = self.pending_select_id.take()
            && let Some(slot) = self.core.slot_of(&id)
        {
            self.core.apply(Op::Select(slot));
            self.core.dirty.reveal = true;
        }
    }

    fn handle_events(&mut self, now_s: f64) {
        for ev in self.net.drain() {
            match ev {
                Event::Unauthorized(msg) => {
                    self.unauthorized = Some(msg);
                }
                Event::Meta(Ok(meta)) => self.meta = meta,
                Event::Meta(Err(e)) => self.push_toast(format!("Meta failed: {e}"), false, now_s),
                Event::Sessions(Ok(sessions)) => {
                    self.load_error = None;
                    self.unauthorized = None;
                    self.warnings = sessions.warnings.clone().unwrap_or_default();
                    let prev_runs: BTreeMap<String, (Option<Run>, Option<String>)> = self
                        .fleet
                        .iter()
                        .map(|m| (m.item.id.clone(), (m.run.clone(), m.fault.clone())))
                        .collect();
                    let (mut next, over) = data::machines(sessions);
                    for m in &mut next {
                        if let Some((run, fault)) = prev_runs.get(&m.item.id) {
                            m.run = run.clone();
                            m.fault = fault.clone();
                            m.refresh_rate_str();
                        }
                    }
                    let first = self.fleet.is_empty();
                    let has_new_gauntlet = next
                        .iter()
                        .any(|m| m.is_gauntlet() && m.item.machine == "running" && m.run.is_none() && m.fault.is_none());
                    let any_running_gauntlet = next.iter().any(|m| m.is_gauntlet() && m.item.machine == "running");
                    if !self.prev_states.is_empty() {
                        let ts = clock_hms();
                        let next_map: BTreeMap<String, (&str, &str)> = next
                            .iter()
                            .map(|m| (m.item.id.clone(), (m.name.as_str(), m.item.machine.as_str())))
                            .collect();
                        let act_open = self.core.is_open(Panel::Activity);
                        for (id, (name, st)) in &next_map {
                            match self.prev_states.get(id) {
                                None => self.dialogs.activity.push(ts.clone(), format!("Joined: {name} ({st})"), 0, act_open),
                                Some(old) if old != st => {
                                    let sev = if *st == "failed" { 2 } else if *st != "running" { 1 } else { 0 };
                                    self.dialogs.activity.push(ts.clone(), format!("{name}: {old} → {st}"), sev, act_open);
                                }
                                _ => {}
                            }
                        }
                        for id in self.prev_states.keys() {
                            if !next_map.contains_key(id) {
                                self.dialogs.activity.push(ts.clone(), format!("Removed: {id}"), 0, act_open);
                            }
                        }
                    }
                    self.prev_states = next.iter().map(|m| (m.item.id.clone(), m.item.machine.clone())).collect();
                    self.fleet = next;
                    self.over_cap = over;
                    self.sync_fleet(true);
                    if !any_running_gauntlet {
                        self.fleet_run = Run::default();
                        self.fleet_rate_str = format!("{NA} tok/s");
                    } else if first || has_new_gauntlet {
                        self.fetch_gauntlet_now(now_s);
                    }
                }
                Event::Sessions(Err(e)) => {
                    self.load_error = Some(e);
                }
                Event::Gauntlet(Ok(g)) => {
                    self.fleet_run = g.fleet;
                    self.fleet_rate_str = match self.fleet_run.rate() {
                        Some(r) => format!("{} tok/s", data::count(Some(r))),
                        None => format!("{NA} tok/s"),
                    };
                    for m in &mut self.fleet {
                        match g.machines.get(&m.item.id) {
                            Some(data::Answer::Run(r)) => {
                                m.run = Some((**r).clone());
                                m.fault = None;
                                m.refresh_rate_str();
                            }
                            Some(ans @ data::Answer::Fault { .. }) => {
                                m.run = None;
                                m.fault = ans.fault_message();
                                m.refresh_rate_str();
                            }
                            None => {}
                        }
                    }
                    self.sync_fleet(false);
                }
                Event::Gauntlet(Err(e)) => {
                    self.push_toast(format!("Gauntlet poll failed: {e}"), false, now_s);
                }
                Event::Probe { id, res } => {
                    self.cards.insert(id, res);
                }
                Event::ActionDone { action, id: _, name, res } => match res {
                    Ok(_) => {
                        self.push_toast(format!("{} on {name}: done", action.name()), true, now_s);
                        self.fetch_sessions_now(now_s);
                        self.fetch_gauntlet_now(now_s);
                    }
                    Err(err) => self.push_toast(format!("{} on {name}: {err}", action.name()), false, now_s),
                },
                Event::Stat { seq, id, frame } => {
                    if seq == self.net.current_stats_seq() && self.selected_machine().is_some_and(|m| m.item.id == id) {
                        match frame {
                            Stat::Info { info } => {
                                self.stats.info = Some(info);
                                self.stats.down = None;
                            }
                            Stat::Metrics { m } => {
                                self.stats.metrics = Some(*m);
                                self.stats.down = None;
                            }
                            Stat::Down { message } => {
                                self.stats.down = Some(message);
                            }
                        }
                    }
                }
                Event::StatClosed { seq, id } => {
                    if seq == self.net.current_stats_seq() && self.selected_machine().is_some_and(|m| m.item.id == id) && self.stats.down.is_none() {
                        self.stats.down = Some("telemetry stream closed".into());
                    }
                }
                Event::TermOpen { seq } if seq == self.term.seq => {
                    self.term.status = TermStatus::Open;
                }
                Event::TermData { seq, bytes } if seq == self.term.seq => {
                    self.term.feed(&bytes);
                }
                Event::TermExit { seq, code, note } if seq == self.term.seq => {
                    self.term.status = TermStatus::Closed(code, note);
                }
                Event::TermError { seq, message } if seq == self.term.seq => {
                    self.term.status = TermStatus::Error(message);
                }
                Event::TermOpen { .. } | Event::TermData { .. } | Event::TermExit { .. } | Event::TermError { .. } => {}
                Event::Provisioning(Ok(list)) => {
                    self.dialogs.queue_jobs = list.jobs;
                }
                Event::Provisioning(Err(e)) => {
                    if self.core.is_open(Panel::Queue) {
                        self.push_toast(format!("Queue poll failed: {e}"), false, now_s);
                    }
                }
                Event::LaunchSubmitted(Ok(id)) => {
                    let short = &id[..id.len().min(8)];
                    self.dialogs.launch.status = Some((format!("Queued launch job {short}"), true));
                    self.core.apply(Op::Close(Panel::Launch));
                    self.core.apply(Op::Open(Panel::Queue));
                    self.net.fetch_provisioning();
                    self.push_toast(format!("Launch queued ({short})"), true, now_s);
                    self.dialogs.activity.push(clock_hms(), format!("Launch queued ({short})"), 0, self.core.is_open(Panel::Activity));
                }
                Event::LaunchSubmitted(Err(e)) => {
                    self.dialogs.launch.status = Some((e.clone(), false));
                    self.push_toast(format!("Launch failed: {e}"), false, now_s);
                }
                Event::ProvisionCancelled(Ok(_)) => {
                    self.push_toast("Provisioning job cancelled".into(), true, now_s);
                    self.net.fetch_provisioning();
                }
                Event::ProvisionCancelled(Err(e)) => {
                    self.push_toast(format!("Cancel failed: {e}"), false, now_s);
                }
                Event::PruneDone(Ok(_)) => {
                    self.push_toast("Pruned old sessions".into(), true, now_s);
                    self.dialogs.activity.push(clock_hms(), "Pruned old sessions".into(), 0, self.core.is_open(Panel::Activity));
                    self.fetch_sessions_now(now_s);
                }
                Event::PruneDone(Err(e)) => {
                    self.push_toast(format!("Prune failed: {e}"), false, now_s);
                }
                Event::RenameDone { id: _, name, res } => match res {
                    Ok(_) => {
                        self.push_toast(format!("Renamed to {name}"), true, now_s);
                        self.fetch_sessions_now(now_s);
                    }
                    Err(e) => self.push_toast(format!("Rename failed: {e}"), false, now_s),
                },
                Event::KillDone { id: _, pid, res } => match res {
                    Ok(_) => self.push_toast(format!("Sent SIGTERM to PID {pid}"), true, now_s),
                    Err(e) => self.push_toast(format!("Kill PID {pid} failed: {e}"), false, now_s),
                },
                Event::Timeline { id, res } => {
                    if self.dialogs.timeline.session_id == id {
                        self.dialogs.timeline.items = Some(res);
                    }
                }
                Event::ArtifactsList { id, res } => {
                    if self.dialogs.artifacts.session_id == id {
                        self.dialogs.artifacts.list = Some(res);
                    }
                }
                Event::ArtifactPreview { id, path, res } => {
                    if self.dialogs.artifacts.session_id == id
                        && self.dialogs.artifacts.preview_path.as_deref() == Some(path.as_str())
                    {
                        self.dialogs.artifacts.preview = Some(res);
                    }
                }
                Event::Usage { id, res } => {
                    self.usage.insert(id, res);
                }
                Event::Paseo { id, res } => {
                    self.paseo.insert(id, res);
                }
                Event::Doctor(res) => {
                    self.dialogs.doctor.loading = false;
                    self.dialogs.doctor.report = Some(res);
                }
                Event::RecoverScan(res) => {
                    self.dialogs.doctor.recover_loading = false;
                    self.dialogs.doctor.recover = Some(res);
                }
                Event::Profiles(Ok(resp)) => {
                    self.dialogs.profiles.builtin = resp.builtin;
                    self.dialogs.profiles.custom = resp.custom;
                }
                Event::Profiles(Err(e)) => {
                    if self.core.is_open(Panel::Profiles) {
                        self.dialogs.profiles.status = Some((e, false));
                    }
                }
                Event::ProfileSaved { name, res } => match res {
                    Ok(_) => {
                        self.dialogs.profiles.status = Some((format!("Saved {name}"), true));
                        self.net.fetch_profiles();
                    }
                    Err(e) => self.dialogs.profiles.status = Some((e, false)),
                },
                Event::ProfileDeleted { name, res } => match res {
                    Ok(_) => {
                        self.dialogs.profiles.status = Some((format!("Deleted {name}"), true));
                        if self.dialogs.profiles.edit_name == name {
                            self.dialogs.profiles.edit_name.clear();
                            self.dialogs.profiles.edit_script.clear();
                        }
                        self.net.fetch_profiles();
                    }
                    Err(e) => self.dialogs.profiles.status = Some((e, false)),
                },
                Event::Logs(res) => {
                    self.dialogs.logs.resp = Some(res);
                }
                Event::History(res) => {
                    self.dialogs.history.resp = Some(res);
                }
                Event::NomadStatus { job, res } => {
                    if self.dialogs.nomad.selected_job == job {
                        self.dialogs.nomad.status = Some(res);
                    }
                }
                Event::NomadAction { job, action, res } => match res {
                    Ok(_) => {
                        self.push_toast(format!("Nomad {action} on {job}: done"), true, now_s);
                        self.net.fetch_nomad_status(job);
                    }
                    Err(e) => self.push_toast(format!("Nomad {action} on {job}: {e}"), false, now_s),
                },
            }
        }
        self.toasts.retain(|t| t.until > now_s);
    }

    fn push_toast(&mut self, message: String, ok: bool, now_s: f64) {
        self.toasts.push(Toast { message, ok, until: now_s + TOAST_TTL_S });
        if self.toasts.len() > 5 {
            self.toasts.remove(0);
        }
    }

    fn flush_core(&mut self, now_s: f64) {
        self.core.settle();

        if self.core.refused > 0 {
            let n = self.core.refused;
            self.core.refused = 0;
            self.push_toast(format!("{n} queued action(s) refused (outbox full)"), false, now_s);
        }
        if self.core.keys_refused > 0 {
            let n = self.core.keys_refused;
            self.core.keys_refused = 0;
            self.push_toast(format!("{n} terminal key chunk(s) dropped (buffer full)"), false, now_s);
        }

        for req in self.core.take_requests() {
            let force = req.action == Action::Release && req.on.count() == 1 && self.dialogs.force_release;
            self.dialogs.force_release = false;
            for slot in req.on.iter() {
                if let Some(m) = self.fleet.get(slot as usize) {
                    self.net.send_action_with_force(req.action, m.item.id.clone(), m.name.clone(), force);
                }
            }
        }

        let keys = self.core.take_keys();
        if !keys.is_empty() {
            self.net.send_term_keys(&keys);
        }

        if self.core.dirty.selected {
            self.core.dirty.selected = false;
            self.stats = LiveStats::default();
            // Defer WebSocket/fetch/history interop until after this click frame paints.
            self.pending_select_io = Some(self.selected_machine().map(|m| (m.item.id.clone(), m.item.profile.clone(), m.is_up())));
        }

        self.sync_terminal();
    }

    fn flush_deferred_io(&mut self) {
        let Some(target) = self.pending_select_io.take() else { return };
        match target {
            Some((id, profile, up)) => {
                sync_url_hash(Some(&id));
                if up {
                    self.net.watch_stats(Some(&id));
                    if profile == "paseo" && !self.paseo.contains_key(&id) {
                        self.net.fetch_paseo(id.clone());
                    }
                    if profile != "shell" && !self.cards.contains_key(&id) {
                        self.net.fetch_probe(id, &profile);
                    }
                } else {
                    self.net.watch_stats(None);
                }
            }
            None => {
                sync_url_hash(None);
                self.net.watch_stats(None);
            }
        }
    }

    fn sync_terminal(&mut self) {
        if !self.core.is_open(Panel::Dock) {
            if self.term_target.is_some() {
                self.net.close_term();
                self.term_target = None;
                self.term.status = TermStatus::Idle;
            }
            return;
        }
        let want = self.selected_machine().map(|m| (m.item.id.clone(), self.term_kind));
        if want != self.term_target {
            self.term_target = want.clone();
            if let Some((id, kind)) = want {
                self.connect_terminal(&id, kind);
            } else {
                self.net.close_term();
                self.term.reset(self.term.cols, self.term.rows);
            }
        }
    }

    fn connect_terminal(&mut self, id: &str, kind: TermKind) {
        self.term.reset(self.term.cols, self.term.rows);
        self.term.status = TermStatus::Connecting;
        self.term.seq = self.net.open_term(id, kind.wire(), self.term.cols, self.term.rows);
    }

    fn handle_shortcuts(&mut self, ctx: &egui::Context) {
        // Don't hijack Ctrl+K from the focused terminal (readline kill-to-EOL on Linux/Windows).
        if !self.term.focused
            && ctx.input_mut(|i| i.consume_shortcut(&KeyboardShortcut::new(Modifiers::COMMAND, Key::K)))
        {
            self.core.apply(Op::Toggle(Panel::Palette));
            return;
        }
        if ctx.egui_wants_keyboard_input() || self.core.asking.is_some() || self.core.is_open(Panel::Palette) {
            return;
        }
        ctx.input(|i| {
            if i.key_pressed(Key::Escape) {
                if self.core.selected != NONE {
                    self.core.apply(Op::Deselect);
                }
            } else if i.key_pressed(Key::Num1) {
                self.core.apply(Op::View(View::Airspace));
            } else if i.key_pressed(Key::Num2) {
                self.core.apply(Op::View(View::Front));
            } else if i.key_pressed(Key::Num3) {
                self.core.apply(Op::View(View::Side));
            } else if i.key_pressed(Key::Num4) {
                self.core.apply(Op::View(View::Top));
            } else if i.key_pressed(Key::ArrowDown) || i.key_pressed(Key::J) {
                self.core.apply(Op::Step(1));
            } else if i.key_pressed(Key::ArrowUp) || i.key_pressed(Key::K) {
                self.core.apply(Op::Step(-1));
            } else if i.key_pressed(Key::Space) {
                self.core.apply(Op::Play);
            } else if i.key_pressed(Key::L) {
                self.dialogs.launch.open_fresh(&self.meta, &mut self.core);
            } else if i.key_pressed(Key::T) {
                self.core.apply(Op::Toggle(Panel::Dock));
            } else if i.key_pressed(Key::R) {
                self.core.apply(Op::Toggle(Panel::Resources));
            }
        });
    }

    fn draw_top_bar(&mut self, ui: &mut Ui, now_s: f64) {
        egui::Panel::top("flight_top")
            .exact_size(48.0)
            .frame(Frame::new().fill(PANEL.gamma_multiply(0.94)).inner_margin(Margin::symmetric(12, 8)).stroke(Stroke::new(1.0, SEAM)))
            .show(ui, |ui| {
                ui.horizontal_centered(|ui| {
                    ui.label(RichText::new("SORTIE").font(bold(TITLE)).color(TEXT));
                    ui.label(RichText::new(&self.backend_label).font(mono(SMALL)).color(CYAN));
                    ui.separator();

                    for view in View::ALL {
                        if choice(ui, view.name(), self.core.view == view, view.hint()).clicked() {
                            self.core.apply(Op::View(view));
                        }
                    }

                    ui.separator();
                    // Fleet state counters (clickable filters).
                    for state in Lamp::ALL {
                        let count = self.core.lamp_count(state);
                        let active = self.core.state == Some(state);
                        let (rect, resp) = ui.allocate_exact_size(vec2(54.0, 28.0), Sense::click());
                        resp.widget_info(|| egui::WidgetInfo::selected(egui::Role::Button, ui.is_enabled(), active, format!("{} {}", count, state.name())));
                        let fill = if active { SELECT } else if resp.hovered() { RAISED } else { Color32::TRANSPARENT };
                        ui.painter().rect_filled(rect, 6.0, fill);
                        focus_ring(ui, &resp, rect);
                        beacon(ui.painter(), pos2(rect.left() + 12.0, rect.center().y), state);
                        text(ui.painter(), pos2(rect.left() + 24.0, rect.center().y), Align2::LEFT_CENTER, count, mono(BODY), if count > 0 { TEXT } else { DIM });
                        if resp.on_hover_text(format!("Filter: {}", state.name())).clicked() {
                            self.core.apply(Op::State(Some(state)));
                        }
                    }

                    ui.separator();
                    ui.label(RichText::new(&self.fleet_rate_str).font(mono(BODY)).color(CYAN));

                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if ui.link(RichText::new("Classic UI").font(plain(SMALL)).color(DIM)).clicked()
                            && let Some(w) = web_sys::window()
                        {
                            let _ = w.location().set_href("/");
                        }
                        if icon_button(ui, Icon::RefreshCw, "Refresh fleet", false).clicked() {
                            self.fetch_sessions_now(now_s);
                            self.fetch_gauntlet_now(now_s);
                        }
                        if icon_button(ui, Icon::Search, "Command palette (Ctrl+K)", self.core.is_open(Panel::Palette)).clicked() {
                            self.core.apply(Op::Toggle(Panel::Palette));
                        }
                        if icon_button(ui, Icon::Monitor, "Terminal dock", self.core.is_open(Panel::Dock)).clicked() {
                            self.core.apply(Op::Toggle(Panel::Dock));
                        }
                        if icon_button(ui, Icon::PanelLeft, "Fleet list", self.core.is_open(Panel::Fleet)).clicked() {
                            self.core.apply(Op::Toggle(Panel::Fleet));
                        }
                        let selected_id = self.selected_machine().map(|m| m.item.id.clone());
                        ui.menu_button(RichText::new("Tools").font(plain(SMALL)).color(TEXT), |ui| {
                            if ui.button("Fleet resources (R)").clicked() {
                                self.core.apply(Op::Open(Panel::Resources));
                                ui.close();
                            }
                            if ui.button("Provisioning queue").clicked() {
                                self.core.apply(Op::Open(Panel::Queue));
                                self.net.fetch_provisioning();
                                ui.close();
                            }
                            if ui.button("Preflight & Recover").clicked() {
                                self.core.apply(Op::Open(Panel::Doctor));
                                ui.close();
                            }
                            if ui.button("Profile scripts").clicked() {
                                self.core.apply(Op::Open(Panel::Profiles));
                                self.net.fetch_profiles();
                                ui.close();
                            }
                            if ui.button("Server logs").clicked() {
                                self.core.apply(Op::Open(Panel::Logs));
                                self.net.fetch_logs(&self.dialogs.logs.query, &self.dialogs.logs.level);
                                ui.close();
                            }
                            if self.meta.metric_history && ui.button("Metric history").clicked() {
                                self.core.apply(Op::Open(Panel::History));
                                let ids: Vec<String> = selected_id.into_iter().collect();
                                self.net.fetch_history(&self.dialogs.history.range, &self.dialogs.history.metric, &ids);
                                ui.close();
                            }
                            if !self.meta.nomad_jobs.is_empty() && ui.button("Nomad catalog").clicked() {
                                self.core.apply(Op::Open(Panel::Nomad));
                                if let Some(first) = self.meta.nomad_jobs.first() {
                                    if self.dialogs.nomad.selected_job.is_empty() {
                                        self.dialogs.nomad.selected_job = first.clone();
                                    }
                                    self.net.fetch_nomad_status(self.dialogs.nomad.selected_job.clone());
                                }
                                ui.close();
                            }
                            if ui.button("Activity feed").clicked() {
                                self.core.apply(Op::Open(Panel::Activity));
                                ui.close();
                            }
                            ui.separator();
                            if ui.button("Prune old sessions…").clicked() {
                                self.core.apply(Op::Open(Panel::Prune));
                                ui.close();
                            }
                            if ui.button("Speed & Budget lab").clicked() {
                                self.core.apply(Op::Toggle(Panel::Speed));
                                ui.close();
                            }
                        });
                        let unseen = self.dialogs.activity.unseen;
                        if unseen > 0
                            && ui.add(Button::ghost(RichText::new(format!("Alerts ({unseen})")).color(AMBER)).size(Size::XSmall)).clicked()
                        {
                            self.core.apply(Op::Open(Panel::Activity));
                        }
                        let pending = self.dialogs.pending_copies();
                        if pending > 0
                            && ui.add(Button::ghost(RichText::new(format!("Queue ({pending})")).color(CYAN)).size(Size::XSmall)).clicked()
                        {
                            self.core.apply(Op::Open(Panel::Queue));
                            self.net.fetch_provisioning();
                        }
                        if ui.add(Button::primary("+ Launch").size(Size::XSmall)).clicked() {
                            self.dialogs.launch.open_fresh(&self.meta, &mut self.core);
                        }
                    });
                });
            });
    }

    fn draw_fleet_panel(&mut self, ui: &mut Ui) -> (f32, bool) {
        if !self.core.is_open(Panel::Fleet) {
            return (0.0, false);
        }
        let mut row_hovered = false;
        let resp = egui::Panel::left("flight_fleet")
            .resizable(true)
            .default_size(300.0)
            .min_size(240.0)
            .max_size(440.0)
            .frame(Frame::new().fill(PANEL.gamma_multiply(0.93)).inner_margin(Margin::same(10)).stroke(Stroke::new(1.0, SEAM)))
            .show(ui, |ui| {
                if let Some(msg) = &self.unauthorized {
                    ui.label(RichText::new(format!("Session expired: {msg}")).font(bold(SMALL)).color(RED));
                    if ui.link(RichText::new("Sign in again").font(plain(SMALL)).color(ROUTE)).clicked()
                        && let Some(w) = web_sys::window()
                    {
                        let _ = w.location().set_href("/login");
                    }
                    ui.separator();
                }

                // Search field
                let input = Input::new(&mut self.search).placeholder("Filter fleet…").size(Size::Small).show(ui);
                if input.response.changed() {
                    self.core.apply(Op::Query(Query::new(&self.search)));
                }
                ui.add_space(6.0);

                // Sort row
                ui.horizontal(|ui| {
                    ui.label(RichText::new(format!("{}/{}", self.core.shown().len(), self.fleet.len())).font(mono(SMALL)).color(DIM));
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        egui::ComboBox::from_id_salt("sort_combo")
                            .selected_text(self.core.sort.name())
                            .width(130.0)
                            .show_ui(ui, |ui| {
                                for s in Sort::ALL {
                                    if ui.selectable_label(self.core.sort == s, s.name()).clicked() {
                                        self.core.apply(Op::Sort(s));
                                    }
                                }
                            });
                    });
                });

                // Bulk tick controls
                let ticked_n = self.core.ticked.count();
                ui.horizontal(|ui| {
                    if ui.add(Button::ghost("All").size(Size::XSmall)).clicked() {
                        self.core.apply(Op::TickShown);
                    }
                    if ticked_n > 0 {
                        if ui.add(Button::ghost("Clear").size(Size::XSmall)).clicked() {
                            self.core.apply(Op::Untick);
                        }
                        ui.label(RichText::new(format!("{ticked_n} ticked")).font(mono(SMALL)).color(ROUTE));
                    }
                });
                if ticked_n > 0 {
                    ui.horizontal_wrapped(|ui| {
                        let mut bulk = [Action::Pull; 7];
                        let mut bn = 3usize;
                        bulk[0] = Action::Pull;
                        bulk[1] = Action::Check;
                        bulk[2] = Action::Update;
                        if self.meta.pause {
                            bulk[bn] = Action::Pause;
                            bn += 1;
                        }
                        if self.meta.resume {
                            bulk[bn] = Action::Resume;
                            bn += 1;
                        }
                        if self.meta.recover {
                            bulk[bn] = Action::Recover;
                            bn += 1;
                        }
                        bulk[bn] = Action::Release;
                        bn += 1;
                        for &action in &bulk[..bn] {
                            let btn = if action == Action::Release {
                                Button::ghost(RichText::new(action.name()).color(RED)).size(Size::XSmall)
                            } else {
                                Button::ghost(action.name()).size(Size::XSmall)
                            };
                            if ui.add(btn).clicked() {
                                self.core.apply(Op::Ask(action));
                            }
                        }
                    });
                }

                if let Some(err) = &self.load_error {
                    ui.add_space(4.0);
                    ui.label(RichText::new(err).font(plain(SMALL)).color(RED));
                }
                if self.over_cap > 0 {
                    ui.label(RichText::new(format!("{} machines past cap omitted", self.over_cap)).font(plain(SMALL)).color(AMBER));
                }
                for warn in &self.warnings {
                    ui.label(RichText::new(warn).font(plain(SMALL)).color(AMBER));
                }
                ui.separator();

                // Machine rows (virtualized via show_rows; reuses scratch Vec for zero allocations)
                self.shown_scratch.clear();
                self.shown_scratch.extend_from_slice(self.core.shown());
                let row_h = 42.0;
                let reveal_rank = self.core.dirty.reveal.then(|| self.core.rank_of(self.core.selected)).flatten();
                self.core.dirty.reveal = false;

                let mut scroll = ScrollArea::vertical().auto_shrink([false, false]);
                if let Some(rank) = reveal_rank {
                    scroll = scroll.vertical_scroll_offset((rank as f32 * row_h - 120.0).max(0.0));
                }
                if self.row_cache.len() < self.fleet.len() {
                    self.row_cache.resize_with(self.fleet.len(), || None);
                }
                let ver = self.scene.version;
                scroll.show_rows(ui, row_h, self.shown_scratch.len(), |ui, range| {
                    for &slot in &self.shown_scratch[range] {
                        let idx = slot as usize;
                        let Some(m) = self.fleet.get(idx) else { continue };
                        let selected = self.core.selected == slot;
                        let hovered = self.core.hover == slot;
                        let ticked = self.core.ticked.get(slot);

                        let (rect, resp) = ui.allocate_exact_size(vec2(ui.available_width(), row_h - 2.0), Sense::click());
                        resp.widget_info(|| egui::WidgetInfo::selected(egui::Role::ListItem, ui.is_enabled(), selected, &m.name));
                        let fill = if selected { SELECT } else if hovered || resp.hovered() { RAISED } else { Color32::TRANSPARENT };
                        ui.painter().rect_filled(rect, 6.0, fill);
                        if selected {
                            ui.painter().rect_stroke(rect, 6.0, Stroke::new(1.0, ROUTE), egui::StrokeKind::Inside);
                        }
                        focus_ring(ui, &resp, rect);

                        // Tick checkbox on left
                        let check_rect = Rect::from_center_size(pos2(rect.left() + 14.0, rect.center().y), vec2(14.0, 14.0));
                        ui.painter().rect_stroke(check_rect, 3.0, Stroke::new(1.2, if ticked { ROUTE } else { DIM }), egui::StrokeKind::Inside);
                        if ticked {
                            ui.painter().rect_filled(check_rect.shrink(3.0), 1.5, ROUTE);
                        }
                        let check_resp = ui.interact(check_rect.expand(4.0), ui.scope_id().with(("tick", slot)), Sense::click());
                        check_resp.widget_info(|| egui::WidgetInfo::selected(egui::Role::CheckBox, ui.is_enabled(), ticked, format!("Select {}", m.name)));
                        focus_ring(ui, &check_resp, check_rect.expand(2.0));
                        if check_resp.clicked() {
                            self.core.apply(Op::Tick(slot));
                        } else if resp.clicked() {
                            self.core.apply(Op::Select(slot));
                        }
                        if resp.hovered() || check_resp.hovered() {
                            row_hovered = true;
                            self.core.apply(Op::Hover(slot));
                        }

                        beacon(ui.painter(), pos2(rect.left() + 34.0, rect.center().y), m.lamp());

                        let width_px = rect.width().round() as u32;
                        let rate_color = if m.rate().is_some() { CYAN } else { DIM };
                        let (rate_g, name_g, sub_g) = match &self.row_cache[idx] {
                            Some(rc) if rc.ver == ver && rc.width_px == width_px => (Arc::clone(&rc.rate), Arc::clone(&rc.name), Arc::clone(&rc.sub)),
                            _ => {
                                let p = ui.painter();
                                let rg = p.layout_no_wrap(m.rate_str.clone(), mono(SMALL), rate_color);
                                let name_w = (rect.width() - 56.0 - rg.size().x - 10.0).max(20.0);
                                let mut nj = egui::text::LayoutJob::simple_singleline(m.name.clone(), bold(BODY), TEXT);
                                nj.wrap = egui::text::TextWrapping::truncate_at_width(name_w);
                                let ng = p.layout_job(nj);
                                let mut sj = egui::text::LayoutJob::simple_singleline(m.sub.clone(), plain(SMALL), DIM);
                                sj.wrap = egui::text::TextWrapping::truncate_at_width((rect.width() - 56.0).max(20.0));
                                let sg = p.layout_job(sj);
                                self.row_cache[idx] = Some(RowGalleys { ver, width_px, rate: Arc::clone(&rg), name: Arc::clone(&ng), sub: Arc::clone(&sg) });
                                (rg, ng, sg)
                            }
                        };
                        let p = ui.painter();
                        p.galley(pos2(rect.right() - 8.0 - rate_g.size().x, rect.top() + 13.0 - rate_g.size().y * 0.5), rate_g, rate_color);
                        p.galley(pos2(rect.left() + 48.0, rect.top() + 13.0 - name_g.size().y * 0.5), name_g, TEXT);
                        p.galley(pos2(rect.left() + 48.0, rect.top() + 29.0 - sub_g.size().y * 0.5), sub_g, DIM);
                    }
                });
            });
        (resp.response.rect.width(), row_hovered)
    }

    fn draw_detail_panel(&mut self, ui: &mut Ui) -> f32 {
        if !self.core.is_open(Panel::Detail) || self.core.selected == NONE {
            return 0.0;
        }
        let slot = self.core.selected as usize;
        if slot >= self.fleet.len() {
            return 0.0;
        }
        // Borrow `&self.fleet[slot]` without cloning `Machine` every frame; defer mutations cleanly.
        let mut do_clone = false;
        let mut do_rename = false;
        let mut do_artifacts = false;
        let mut do_timeline = false;
        let mut do_desktop = false;
        let resp = egui::Panel::right("flight_detail")
            .resizable(true)
            .default_size(340.0)
            .min_size(280.0)
            .max_size(480.0)
            .frame(Frame::new().fill(PANEL.gamma_multiply(0.93)).inner_margin(Margin::same(12)).stroke(Stroke::new(1.0, SEAM)))
            .show(ui, |ui| {
                let m = &self.fleet[slot];
                // Header (close button placed first on right so long names never push it off-screen)
                ui.horizontal(|ui| {
                    let (r, _) = ui.allocate_exact_size(vec2(14.0, 14.0), Sense::hover());
                    beacon(ui.painter(), r.center(), m.lamp());
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if icon_button(ui, Icon::X, "Deselect (Esc)", false).clicked() {
                            self.core.apply(Op::Deselect);
                        }
                        ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                            ui.add(egui::Label::new(RichText::new(&m.name).font(bold(TITLE)).color(TEXT)).truncate());
                        });
                    });
                });
                ui.label(RichText::new(format!("{} · {} · {}", m.item.id, m.hub, m.item.machine)).font(mono(SMALL)).color(DIM));
                if let Some(repo) = &m.item.repo {
                    let branch = m.item.branch.as_deref().unwrap_or("");
                    let label = if branch.is_empty() { repo.clone() } else { format!("{repo} ({branch})") };
                    ui.label(RichText::new(label).font(plain(SMALL)).color(DIM));
                }
                ui.add_space(6.0);

                // Actions always apply to this selected machine, never to unrelated ticked rows.
                ui.horizontal_wrapped(|ui| {
                    let mut actions = [Action::Pull; 7];
                    let mut an = 3usize;
                    actions[0] = Action::Pull;
                    actions[1] = Action::Check;
                    actions[2] = Action::Update;
                    if self.meta.pause {
                        actions[an] = Action::Pause;
                        an += 1;
                    }
                    if self.meta.resume {
                        actions[an] = Action::Resume;
                        an += 1;
                    }
                    if self.meta.recover {
                        actions[an] = Action::Recover;
                        an += 1;
                    }
                    actions[an] = Action::Release;
                    an += 1;
                    for &action in &actions[..an] {
                        let btn = if action == Action::Release {
                            Button::ghost(RichText::new(action.name()).color(RED)).size(Size::XSmall)
                        } else {
                            Button::new(action.name()).size(Size::XSmall)
                        };
                        if ui.add(btn).clicked() {
                            self.core.apply(Op::AskSelected(action));
                        }
                    }
                    if ui.add(Button::primary("Terminal").size(Size::XSmall)).clicked() && !self.core.is_open(Panel::Dock) {
                        self.core.apply(Op::Open(Panel::Dock));
                    }
                    if m.is_up() && ui.add(Button::ghost("Desktop").size(Size::XSmall)).clicked() {
                        do_desktop = true;
                    }
                    if ui.add(Button::ghost("Clone").size(Size::XSmall)).clicked() {
                        do_clone = true;
                    }
                    if self.meta.rename && ui.add(Button::ghost("Rename").size(Size::XSmall)).clicked() {
                        do_rename = true;
                    }
                    if ui.add(Button::ghost("Artifacts").size(Size::XSmall)).clicked() {
                        do_artifacts = true;
                    }
                    if ui.add(Button::ghost("Timeline").size(Size::XSmall)).clicked() {
                        do_timeline = true;
                    }
                });
                ui.separator();

                ScrollArea::vertical().auto_shrink([false, false]).show(ui, |ui| {
                    // Gauntlet run stats
                    if let Some(run) = &m.run {
                        section_heading(ui, "GAUNTLET");
                        ui.horizontal(|ui| {
                            let rate = match run.rate() {
                                Some(r) => data::count(Some(r)),
                                None => NA.to_owned(),
                            };
                            ui.label(RichText::new(rate).font(bold(FIGURE)).color(CYAN));
                            ui.label(RichText::new("tok/s").font(plain(SMALL)).color(DIM));
                        });
                        kv_row(ui, "Reviews", &format!("{} ({} ok, {} fail, {} active)", data::grouped(Some(run.reviews)), data::grouped(Some(run.ok)), data::grouped(Some(run.failed)), data::grouped(Some(run.in_flight))));
                        kv_row(ui, "Tokens", &data::count(Some(run.tokens)));
                        if run.lines_added.is_some() || run.lines_removed.is_some() {
                            kv_row(ui, "Diff", &format!("+{} / -{}", data::grouped(run.lines_added), data::grouped(run.lines_removed)));
                        }
                        if !run.by_agent.is_empty() {
                            ui.add_space(4.0);
                            for (agent, stats) in &run.by_agent {
                                kv_row(ui, agent, &format!("{} rev · {} tok", data::grouped(Some(stats.reviews)), data::count(Some(stats.tokens))));
                            }
                        }
                        ui.add_space(8.0);
                    } else if let Some(fault) = &m.fault {
                        section_heading(ui, "GAUNTLET");
                        ui.label(RichText::new(fault).font(plain(SMALL)).color(RED));
                        ui.add_space(8.0);
                    }

                    // Live machine telemetry (/ws/stats)
                    section_heading(ui, "TELEMETRY");
                    if let Some(down) = &self.stats.down {
                        ui.label(RichText::new(down).font(plain(SMALL)).color(AMBER));
                    }
                    if let Some(info) = &self.stats.info {
                        kv_row(ui, "Host", &format!("{} ({} vCPU)", info.hostname, info.cpus as u32));
                        if let Some(os) = &info.os {
                            kv_row(ui, "OS", os);
                        }
                    }
                    if let Some(met) = &self.stats.metrics {
                        kv_row(ui, "CPU", &data::percent(met.cpu_pct));
                        kv_row(ui, "IOwait", &data::percent(met.iowait_pct));
                        let mem = match (met.mem_used_kib, met.mem_total_kib) {
                            (Some(u), Some(t)) if t > 0.0 => format!("{} / {} ({:.0}%)", data::bytes(Some(u), 1), data::bytes(Some(t), 1), (u / t * 100.0).clamp(0.0, 100.0)),
                            _ => NA.to_owned(),
                        };
                        kv_row(ui, "Memory", &mem);
                        if met.gpu_pct.is_some() || met.gpu_temperature_c.is_some() {
                            let temp = met.gpu_temperature_c.map_or_else(|| NA.to_owned(), |t| format!("{t:.0}°C"));
                            kv_row(ui, "GPU", &format!("{} · {temp}", data::percent(met.gpu_pct)));
                        }
                        kv_row(ui, "Uptime", &data::duration(met.uptime_s));
                        kv_row(ui, "Net", &format!("↓ {}/s · ↑ {}/s", data::bytes(met.net_rx_bps, 0), data::bytes(met.net_tx_bps, 0)));
                        kv_row(ui, "Disk", &format!("R {}/s · W {}/s", data::bytes(met.disk_read_bps, 0), data::bytes(met.disk_write_bps, 0)));
                        for fs in &met.fs {
                            let pct = if fs.size_kib > 0.0 { format!("{:.0}%", (fs.used_kib / fs.size_kib * 100.0).clamp(0.0, 100.0)) } else { NA.to_owned() };
                            kv_row(ui, &fs.mount, &format!("{} / {} ({pct})", data::bytes(Some(fs.used_kib), 1), data::bytes(Some(fs.size_kib), 1)));
                        }
                        if !met.top.is_empty() {
                            ui.add_space(4.0);
                            ui.label(RichText::new("Top processes").font(bold(SMALL)).color(DIM));
                            for p in met.top.iter().take(5) {
                                ui.horizontal(|ui| {
                                    ui.label(RichText::new(format!("{} ({:.0})", p.comm, p.pid)).font(plain(SMALL)).color(DIM));
                                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                        if p.pid >= 2.0
                                            && p.pid <= 4_194_304.0
                                            && ui.add(Button::ghost(RichText::new("Kill").color(RED)).size(Size::XSmall)).clicked()
                                        {
                                            self.dialogs.kill_proc = Some((m.item.id.clone(), p.pid as u32, p.comm.clone(), p.started));
                                        }
                                        ui.label(RichText::new(format!("{:.1}%", p.cpu)).font(mono(SMALL)).color(TEXT));
                                    });
                                });
                            }
                        }
                    } else if self.stats.down.is_none() {
                        ui.label(RichText::new(if m.is_up() { "Waiting for sample…" } else { "Machine not running" }).font(plain(SMALL)).color(DIM));
                    }

                    // Paseo daemon forward (only for paseo profile sessions)
                    if m.is_up() && m.item.profile == "paseo" {
                        ui.add_space(8.0);
                        section_heading(ui, "PASEO");
                        match self.paseo.get(&m.item.id) {
                            None => {
                                if ui.add(Button::ghost("Check Paseo").size(Size::XSmall)).clicked() {
                                    self.net.fetch_paseo(m.item.id.clone());
                                }
                            }
                            Some(Err(e)) => {
                                ui.label(RichText::new(e).font(plain(SMALL)).color(RED));
                            }
                            Some(Ok(st)) => {
                                if let Some(err) = &st.error {
                                    ui.label(RichText::new(err).font(plain(SMALL)).color(DIM));
                                } else {
                                    if let Some(v) = &st.version {
                                        kv_row(ui, "Version", v);
                                    }
                                    if let Some(port) = st.local_port {
                                        let url = format!("http://127.0.0.1:{port}");
                                        ui.horizontal(|ui| {
                                            ui.hyperlink_to(RichText::new(&url).font(mono(SMALL)).color(CYAN), &url);
                                            if ui.add(Button::ghost(RichText::new("Stop").color(RED)).size(Size::XSmall)).clicked() {
                                                self.net.stop_paseo(m.item.id.clone());
                                            }
                                        });
                                    } else if ui.add(Button::ghost("Start forward").size(Size::XSmall)).clicked() {
                                        self.net.start_paseo(m.item.id.clone());
                                    }
                                }
                            }
                        }
                    }

                    // Grok usage
                    if self.meta.usage && m.item.backend == "grok" {
                        ui.add_space(8.0);
                        section_heading(ui, "GROK USAGE");
                        if ui.add(Button::ghost("Load usage").size(Size::XSmall)).clicked() {
                            self.net.fetch_usage(m.item.id.clone());
                        }
                        if let Some(res) = self.usage.get(&m.item.id) {
                            match res {
                                Ok(v) => {
                                    ui.label(RichText::new(serde_json::to_string_pretty(v).unwrap_or_default()).font(mono(11.0)).color(DIM));
                                }
                                Err(e) => {
                                    ui.label(RichText::new(e).font(plain(SMALL)).color(RED));
                                }
                            }
                        }
                    }

                    // Probe cards
                    if let Some(res) = self.cards.get(&m.item.id) {
                        ui.add_space(8.0);
                        match res {
                            Ok(cards) => {
                                for card in cards {
                                    match card {
                                        Card::Kv { title, rows } => {
                                            section_heading(ui, title);
                                            for (k, v) in rows {
                                                kv_row(ui, k, v);
                                            }
                                        }
                                        Card::Lines { title, lines } => {
                                            section_heading(ui, title);
                                            for line in lines.iter().take(12) {
                                                ui.label(RichText::new(line).font(mono(SMALL)).color(DIM));
                                            }
                                        }
                                        Card::Progress { title, done, total, label } => {
                                            section_heading(ui, title);
                                            let frac = if *total > 0.0 { (*done / *total).clamp(0.0, 1.0) as f32 } else { 0.0 };
                                            ui.add(egui::ProgressBar::new(frac).text(label));
                                        }
                                    }
                                    ui.add_space(6.0);
                                }
                            }
                            Err(e) => {
                                section_heading(ui, "PROBE");
                                ui.label(RichText::new(e).font(plain(SMALL)).color(RED));
                            }
                        }
                    }
                });
            });
        if let Some(m) = self.fleet.get(slot) {
            if do_clone {
                self.dialogs.launch.clone_from(m, &self.meta, &mut self.core);
            }
            if do_rename {
                self.dialogs.rename = Some((m.item.id.clone(), m.name.clone(), m.name.clone()));
            }
            if do_artifacts {
                self.core.apply(Op::Open(Panel::Artifacts));
                self.dialogs.artifacts.session_id = m.item.id.clone();
                self.dialogs.artifacts.session_name = m.name.clone();
                self.dialogs.artifacts.list = None;
                self.dialogs.artifacts.preview_path = None;
                self.dialogs.artifacts.preview = None;
                self.net.fetch_artifacts_list(m.item.id.clone());
            }
            if do_timeline {
                self.core.apply(Op::Open(Panel::Timeline));
                self.dialogs.timeline.session_id = m.item.id.clone();
                self.dialogs.timeline.session_name = m.name.clone();
                self.dialogs.timeline.items = None;
                self.net.fetch_timeline(m.item.id.clone());
            }
            if do_desktop
                && let Some(w) = web_sys::window()
            {
                let _ = w.open_with_url_and_target(&format!("/#{}", m.item.id), "_blank");
            }
        }
        resp.response.rect.width()
    }

    fn draw_dock(&mut self, ui: &mut Ui) -> f32 {
        if !self.core.is_open(Panel::Dock) {
            self.term.focused = false;
            return 0.0;
        }
        let mut kind_changed = false;
        let resp = egui::Panel::bottom("flight_dock")
            .resizable(true)
            .default_size(260.0)
            .min_size(140.0)
            .max_size(520.0)
            .frame(Frame::new().fill(PANEL.gamma_multiply(0.96)).inner_margin(Margin::same(8)).stroke(Stroke::new(1.0, SEAM)))
            .show(ui, |ui| {
                ui.horizontal(|ui| {
                    let target = self.selected_machine().map(|m| (m.item.id.clone(), m.name.clone()));
                    let title = target.as_ref().map_or("No machine selected", |(_, n)| n.as_str());
                    ui.label(RichText::new(title).font(bold(BODY)).color(TEXT));
                    ui.separator();

                    for kind in TermKind::ALL {
                        if choice(ui, kind.label(), self.term_kind == kind, "").clicked() && self.term_kind != kind {
                            self.term_kind = kind;
                            kind_changed = true;
                        }
                    }

                    ui.separator();
                    let status_color = match self.term.status {
                        TermStatus::Open => GREEN,
                        TermStatus::Connecting => AMBER,
                        TermStatus::Error(_) => RED,
                        _ => DIM,
                    };
                    ui.label(RichText::new(self.term.status.label()).font(mono(SMALL)).color(status_color));

                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if icon_button(ui, Icon::X, "Close dock", false).clicked() {
                            self.core.apply(Op::Toggle(Panel::Dock));
                        }
                        if let Some((id, _)) = target
                            && icon_button(ui, Icon::RefreshCw, "Reconnect terminal", false).clicked()
                        {
                            self.connect_terminal(&id, self.term_kind);
                        }
                    });
                });
                ui.add_space(4.0);

                let interactive = matches!(self.term.status, TermStatus::Open);
                let (resized, paste_out) = self.term.paint(ui, &mut self.core, interactive);
                if let Some((cols, rows)) = resized {
                    self.net.send_term_resize(cols, rows);
                }
                if !paste_out.is_empty() {
                    self.net.send_term_keys(&paste_out);
                }
            });
        if kind_changed {
            self.sync_terminal();
        }
        resp.response.rect.height()
    }

    fn paint_background(&mut self, ctx: &egui::Context, pixels: [f32; 2], scene_dirty: bool) -> Lens {
        let full = ctx.content_rect();
        let lens = self.scene.lens();
        let draw = scene_dirty.then(|| {
            let geometry = (self.scene.version != self.last_uploaded_version).then(|| {
                self.last_uploaded_version = self.scene.version;
                (self.scene.version, self.scene.segments.clone(), self.scene.flyers.clone())
            });
            self.scene_rendered_once = true;
            self.last_pixels = pixels;
            let n = self.fleet.len().min(crate::core::MAX);
            gpu::SceneDraw {
                globals: self.scene.globals(&lens, self.core.time, pixels),
                poses: self.scene.poses[..n].to_vec(),
                wires: self.scene.wires(&lens),
                geometry,
                // When camera is on -x side (sin(yaw) < 0, lens.right[2] > 0), lane 0 is nearest.
                reversed: lens.right[2] > 0.0,
            }
        });
        ctx.layer_painter(egui::LayerId::background()).add(
            eframe::egui_wgpu::Callback::new_paint_callback(full, gpu::Paint(Arc::new(Mutex::new(gpu::Frame { draw })))),
        );
        lens
    }

    fn draw_airspace(&mut self, ui: &mut Ui, free: Free, lens: &Lens, scene_dirty: bool) -> bool {
        let full = ui.ctx().content_rect();
        let size = [full.width().max(1.0), full.height().max(1.0)];
        let mut airspace_hovered = false;

        egui::CentralPanel::default()
            .frame(Frame::NONE)
            .show(ui, |ui| {
                // Floating time scrubber interacts BEFORE the airspace click/drag surface so clicks don't pass through.
                let scrubber_hovered = self.draw_scrubber(ui, free);

                let (_rect, response) = ui.allocate_exact_size(ui.available_size(), Sense::click_and_drag());

                // Pointer interactions on the 3D airspace
                if !scrubber_hovered && let Some(pos) = response.hover_pos() {
                    airspace_hovered = true;
                    let cx = ((pos.x / size[0]) * PICK_W as f32).clamp(0.0, (PICK_W - 1) as f32) as u16;
                    let cy = ((pos.y / size[1]) * PICK_H as f32).clamp(0.0, (PICK_H - 1) as f32) as u16;
                    self.core.apply(Op::Point(cx, cy));
                }
                if response.clicked() {
                    if self.core.hover != NONE {
                        self.core.apply(Op::Select(self.core.hover));
                        self.core.dirty.reveal = true;
                    } else {
                        self.core.apply(Op::Deselect);
                    }
                }
                if response.double_clicked() {
                    self.core.apply(Op::View(self.core.view));
                }
                if response.dragged() {
                    let delta = response.drag_delta();
                    let shift = ui.input(|i| i.modifiers.shift);
                    if response.dragged_by(egui::PointerButton::Secondary) || shift {
                        let scale = self.scene.cam.dist * 0.0018;
                        let dx = -delta.x * scale * lens.right[0] + delta.y * scale * lens.right[2];
                        let dz = -delta.x * scale * lens.right[2] - delta.y * scale * lens.right[0];
                        self.core.apply(Op::Pan(dx, dz));
                    } else {
                        self.core.apply(Op::Orbit(-delta.x * 0.007, delta.y * 0.006));
                    }
                }
                if response.hovered() && !scrubber_hovered {
                    let scroll = ui.input(|i| i.smooth_scroll_delta.y);
                    if scroll.abs() > 0.5 {
                        self.core.apply(Op::Zoom(scroll * 0.002));
                    }
                }

                // 2D projected labels & hover-grid index (skip 5,760-cell re-index during replay/drag)
                self.draw_scene_overlays(ui, lens, free);
                if scene_dirty {
                    self.pick_stale = true;
                }
                if self.pick_stale && !self.core.playing && !response.dragged() {
                    self.scene.index(&mut self.core, lens, &self.overlay_boxes);
                    self.pick_stale = false;
                }
            });
        airspace_hovered
    }

    fn draw_scene_overlays(&mut self, ui: &Ui, lens: &Lens, free: Free) {
        let p = ui.painter();
        let half = self.scene.layout.width / 2.0 + self.scene.layout.spacing.max(0.6);
        let far = if lens.right[2] >= 0.0 { half } else { -half };

        // Scale ticks (cached galleys keyed by scene top)
        let mut ticks_buf = [(0.0f32, 0.0f32); 10];
        let mut tick_n = 0usize;
        for t in self.scene.ticks() {
            if tick_n < ticks_buf.len() {
                ticks_buf[tick_n] = t;
                tick_n += 1;
            }
        }
        let top_key = if tick_n > 0 { ticks_buf[0].0.to_bits() ^ ((tick_n as u32) << 24) } else { 0 };
        if self.tick_cache.0 != top_key {
            self.tick_cache.0 = top_key;
            self.tick_cache.1.clear();
            for &(val, _) in &ticks_buf[..tick_n] {
                self.tick_cache.1.push(p.layout_no_wrap(format!("{} tok/s", data::count(Some(val as f64))), mono(11.0), DIM));
            }
        }
        for (&(_, y), g) in ticks_buf[..tick_n].iter().zip(&self.tick_cache.1) {
            if let Some([x, py]) = lens.project([far, y, -DEPTH])
                && x >= free[0] && x <= free[2] && py >= free[1] && py <= free[3]
            {
                p.galley(pos2(x + 6.0, py - g.size().y * 0.5), Arc::clone(g), DIM);
            }
        }

        // Hub labels (cached galleys keyed by scene version)
        if self.hub_cache.0 != self.scene.version {
            self.hub_cache.0 = self.scene.version;
            self.hub_cache.1.clear();
            for (hub, count, _, _) in &self.scene.layout.hubs {
                self.hub_cache.1.push(p.layout_no_wrap(format!("{hub} ({count})"), mono(11.0), DIM));
            }
        }
        for ((_, _, start, end), g) in self.scene.layout.hubs.iter().zip(&self.hub_cache.1) {
            if let Some([x, y]) = lens.project([(start + end) * 0.5, 0.0, 1.0])
                && x >= free[0] && x <= free[2] && y >= free[1] && y <= free[3]
            {
                p.galley(pos2(x - g.size().x * 0.5, y + 6.0), Arc::clone(g), DIM);
            }
        }

        // Aircraft callout pills (selected + hovered first, then visible machines without overlap)
        self.overlay_placed.clear();
        self.overlay_boxes.clear();
        self.overlay_order.clear();
        if self.core.selected != NONE && self.core.visible.get(self.core.selected) {
            self.overlay_order.push(self.core.selected);
        }
        if self.core.hover != NONE && self.core.hover != self.core.selected && self.core.visible.get(self.core.hover) {
            self.overlay_order.push(self.core.hover);
        }
        for &slot in self.core.shown().iter().take(24) {
            if slot != self.core.selected && slot != self.core.hover {
                self.overlay_order.push(slot);
            }
        }

        if self.callout_cache.len() < self.fleet.len() {
            self.callout_cache.resize(self.fleet.len(), None);
        }
        let ver = self.scene.version;
        for &slot in &self.overlay_order {
            let idx = slot as usize;
            let Some(m) = self.fleet.get(idx) else { continue };
            let Some([x, y]) = lens.project(self.scene.head(slot, self.core.time)) else { continue };
            if x < free[0] + 10.0 || x > free[2] - 10.0 || y < free[1] + 20.0 || y > free[3] - 48.0 {
                continue;
            }
            let rate_opt = self.scene.rate_at(slot, self.core.time);
            // Key by rounded integer rate so smooth replay changes don't reshape identical labels every frame.
            let rate_key = rate_opt.map_or(u32::MAX, |r| r.round().clamp(0.0, (u32::MAX - 1) as f32) as u32);
            let galley = match &self.callout_cache[idx] {
                Some((v, rk, g)) if *v == ver && *rk == rate_key => Arc::clone(g),
                _ => {
                    let rate = rate_opt.map_or_else(|| NA.to_owned(), |r| data::count(Some(f64::from(r))));
                    let g = p.layout_no_wrap(format!("{}  {rate}", m.name), mono(11.0), TEXT);
                    self.callout_cache[idx] = Some((ver, rate_key, Arc::clone(&g)));
                    g
                }
            };
            let box_rect = Rect::from_center_size(pos2(x, y - 18.0), galley.size() + vec2(14.0, 6.0));
            let priority = slot == self.core.selected || slot == self.core.hover;
            if !priority && self.overlay_placed.iter().any(|r| r.expand(3.0).intersects(box_rect)) {
                continue;
            }
            self.overlay_placed.push(box_rect);
            self.overlay_boxes.push((slot, [box_rect.left(), box_rect.top(), box_rect.right(), box_rect.bottom()]));
            let bg = if slot == self.core.selected { SELECT.gamma_multiply(0.95) } else { PANEL.gamma_multiply(0.82) };
            let border = if slot == self.core.selected { ROUTE } else if slot == self.core.hover { CYAN } else { lamp(m.lamp()).gamma_multiply(0.6) };
            p.rect_filled(box_rect, 4.0, bg);
            p.rect_stroke(box_rect, 4.0, Stroke::new(1.0, border), egui::StrokeKind::Inside);
            p.galley(box_rect.min + vec2(7.0, 3.0), galley, TEXT);
        }
    }

    fn draw_scrubber(&mut self, ui: &mut Ui, free: Free) -> bool {
        let width = (free[2] - free[0] - 16.0).clamp(0.0, 420.0);
        if width < 140.0 {
            return false;
        }
        let center_x = (free[0] + free[2]) * 0.5;
        let bar_rect = Rect::from_center_size(pos2(center_x, free[3] - 28.0), vec2(width, 34.0));
        let bg_resp = ui.interact(bar_rect, ui.scope_id().with("scrubber_bg"), Sense::click_and_drag());
        ui.painter().rect_filled(bar_rect, 8.0, PANEL.gamma_multiply(0.88));
        ui.painter().rect_stroke(bar_rect, 8.0, Stroke::new(1.0, SEAM), egui::StrokeKind::Inside);

        let inner = bar_rect.shrink2(vec2(8.0, 2.0));
        ui.scope_builder(egui::UiBuilder::new().max_rect(inner), |ui| {
            ui.horizontal_centered(|ui| {
                let icon = if self.core.playing { Icon::Pause } else { Icon::Play };
                if icon_button(ui, icon, if self.core.playing { "Pause replay (Space)" } else { "Play 6h replay (Space)" }, self.core.playing).clicked() {
                    self.core.apply(Op::Play);
                }
                let mut t = self.core.time;
                let slider = ui.add(egui::Slider::new(&mut t, 0.0..=1.0).show_value(false));
                if slider.changed() {
                    self.core.apply(Op::Scrub(t));
                }
                let label = if self.core.time >= 0.995 {
                    "Now".to_owned()
                } else {
                    let mins = ((1.0 - self.core.time) * 360.0).round() as u32;
                    format!("-{}h {:02}m", mins / 60, mins % 60)
                };
                ui.label(RichText::new(label).font(mono(SMALL)).color(if self.core.time >= 0.995 { GREEN } else { AMBER }));
            });
        });
        bg_resp.hovered() || ui.rect_contains_pointer(bar_rect)
    }

    fn draw_speed_window(&mut self, ctx: &egui::Context) {
        if !self.core.is_open(Panel::Speed) {
            return;
        }
        let mut open = true;
        let bounds = Rect::from_min_max(pos2(0.0, 48.0), ctx.content_rect().max);
        egui::Window::new("Speed & Budget Lab")
            .open(&mut open)
            .resizable(true)
            .default_pos(pos2(320.0, 64.0))
            .default_width(360.0)
            .constrain_to(bounds)
            .show(ctx, |ui| {
                ui.horizontal(|ui| {
                    ui.label(RichText::new(format!("Renderer: {}", self.backend)).font(mono(SMALL)).color(CYAN));
                    ui.separator();
                    ui.label(RichText::new(format!("UI: {:.2} ms · Frame: {:.1} ms", self.last_ui_ms, self.last_dt_ms)).font(mono(SMALL)).color(DIM));
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if ui.add(Button::primary("Run benchmark").size(Size::XSmall)).clicked() {
                            let mut core = full_fleet();
                            self.bench = CASES.iter().map(|c| (c.name, time(c, &mut core, now_ms, 8, 1 << 11))).collect();
                        }
                    });
                });
                ui.label(RichText::new(format!("Core::apply budget: < {BUDGET_NS:.0} ns at 512 machines")).font(plain(SMALL)).color(DIM));
                ui.separator();
                if self.bench.is_empty() {
                    ui.label(RichText::new("Click 'Run benchmark' to measure all 21 interactions in WebAssembly.").font(plain(SMALL)).color(DIM));
                } else {
                    ScrollArea::vertical().max_height(320.0).show(ui, |ui| {
                        for &(name, ns) in &self.bench {
                            ui.horizontal(|ui| {
                                ui.label(RichText::new(name).font(plain(SMALL)).color(TEXT));
                                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                    let col = if ns < BUDGET_NS { GREEN } else { RED };
                                    ui.label(RichText::new(format!("{ns:>5.1} ns")).font(mono(SMALL)).color(col));
                                });
                            });
                        }
                    });
                }
            });
        if !open {
            self.core.apply(Op::Toggle(Panel::Speed));
        }
    }

    fn draw_palette(&mut self, ctx: &egui::Context, now_s: f64) {
        let mut open = self.core.is_open(Panel::Palette);
        if !open {
            // Always invoke CommandDialog::show when closed so fastframe resets its open memory & restores focus.
            let _ = CommandDialog::new(&mut open).show(ctx, Command::new("flight_cmd"));
            return;
        }
        let mut views: Vec<View> = Vec::new();
        let mut view_group = CommandGroup::new("Views");
        for v in View::ALL {
            views.push(v);
            view_group = view_group.item(CommandItem::new(v.name()).checked(self.core.view == v));
        }
        let mut panels: Vec<Option<Panel>> = Vec::new();
        let mut panel_group = CommandGroup::new("Panels & Controls");
        for (p, label) in [
            (Panel::Fleet, "Toggle Fleet list"),
            (Panel::Detail, "Toggle Machine detail"),
            (Panel::Dock, "Toggle Terminal dock"),
            (Panel::Speed, "Toggle Speed & Budget lab"),
            (Panel::Motion, "Toggle Motion"),
        ] {
            panels.push(Some(p));
            panel_group = panel_group.item(CommandItem::new(label).checked(self.core.is_open(p)));
        }
        panels.push(None);
        panel_group = panel_group.item(CommandItem::new("Refresh fleet"));

        let mut tools_group = CommandGroup::new("Tools");
        let tool_items = [
            "Launch machine",
            "Fleet resources",
            "Provisioning queue",
            "Preflight & Recover",
            "Profile scripts",
            "Server logs",
            "Metric history",
            "Nomad catalog",
            "Activity feed",
            "Prune old sessions",
        ];
        for t in tool_items {
            tools_group = tools_group.item(CommandItem::new(t));
        }

        let mut fleet_group = CommandGroup::new("Machines");
        for m in &self.fleet {
            fleet_group = fleet_group.item(CommandItem::new(format!("{} — {}", m.name, m.hub)).keywords([m.item.id.clone(), m.item.profile.clone()]));
        }

        let cmd = Command::new("flight_cmd")
            .placeholder("Jump to machine, view, panel or tool…")
            .group(view_group)
            .group(panel_group)
            .group(tools_group)
            .group(fleet_group);

        if let Some(resp) = CommandDialog::new(&mut open).width(460.0).show(ctx, cmd)
            && let Some(idx) = resp.confirmed
        {
            match idx.group {
                0 => {
                    if let Some(&v) = views.get(idx.item) {
                        self.core.apply(Op::View(v));
                    }
                }
                1 => match panels.get(idx.item).copied().flatten() {
                    Some(p) => self.core.apply(Op::Toggle(p)),
                    None => {
                        self.fetch_sessions_now(now_s);
                        self.fetch_gauntlet_now(now_s);
                    }
                },
                2 => match idx.item {
                    0 => self.dialogs.launch.open_fresh(&self.meta, &mut self.core),
                    1 => self.core.apply(Op::Open(Panel::Resources)),
                    2 => {
                        self.core.apply(Op::Open(Panel::Queue));
                        self.net.fetch_provisioning();
                    }
                    3 => self.core.apply(Op::Open(Panel::Doctor)),
                    4 => {
                        self.core.apply(Op::Open(Panel::Profiles));
                        self.net.fetch_profiles();
                    }
                    5 => {
                        self.core.apply(Op::Open(Panel::Logs));
                        self.net.fetch_logs(&self.dialogs.logs.query, &self.dialogs.logs.level);
                    }
                    6 if self.meta.metric_history => {
                        self.core.apply(Op::Open(Panel::History));
                        let ids: Vec<String> = self.selected_machine().map(|m| m.item.id.clone()).into_iter().collect();
                        self.net.fetch_history(&self.dialogs.history.range, &self.dialogs.history.metric, &ids);
                    }
                    7 if !self.meta.nomad_jobs.is_empty() => {
                        self.core.apply(Op::Open(Panel::Nomad));
                        if let Some(first) = self.meta.nomad_jobs.first() {
                            if self.dialogs.nomad.selected_job.is_empty() {
                                self.dialogs.nomad.selected_job = first.clone();
                            }
                            self.net.fetch_nomad_status(self.dialogs.nomad.selected_job.clone());
                        }
                    }
                    8 => self.core.apply(Op::Open(Panel::Activity)),
                    9 => self.core.apply(Op::Open(Panel::Prune)),
                    _ => {}
                },
                3 if idx.item < self.fleet.len() => {
                    self.core.apply(Op::Select(idx.item as Slot));
                    self.core.dirty.reveal = true;
                }
                _ => {}
            }
            open = false;
        }
        if !open && self.core.is_open(Panel::Palette) {
            self.core.apply(Op::Toggle(Panel::Palette));
        }
    }

    fn draw_confirm_dialog(&mut self, ctx: &egui::Context) {
        let Some(req) = self.core.asking else { return };
        let names: Vec<&str> = req.on.iter().filter_map(|s| self.fleet.get(s as usize).map(|m| m.name.as_str())).collect();
        let desc = if names.len() <= 3 {
            format!("{} {}? This stops the run and deletes its deploy key.", req.action.name(), names.join(", "))
        } else {
            format!("{} {} machines? This stops their runs and deletes their deploy keys.", req.action.name(), names.len())
        };
        if req.action == Action::Release && req.on.count() == 1 {
            let mut open = true;
            let mut confirm = false;
            let mut cancel = false;
            egui::Window::new(format!("Confirm {}", req.action.name()))
                .open(&mut open)
                .collapsible(false)
                .resizable(false)
                .anchor(Align2::CENTER_CENTER, vec2(0.0, 0.0))
                .show(ctx, |ui| {
                    ui.label(RichText::new(&desc).font(plain(BODY)).color(TEXT));
                    ui.add_space(6.0);
                    ui.checkbox(&mut self.dialogs.force_release, "Force release (--force)");
                    ui.add_space(8.0);
                    ui.horizontal(|ui| {
                        if ui.add(Button::ghost("Cancel").size(Size::Small)).clicked() {
                            cancel = true;
                        }
                        if ui.add(Button::ghost(RichText::new("Release").color(RED)).size(Size::Small)).clicked() {
                            confirm = true;
                        }
                    });
                });
            if confirm {
                self.core.apply(Op::Confirm);
            } else if cancel || !open {
                self.dialogs.force_release = false;
                self.core.apply(Op::Dismiss);
            }
            return;
        }
        let mut open = true;
        let resp = AlertDialog::new("confirm_action")
            .title(format!("Confirm {}", req.action.name()))
            .description(desc)
            .confirm()
            .destructive()
            .ok_text(req.action.name())
            .cancel_text("Cancel")
            .show(ctx, &mut open);
        match resp.action {
            Some(AlertDialogAction::Ok) => self.core.apply(Op::Confirm),
            Some(AlertDialogAction::Cancel) => self.core.apply(Op::Dismiss),
            None if !open => self.core.apply(Op::Dismiss),
            None => {}
        }
    }

    fn draw_toasts(&self, ctx: &egui::Context) {
        if self.toasts.is_empty() {
            return;
        }
        let screen = ctx.content_rect();
        let wrap_w = (screen.width() - 56.0).clamp(160.0, 396.0);
        let painter = ctx.layer_painter(egui::LayerId::new(egui::Order::Foreground, egui::Id::unique("toasts")));
        let mut y = screen.bottom() - 18.0;
        for toast in self.toasts.iter().rev() {
            let galley = painter.layout(toast.message.clone(), plain(SMALL), TEXT, wrap_w);
            let w = (galley.size().x + 24.0).min(wrap_w + 24.0);
            let h = galley.size().y + 14.0;
            let rect = Rect::from_min_size(pos2(screen.right() - w - 16.0, y - h), vec2(w, h));
            painter.rect_filled(rect, 6.0, PANEL);
            painter.rect_stroke(rect, 6.0, Stroke::new(1.0, if toast.ok { GREEN } else { RED }), egui::StrokeKind::Inside);
            painter.galley(rect.min + vec2(12.0, 7.0), galley, TEXT);
            y -= h + 8.0;
        }
    }
}

impl eframe::App for FlightApp {
    fn ui(&mut self, ui: &mut Ui, _frame: &mut eframe::Frame) {
        let ui_t0 = now_ms();
        let ctx = ui.ctx().clone();
        let (now_s, dt) = ctx.input(|i| (i.time, i.stable_dt.clamp(0.001, 0.1)));
        self.last_dt_ms = dt * 1000.0;

        // Flush any deferred selection I/O from the previous click frame before handling new input.
        self.flush_deferred_io();
        self.handle_events(now_s);
        self.handle_shortcuts(&ctx);

        // Seed and tick periodic polls (paused when unauthorized).
        if self.unauthorized.is_none() {
            let next_s = *self.next_sessions.get_or_insert(now_s + SESSIONS_POLL_S);
            if now_s >= next_s {
                self.fetch_sessions_now(now_s);
            }
            let next_g = *self.next_gauntlet.get_or_insert(now_s + GAUNTLET_POLL_S);
            if now_s >= next_g {
                self.fetch_gauntlet_now(now_s);
            }
            if self.core.is_open(Panel::Queue) || self.dialogs.pending_copies() > 0 {
                let next_q = *self.next_queue.get_or_insert(now_s + QUEUE_POLL_S);
                if now_s >= next_q {
                    self.next_queue = Some(now_s + QUEUE_POLL_S);
                    self.net.fetch_provisioning();
                }
            }
        }

        // Advance replay clock
        if self.core.playing {
            let next = (self.core.time + dt / REPLAY_DURATION_S).min(1.0);
            self.core.time = next;
            if next >= 1.0 {
                self.core.playing = false;
            }
        }

        self.flush_core(now_s);

        let full = ctx.content_rect();
        let size = [full.width().max(1.0), full.height().max(1.0)];
        let pixels = [size[0] * ctx.pixels_per_point(), size[1] * ctx.pixels_per_point()];

        // Fit camera -> step scene -> paint 3D scene FIRST on LayerId::background() so panels always render on top.
        self.scene.fit(&mut self.core, size, self.last_free);
        let motion = self.core.is_open(Panel::Motion);
        let mut moving = self.scene.step(&self.core, self.last_free, dt, motion);
        let scene_dirty = moving
            || !self.scene_rendered_once
            || self.scene.version != self.last_uploaded_version
            || pixels != self.last_pixels
            || self.core.playing;
        let lens = self.paint_background(&ctx, pixels, scene_dirty);

        // Layout panels and record the exact free airspace rectangle; repaint immediately if it changed.
        self.draw_top_bar(ui, now_s);
        let (left_w, row_hovered) = self.draw_fleet_panel(ui);
        let right_w = self.draw_detail_panel(ui);
        let bottom_h = self.draw_dock(ui);

        let free: Free = [left_w, 48.0, (full.width() - right_w).max(left_w + 80.0), (full.height() - bottom_h).max(120.0)];
        if free != self.last_free {
            self.last_free = free;
            moving = true;
        }

        let airspace_hovered = self.draw_airspace(ui, free, &lens, scene_dirty);
        if !row_hovered && !airspace_hovered && self.core.hover != NONE {
            self.core.apply(Op::Hover(NONE));
        }

        self.dialogs.draw_all(&ctx, &mut self.core, &self.meta, &self.net, &self.fleet, &self.fleet_run);
        self.draw_speed_window(&ctx);
        self.draw_palette(&ctx, now_s);
        self.draw_confirm_dialog(&ctx);
        self.draw_toasts(&ctx);
        self.last_ui_ms = (now_ms() - ui_t0).max(0.0) as f32;

        // Repaint continuously only while animating, replaying, or flushing deferred selection I/O.
        // Schedule timed wakeups for toast expiry and periodic polls (never spin 60fps for static toasts).
        if moving || self.core.playing || self.pending_select_io.is_some() {
            ctx.request_repaint();
        } else {
            let mut wait = f64::INFINITY;
            if let Some(soonest) = self.toasts.iter().map(|t| t.until).reduce(f64::min) {
                wait = wait.min((soonest - now_s).max(0.05));
            }
            if self.unauthorized.is_none() {
                let next_s = self.next_sessions.unwrap_or(now_s + SESSIONS_POLL_S);
                let next_g = self.next_gauntlet.unwrap_or(now_s + GAUNTLET_POLL_S);
                wait = wait.min((next_s - now_s).min(next_g - now_s).max(0.25));
            }
            if wait.is_finite() {
                ctx.request_repaint_after(std::time::Duration::from_secs_f64(wait));
            }
        }
    }
}

fn section_heading(ui: &mut Ui, title: &str) {
    ui.label(RichText::new(title).font(bold(SMALL)).color(IDLE));
    ui.add_space(2.0);
}

fn kv_row(ui: &mut Ui, key: &str, value: &str) {
    let w = ui.available_width().max(80.0);
    let (rect, _) = ui.allocate_exact_size(vec2(w, 18.0), Sense::hover());
    let p = ui.painter();
    let kg = p.layout_no_wrap(key.to_owned(), plain(SMALL), DIM);
    let val_max = (w - kg.size().x - 10.0).max(20.0);
    let mut vj = egui::text::LayoutJob::simple_singleline(value.to_owned(), mono(SMALL), TEXT);
    vj.wrap = egui::text::TextWrapping::truncate_at_width(val_max);
    let vg = p.layout_job(vj);
    let cy = rect.center().y;
    p.galley(pos2(rect.left(), cy - kg.size().y * 0.5), kg, DIM);
    p.galley(pos2(rect.right() - vg.size().x, cy - vg.size().y * 0.5), vg, TEXT);
}

fn clock_hms() -> String {
    let secs = (now_ms().max(0.0) / 1000.0) as u64;
    format!("{:02}:{:02}:{:02}", (secs / 3600) % 24, (secs / 60) % 60, secs % 60)
}
