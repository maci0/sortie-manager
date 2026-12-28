//! The Flight deck interface: connects the interaction [`Core`], the 3D [`Scene`], the wgpu
//! [`Renderer`], the [`Net`] layer and the [`Term`] dock inside an `eframe::App`.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use egui::{Align, Align2, Color32, Frame, Key, KeyboardShortcut, Layout, Margin, Modifiers, Rect, RichText, ScrollArea, Sense, Stroke, Ui, pos2, vec2};
use fastframe_ui::{AlertDialog, AlertDialogAction, Button, Command, CommandDialog, CommandGroup, CommandItem, Icon, Input, Picker, Size, Toggle, button_styles};

use crate::core::{Action, Core, Lamp, NONE, Op, PICK_H, PICK_W, Panel, Query, Slot, Sort, View};
use crate::data::{self, Card, Info, Machine, Meta, Metrics, NA, PaseoStatus, Run, Stat, Usage};
use crate::dialogs::{self, Dialogs};
use crate::gpu::{self, Renderer};
use crate::lab::{BUDGET_NS, CASES, full_fleet, time};
use crate::net::{Event, Net, initial_session_id, now_ms, prefers_reduced_motion, sync_url_hash};
use crate::scene::{DEPTH, Free, Lens, Scene};
use crate::term::{Term, TermKind, TermStatus};
use crate::theme::{self, AMBER, BODY, CYAN, DIM, GREEN, MenuField, NIGHT, PANEL, RAISED, RED, ROUTE, SEAM, SELECT, SMALL, TEXT, TITLE, beacon, bold, choice, figure, focus_ring, icon_button, kv_row, lamp, mono, pick, plain, primary, scroll_in_margin, section_heading, text, tinted};

/// Up to this width a side panel takes the whole of it.
const PHONE: f32 = 560.0;
/// Below this width the fleet list and the machine's panel take turns.
const ONE_PANEL: f32 = 900.0;
const SESSIONS_POLL_S: f64 = 10.0;
const GAUNTLET_POLL_S: f64 = 15.0;
const QUEUE_POLL_S: f64 = 5.0;
const REPLAY_DURATION_S: f32 = 3.5;
const TOAST_TTL_S: f64 = 6.0;

/// The tools the menu and the palette list, in their order.
const TOOLS: [(Panel, &str); 9] = [
    (Panel::Resources, "Fleet resources"),
    (Panel::Queue, "Provisioning queue"),
    (Panel::Doctor, "Preflight & Recover"),
    (Panel::Profiles, "Profile scripts"),
    (Panel::Logs, "Server logs"),
    (Panel::History, "Metric history"),
    (Panel::Nomad, "Nomad catalog"),
    (Panel::Activity, "Activity feed"),
    (Panel::Prune, "Prune old sessions…"),
];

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
    usage: BTreeMap<String, Result<Usage, String>>,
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
    /// Width the actions at the right of the top bar took in the last frame.
    bar_actions: f32,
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
            bar_actions: 400.0,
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
                    let short = data::prefix(&id, 8);
                    self.dialogs.launch.status = Some((format!("Queued launch job {short}"), true));
                    self.core.apply(Op::Close(Panel::Launch));
                    self.core.apply(Op::Open(Panel::Queue));
                    self.net.fetch_provisioning();
                    self.push_toast(format!("Launch queued ({short})"), true, now_s);
                    self.dialogs.activity.push(clock_hms(), format!("Launch queued ({short})"), 0, self.core.is_open(Panel::Activity));
                }
                Event::LaunchSubmitted(Err(e)) => {
                    // The open dialog says it; a toast only once it is closed.
                    if !self.core.is_open(Panel::Launch) {
                        self.push_toast(format!("Launch failed: {e}"), false, now_s);
                    }
                    self.dialogs.launch.status = Some((e, false));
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
        // An open menu has the arrows and Escape to itself.
        if ctx.egui_wants_keyboard_input() || egui::Popup::is_any_open(ctx) || self.core.asking.is_some() || self.core.is_open(Panel::Palette) || self.dialogs.asks(&self.core) {
            return;
        }
        if ctx.input(|i| i.key_pressed(Key::Escape)) && dialogs::close_front(ctx, &mut self.core) {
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

    /// Whether this server has what the tool shows.
    fn offers(&self, panel: Panel) -> bool {
        match panel {
            Panel::History => self.meta.metric_history,
            Panel::Nomad => !self.meta.nomad_jobs.is_empty(),
            _ => true,
        }
    }

    fn open_tool(&mut self, panel: Panel) {
        self.core.apply(Op::Open(panel));
        match panel {
            Panel::Queue => self.net.fetch_provisioning(),
            Panel::Profiles => {
                self.dialogs.profiles.start();
                self.net.fetch_profiles();
            }
            Panel::Logs => self.net.fetch_logs(&self.dialogs.logs.query, &self.dialogs.logs.level),
            // The window asks for the machine it shows.
            Panel::History => self.dialogs.history.of.clear(),
            Panel::Nomad => {
                if self.dialogs.nomad.selected_job.is_empty()
                    && let Some(first) = self.meta.nomad_jobs.first()
                {
                    self.dialogs.nomad.selected_job = first.clone();
                }
                self.net.fetch_nomad_status(self.dialogs.nomad.selected_job.clone());
            }
            _ => {}
        }
    }

    fn draw_top_bar(&mut self, ui: &mut Ui, now_s: f64) {
        egui::Panel::top("flight_top")
            .exact_size(48.0)
            .frame(Frame::new().fill(PANEL).inner_margin(Margin::symmetric(12, 8)).stroke(Stroke::new(1.0, SEAM)))
            .show(ui, |ui| {
                let phone = ui.available_width() <= PHONE;
                ui.horizontal_centered(|ui| {
                    // What the actions leave goes to the name first, then the counters, the views, the rate and the renderer.
                    // On a phone the counters come before the name.
                    let gap = ui.spacing().item_spacing.x;
                    let wide = |s: &str, font| ui.painter().layout_no_wrap(s.to_owned(), font, TEXT).size().x + gap;
                    let line = 6.0 + gap;
                    let mut left = ui.available_width() - self.bar_actions;
                    let mut fits = |w: f32| {
                        let fits = left >= w;
                        left -= if fits { w } else { 0.0 };
                        fits
                    };
                    let title = wide("SORTIE", bold(TITLE));
                    let first = !phone && fits(title);
                    let counted = fits(4.0 * (54.0 + gap) + line);
                    let titled = first || phone && fits(title);
                    let views = fits(View::ALL.iter().map(|v| wide(v.name(), plain(BODY)) + 22.0).sum::<f32>() + line);
                    let rated = views && fits(wide(&self.fleet_rate_str, bold(BODY)) + line);
                    let named = rated && fits(wide(&self.backend_label, plain(SMALL)));

                    if titled {
                        ui.label(RichText::new("SORTIE").font(bold(TITLE)).color(TEXT));
                    }
                    if named {
                        ui.label(RichText::new(&self.backend_label).font(plain(SMALL)).color(CYAN));
                    }
                    if views {
                        if titled {
                            ui.separator();
                        }
                        for view in View::ALL {
                            if choice(ui, view.name(), self.core.view == view, view.hint()).clicked() {
                                self.core.apply(Op::View(view));
                            }
                        }
                    }
                    if counted && titled {
                        ui.separator();
                    }
                    // Fleet state counters (clickable filters).
                    for state in Lamp::ALL.into_iter().filter(|_| counted) {
                        let count = self.core.lamp_count(state);
                        let active = self.core.state == Some(state);
                        let (rect, resp) = ui.allocate_exact_size(vec2(54.0, 28.0), Sense::click());
                        resp.widget_info(|| egui::WidgetInfo::selected(egui::Role::Button, ui.is_enabled(), active, format!("{} {}", count, state.name())));
                        let fill = if active { SELECT } else if resp.hovered() { RAISED } else { Color32::TRANSPARENT };
                        ui.painter().rect_filled(rect, 6.0, fill);
                        focus_ring(ui, &resp, rect);
                        beacon(ui.painter(), pos2(rect.left() + 12.0, rect.center().y), state);
                        text(ui.painter(), pos2(rect.left() + 24.0, rect.center().y), Align2::LEFT_CENTER, count, plain(BODY), if count > 0 { TEXT } else { DIM });
                        if resp.on_hover_text(format!("Filter: {}", state.name())).clicked() {
                            self.core.apply(Op::State(Some(state)));
                        }
                    }

                    if rated {
                        ui.separator();
                        ui.label(RichText::new(&self.fleet_rate_str).font(bold(BODY)).color(CYAN));
                    }

                    let actions = ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        // A phone has these in the menu.
                        let mut leave = !phone && ui.add(tinted("Classic UI", DIM, false).height(26.0)).clicked();
                        let mut refresh = !phone && icon_button(ui, Icon::RefreshCw, "Refresh fleet", false).clicked();
                        if icon_button(ui, Icon::Search, "Command palette (Ctrl+K)", self.core.is_open(Panel::Palette)).clicked() {
                            self.core.apply(Op::Toggle(Panel::Palette));
                        }
                        if !phone && icon_button(ui, Icon::Monitor, "Terminal dock", self.core.is_open(Panel::Dock)).clicked() {
                            self.core.apply(Op::Toggle(Panel::Dock));
                        }
                        let covered = self.fleet_covered(ui.ctx());
                        if icon_button(ui, Icon::PanelLeft, "Fleet list", self.core.is_open(Panel::Fleet) && !covered).clicked() {
                            self.core.apply(if covered { Op::Deselect } else { Op::Toggle(Panel::Fleet) });
                        }
                        let tools = ui.add(tinted("Tools", TEXT, true).height(26.0).chevron());
                        egui::Popup::menu(&tools).gap(4.0).show(|ui| {
                            for (panel, name) in TOOLS {
                                if panel == Panel::Prune {
                                    ui.separator();
                                }
                                if self.offers(panel) && ui.button(name).clicked() {
                                    self.open_tool(panel);
                                    ui.close();
                                }
                            }
                            if ui.button("Speed & Budget lab").clicked() {
                                self.core.apply(Op::Toggle(Panel::Speed));
                                ui.close();
                            }
                            if phone {
                                ui.separator();
                                refresh |= ui.button("Refresh fleet").clicked();
                                leave |= ui.button("Classic UI").clicked();
                            }
                        });
                        if refresh {
                            self.fetch_sessions_now(now_s);
                            self.fetch_gauntlet_now(now_s);
                        }
                        if leave && let Some(w) = web_sys::window() {
                            let _ = w.location().set_href("/");
                        }
                        let unseen = self.dialogs.activity.unseen;
                        if unseen > 0
                            && !(phone && self.dialogs.pending_copies() > 0)
                            && ui.add(tinted(format!("Alerts ({unseen})"), AMBER, false).height(26.0)).clicked()
                        {
                            self.core.apply(Op::Open(Panel::Activity));
                        }
                        let pending = self.dialogs.pending_copies();
                        if pending > 0
                            && ui.add(tinted(format!("Queue ({pending})"), CYAN, false).height(26.0)).clicked()
                        {
                            self.open_tool(Panel::Queue);
                        }
                        if ui.add(primary("+ Launch").size(Size::XSmall).height(26.0)).clicked() {
                            self.dialogs.launch.open_fresh(&self.meta, &mut self.core);
                        }
                        ui.min_rect().width()
                    });
                    if (actions.inner - self.bar_actions).abs() > 0.5 {
                        self.bar_actions = actions.inner;
                        ui.ctx().request_repaint();
                    }
                });
            });
    }

    /// Whether the machine's panel stands where the fleet list would, for want of room for both.
    fn fleet_covered(&self, ctx: &egui::Context) -> bool {
        ctx.content_rect().width() < ONE_PANEL && self.core.is_open(Panel::Fleet) && self.core.is_open(Panel::Detail) && (self.core.selected as usize) < self.fleet.len()
    }

    /// A side panel, over the whole width of a phone.
    fn side_panel(ui: &Ui, left: bool, width: f32, range: std::ops::RangeInclusive<f32>) -> egui::Panel {
        let screen = ui.ctx().content_rect().width();
        let make = |id: &'static str| if left { egui::Panel::left(id) } else { egui::Panel::right(id) };
        // The narrow one is a panel of its own, so that a dragged width survives a turn of the screen.
        if screen <= PHONE {
            make(if left { "flight_fleet_phone" } else { "flight_detail_phone" }).resizable(false).exact_size(screen)
        } else {
            make(if left { "flight_fleet" } else { "flight_detail" }).resizable(true).default_size(width).size_range(range)
        }
    }

    fn draw_fleet_panel(&mut self, ui: &mut Ui) -> (f32, bool) {
        if !self.core.is_open(Panel::Fleet) || self.fleet_covered(ui.ctx()) {
            return (0.0, false);
        }
        let mut row_hovered = false;
        let resp = Self::side_panel(ui, true, 300.0, 240.0..=440.0)
            .frame(Frame::new().fill(PANEL).inner_margin(Margin::same(10)).stroke(Stroke::new(1.0, SEAM)))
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
                    ui.set_min_height(24.0);
                    ui.label(RichText::new(format!("{} of {}", self.core.shown().len(), self.fleet.len())).font(plain(SMALL)).color(DIM));
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        let mut sort = self.core.sort;
                        pick(ui, Picker::new("sort", &mut sort).items(Sort::ALL.map(|s| (s, s.name()))).label("Sort the fleet").style(&MenuField).size(Size::XSmall).width(130.0));
                        if sort != self.core.sort {
                            self.core.apply(Op::Sort(sort));
                        }
                    });
                });

                // Bulk tick controls
                let ticked_n = self.core.ticked.count();
                ui.horizontal(|ui| {
                    ui.set_min_height(24.0);
                    // Without a frame its word starts where the lines above do.
                    if ui.add(Button::new("Select all").style(&button_styles::Plain).size(Size::XSmall)).clicked() {
                        self.core.apply(Op::TickShown);
                    }
                    if ticked_n > 0 {
                        if ui.add(Button::new("Clear").style(&button_styles::Plain).size(Size::XSmall)).clicked() {
                            self.core.apply(Op::Untick);
                        }
                        ui.label(RichText::new(format!("{ticked_n} ticked")).font(plain(SMALL)).color(ROUTE));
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
                                tinted(action.name(), RED, true)
                            } else {
                                Button::new(action.name()).size(Size::XSmall)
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

                scroll_in_margin(ui, 10.0);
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
                            ui.painter().rect_filled(check_rect, 3.0, ROUTE);
                            Icon::Check.paint(ui.painter(), check_rect.shrink(1.0), NIGHT);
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
                                let rg = p.layout_no_wrap(m.rate_str.clone(), bold(BODY), rate_color);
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
        let resp = Self::side_panel(ui, false, 340.0, 280.0..=480.0)
            .frame(Frame::new().fill(PANEL).inner_margin(Margin::same(12)).stroke(Stroke::new(1.0, SEAM)))
            .show(ui, |ui| {
                let m = &self.fleet[slot];
                // Header (close button placed first on right so long names never push it off-screen)
                ui.horizontal(|ui| {
                    let (r, _) = ui.allocate_exact_size(vec2(10.0, 32.0), Sense::hover());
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
                ui.label(RichText::new(format!("{} · {} · {}", m.item.id, m.hub, m.item.machine)).font(plain(SMALL)).color(DIM));
                if let Some(repo) = &m.item.repo {
                    let branch = m.item.branch.as_deref().unwrap_or("");
                    let label = if branch.is_empty() { repo.clone() } else { format!("{repo} ({branch})") };
                    ui.label(RichText::new(label).font(plain(SMALL)).color(DIM));
                }
                ui.add_space(6.0);

                // Actions always apply to this selected machine, never to unrelated ticked rows. First what opens,
                // then what acts on the machine, and last what ends it.
                ui.horizontal_wrapped(|ui| {
                    if ui.add(primary("Terminal").size(Size::XSmall)).clicked() && !self.core.is_open(Panel::Dock) {
                        self.core.apply(Op::Open(Panel::Dock));
                    }
                    do_desktop = m.is_up() && ui.add(Button::new("Desktop").size(Size::XSmall)).clicked();
                    do_artifacts = ui.add(Button::new("Artifacts").size(Size::XSmall)).clicked();
                    do_timeline = ui.add(Button::new("Timeline").size(Size::XSmall)).clicked();
                    do_clone = ui.add(Button::new("Clone").size(Size::XSmall)).clicked();
                    do_rename = self.meta.rename && ui.add(Button::new("Rename").size(Size::XSmall)).clicked();
                    let actions = [
                        (Action::Pull, true),
                        (Action::Check, true),
                        (Action::Update, true),
                        (Action::Pause, self.meta.pause),
                        (Action::Resume, self.meta.resume),
                        (Action::Recover, self.meta.recover),
                        (Action::Release, true),
                    ];
                    for (action, _) in actions.into_iter().filter(|(_, offered)| *offered) {
                        let button = if action == Action::Release { tinted(action.name(), RED, true) } else { Button::new(action.name()).size(Size::XSmall) };
                        if ui.add(button).clicked() {
                            self.core.apply(Op::AskSelected(action));
                        }
                    }
                });
                ui.separator();

                scroll_in_margin(ui, 12.0);
                ScrollArea::vertical().auto_shrink([false, false]).show(ui, |ui| {
                    // Gauntlet run stats
                    if let Some(run) = &m.run {
                        section_heading(ui, "Gauntlet");
                        figure(ui, &run.rate().map_or_else(|| NA.to_owned(), |r| data::count(Some(r))), "tok/s");
                        kv_row(ui, "Reviews", &format!("{} ({} ok, {} failed, {} active)", data::grouped(Some(run.reviews)), data::grouped(Some(run.ok)), data::grouped(Some(run.failed)), data::grouped(Some(run.in_flight))));
                        kv_row(ui, "Tokens", &data::count(Some(run.tokens)));
                        if run.lines_added.is_some() || run.lines_removed.is_some() {
                            kv_row(ui, "Diff", &format!("+{} / \u{2212}{}", data::grouped(run.lines_added), data::grouped(run.lines_removed)));
                        }
                        if !run.by_agent.is_empty() {
                            ui.add_space(4.0);
                            for (agent, stats) in &run.by_agent {
                                kv_row(ui, agent, &data::agent_line(stats));
                            }
                        }
                        ui.add_space(8.0);
                    } else if let Some(fault) = &m.fault {
                        section_heading(ui, "Gauntlet");
                        ui.label(RichText::new(fault).font(plain(SMALL)).color(RED));
                        ui.add_space(8.0);
                    }

                    // Live machine telemetry (/ws/stats)
                    section_heading(ui, "Telemetry");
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
                        kv_row(ui, "Net", &format!("↓ {} · ↑ {}", data::byte_rate(met.net_rx_bps), data::byte_rate(met.net_tx_bps)));
                        kv_row(ui, "Disk", &format!("R {} · W {}", data::byte_rate(met.disk_read_bps), data::byte_rate(met.disk_write_bps)));
                        for fs in &met.fs {
                            let pct = if fs.size_kib > 0.0 { format!("{:.0}%", (fs.used_kib / fs.size_kib * 100.0).clamp(0.0, 100.0)) } else { NA.to_owned() };
                            kv_row(ui, &fs.mount, &format!("{} / {} ({pct})", data::bytes(Some(fs.used_kib), 1), data::bytes(Some(fs.size_kib), 1)));
                        }
                        if !met.top.is_empty() {
                            ui.add_space(8.0);
                            section_heading(ui, "Top processes");
                            for p in met.top.iter().take(5) {
                                // The button is as high as the row, so its word and the others stand on one line.
                                ui.allocate_ui_with_layout(vec2(ui.available_width(), 25.0), Layout::right_to_left(Align::Center), |ui| {
                                    if p.pid >= 2.0
                                        && p.pid <= 4_194_304.0
                                        && ui.add(tinted("Kill", RED, false).height(25.0)).clicked()
                                    {
                                        self.dialogs.kill_proc = Some((m.item.id.clone(), p.pid as u32, p.comm.clone(), p.started));
                                    }
                                    ui.label(RichText::new(format!("{:.1}%", p.cpu)).font(plain(SMALL)).color(TEXT));
                                    ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                                        ui.add(egui::Label::new(RichText::new(format!("{} ({:.0})", p.comm, p.pid)).font(plain(SMALL)).color(DIM)).truncate());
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
                        section_heading(ui, "Paseo");
                        match self.paseo.get(&m.item.id) {
                            None => {
                                if ui.add(Button::new("Check Paseo").size(Size::XSmall)).clicked() {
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
                                            if ui.add(tinted("Stop", RED, false)).clicked() {
                                                self.net.stop_paseo(m.item.id.clone());
                                            }
                                        });
                                    } else if ui.add(Button::new("Start forward").size(Size::XSmall)).clicked() {
                                        self.net.start_paseo(m.item.id.clone());
                                    }
                                }
                            }
                        }
                    }

                    // Grok usage
                    if self.meta.usage && m.item.backend == "grok" {
                        ui.add_space(8.0);
                        section_heading(ui, "Grok usage");
                        let shown = self.usage.get(&m.item.id);
                        if let Some(Ok(usage)) = shown {
                            for (name, value) in usage.rows() {
                                kv_row(ui, name, &value);
                            }
                            if let Some(source) = usage.source.as_deref().filter(|s| !s.is_empty()) {
                                kv_row(ui, "Source", source);
                            }
                            ui.add_space(2.0);
                        }
                        if ui.add(Button::new(if shown.is_some() { "Refresh usage" } else { "Load usage" }).size(Size::XSmall)).clicked() {
                            self.net.fetch_usage(m.item.id.clone());
                        }
                        if let Some(res) = shown {
                            match res {
                                Ok(_) => {}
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
                                            let commits = title.starts_with("Commits");
                                            for line in lines.iter().take(12) {
                                                match line.split_once(' ').filter(|_| commits) {
                                                    Some((id, subject)) => {
                                                        ui.horizontal_wrapped(|ui| {
                                                            ui.label(RichText::new(id).font(mono(SMALL)).color(DIM));
                                                            ui.label(RichText::new(subject).font(plain(SMALL)).color(TEXT));
                                                        });
                                                    }
                                                    None => _ = ui.label(RichText::new(line).font(mono(SMALL)).color(DIM)),
                                                }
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
                                section_heading(ui, "Probe");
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
            .frame(Frame::new().fill(PANEL).inner_margin(Margin::same(8)).stroke(Stroke::new(1.0, SEAM)))
            .show(ui, |ui| {
                ui.horizontal(|ui| {
                    ui.set_min_height(32.0);
                    let target = self.selected_machine().map(|m| (m.item.id.clone(), m.name.clone()));
                    let title = target.as_ref().map_or("No machine selected", |(_, n)| n.as_str());
                    ui.scope(|ui| {
                        ui.set_max_width((ui.available_width() * 0.35).max(80.0));
                        ui.add(egui::Label::new(RichText::new(title).font(bold(BODY)).color(TEXT)).truncate());
                    });
                    ui.separator();

                    let mut picked = self.term_kind;
                    if ui.available_width() < 620.0 {
                        pick(ui, Picker::new("term_kind", &mut picked).items(TermKind::ALL.map(|k| (k, k.label()))).label("Terminal").style(&MenuField).size(Size::XSmall).width(120.0));
                    } else {
                        for kind in TermKind::ALL {
                            if choice(ui, kind.label(), picked == kind, "").clicked() {
                                picked = kind;
                            }
                        }
                    }
                    if picked != self.term_kind {
                        self.term_kind = picked;
                        kind_changed = true;
                    }

                    ui.separator();
                    let status_color = match self.term.status {
                        TermStatus::Open => GREEN,
                        TermStatus::Connecting => AMBER,
                        TermStatus::Error(_) => RED,
                        _ => DIM,
                    };
                    ui.label(RichText::new(self.term.status.label()).font(plain(SMALL)).color(status_color));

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
                // Claimed before the scrubber: of two widgets under the pointer, egui gives it to the later one.
                let response = ui.interact(ui.max_rect(), ui.scope_id().with("airspace"), Sense::click_and_drag());
                self.draw_scrubber(ui, free);

                // Pointer interactions on the 3D airspace
                if let Some(pos) = response.hover_pos() {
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
                        // The ground stays under the pointer; seen nearly edge on, it moves no more than four times as far.
                        let across = -delta.x * lens.pixel * self.scene.cam.dist;
                        let ahead = delta.y * lens.pixel * self.scene.cam.dist / (1.0 - lens.up[1] * lens.up[1]).max(0.0).sqrt().max(0.25);
                        let dx = across * lens.right[0] + ahead * lens.right[2];
                        let dz = across * lens.right[2] - ahead * lens.right[0];
                        self.core.apply(Op::Pan(dx, dz));
                    } else {
                        self.core.apply(Op::Orbit(-delta.x * 0.007, delta.y * 0.006));
                    }
                }
                if response.hovered() {
                    let scroll = ui.input(|i| i.smooth_scroll_delta.y);
                    if scroll.abs() > 0.5 {
                        self.core.apply(Op::Zoom(scroll * 0.002));
                    }
                }

                if response.dragged() {
                    ui.set_cursor_icon(egui::CursorIcon::Grabbing);
                } else if response.hovered() {
                    ui.set_cursor_icon(if self.core.hover == NONE { egui::CursorIcon::Grab } else { egui::CursorIcon::PointingHand });
                }

                // 2D projected labels & hover-grid index (skip 5,760-cell re-index during replay/drag)
                if ui.max_rect().width() >= 120.0 {
                    self.draw_scene_overlays(ui, lens, free);
                }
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
        // How far the deck is turned: 0 seen along the lanes or across them, up to 1 between.
        let turned = (lens.right[0] * lens.right[2]).abs() * 2.0;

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
                self.tick_cache.1.push(p.layout_no_wrap(format!("{} tok/s", data::count(Some(val as f64))), plain(11.0), DIM));
            }
        }
        self.overlay_placed.clear();
        // From above the whole scale is one point.
        let upright = if lens.up[1] > 0.15 { tick_n } else { 0 };
        for (&(_, y), g) in ticks_buf[..upright].iter().zip(&self.tick_cache.1) {
            if let Some([x, py]) = lens.project([far, y, -DEPTH])
                && x >= free[0] && x <= free[2] && py >= free[1] && py <= free[3]
            {
                // Above the corner two lines leave downwards, else beside their end.
                let left = if turned > 0.3 { x - g.size().x * 0.5 } else if lens.right[2].abs() > 0.5 { x } else { x + 6.0 };
                let top = if left > x { py - g.size().y * 0.5 } else { py - g.size().y - 2.0 };
                scene_label(&mut self.overlay_placed, p, pos2(left, top), g, free, 0.0);
            }
        }

        if self.callout_cache.len() < self.fleet.len() {
            self.callout_cache.resize(self.fleet.len(), None);
        }
        // Whoever comes first keeps the place: the selected machine, the lanes' names, the hovered machine, then the rest.
        self.overlay_boxes.clear();
        let (selected, hover) = (self.core.selected, self.core.hover);
        if selected != NONE && self.core.visible.get(selected) {
            self.draw_callout(p, lens, free, selected);
        }
        self.draw_hub_names(p, lens, free);
        if hover != NONE && hover != selected && self.core.visible.get(hover) {
            self.draw_callout(p, lens, free, hover);
        }
        for i in 0..self.core.shown().len().min(24) {
            let slot = self.core.shown()[i];
            if slot != selected && slot != hover {
                self.draw_callout(p, lens, free, slot);
            }
        }
    }

    /// Names the groups of lanes along the deck's front edge, on the side away from the deck.
    fn draw_hub_names(&mut self, p: &egui::Painter, lens: &Lens, free: Free) {
        if self.hub_cache.0 != self.scene.version {
            self.hub_cache.0 = self.scene.version;
            self.hub_cache.1.clear();
            for (hub, count, _, _) in &self.scene.layout.hubs {
                self.hub_cache.1.push(p.layout_no_wrap(format!("{hub} ({count})"), plain(11.0), DIM));
            }
        }
        // Seen along the lanes' row, every hub is at one place.
        if lens.right[0].abs() < 0.3 {
            return;
        }
        for ((_, _, start, end), g) in self.scene.layout.hubs.iter().zip(&self.hub_cache.1) {
            let middle = (start + end) * 0.5;
            let (Some([x, y]), Some(along), Some(out)) = (lens.project([middle, 0.0, 1.0]), lens.project([middle + 1.0, 0.0, 1.0]), lens.project([middle, 0.0, 2.0])) else { continue };
            if x < free[0] || x > free[2] || y < free[1] || y > free[3] {
                continue;
            }
            // The edge's normal on screen, turned to the open side.
            let edge = (vec2(along[0], along[1]) - vec2(x, y)).normalized();
            let away = vec2(out[0] - x, out[1] - y);
            let normal = if edge.rot90().dot(away) < 0.0 { -edge.rot90() } else { edge.rot90() };
            let half = g.size() * 0.5;
            let center = pos2(x, y) + normal * (normal.x.abs() * half.x + normal.y.abs() * half.y + 6.0);
            scene_label(&mut self.overlay_placed, p, center - half, g, free, if normal.y < 0.0 { -1.0 } else { 1.0 });
        }
    }

    /// One machine's name and rate over its aircraft, a little to a side or higher where another label already stands. Left out where
    /// none of these places is free, unless it is selected or hovered.
    fn draw_callout(&mut self, p: &egui::Painter, lens: &Lens, free: Free, slot: Slot) {
        let idx = slot as usize;
        let Some(m) = self.fleet.get(idx) else { return };
        let Some([x, y]) = lens.project(self.scene.head(slot, self.core.time)) else { return };
        if x < free[0] + 10.0 || x > free[2] - 10.0 || y < free[1] + 20.0 || y > free[3] - 48.0 {
            return;
        }
        let rate_opt = self.scene.rate_at(slot, self.core.time);
        // Key by rounded integer rate so smooth replay changes don't reshape identical labels every frame.
        let rate_key = rate_opt.map_or(u32::MAX, |r| r.round().clamp(0.0, (u32::MAX - 1) as f32) as u32);
        let galley = match &self.callout_cache[idx] {
            Some((v, rk, g)) if *v == self.scene.version && *rk == rate_key => Arc::clone(g),
            _ => {
                let rate = rate_opt.map_or_else(|| NA.to_owned(), |r| data::count(Some(f64::from(r))));
                let g = p.layout_no_wrap(format!("{}  {rate}", m.name), plain(11.0), TEXT);
                self.callout_cache[idx] = Some((self.scene.version, rate_key, Arc::clone(&g)));
                g
            }
        };
        let size = galley.size() + vec2(14.0, 6.0);
        // Whole beside a panel, too.
        let reach = size.x * 0.5 + 6.0;
        let place = |dx: f32, dy: f32| {
            Rect::from_center_size(pos2((x + dx).clamp(free[0] + reach, (free[2] - reach).max(free[0] + reach)), y - 18.0 + dy), size)
        };
        let priority = slot == self.core.selected || slot == self.core.hover;
        let (aside, above) = (size.x * 0.3, -size.y - 4.0);
        let box_rect = if priority {
            place(0.0, 0.0)
        } else {
            let places = [(0.0, 0.0), (-aside, 0.0), (aside, 0.0), (0.0, above)];
            let clear = |b: &Rect| b.top() > free[1] && !self.overlay_placed.iter().any(|r| r.expand(3.0).intersects(*b));
            let Some(b) = places.into_iter().map(|(dx, dy)| place(dx, dy)).find(clear) else { return };
            b
        };
        self.overlay_placed.push(box_rect);
        self.overlay_boxes.push((slot, [box_rect.left(), box_rect.top(), box_rect.right(), box_rect.bottom()]));
        let bg = if slot == self.core.selected { SELECT.gamma_multiply(0.95) } else if priority { PANEL } else { PANEL.gamma_multiply(0.82) };
        let border = if slot == self.core.selected { ROUTE } else if slot == self.core.hover { CYAN } else { lamp(m.lamp()).gamma_multiply(0.6) };
        p.rect_filled(box_rect, 4.0, bg);
        p.rect_stroke(box_rect, 4.0, Stroke::new(1.0, border), egui::StrokeKind::Inside);
        p.galley(box_rect.min + vec2(7.0, 3.0), galley, TEXT);
    }

    fn draw_scrubber(&mut self, ui: &mut Ui, free: Free) {
        let width = (free[2] - free[0] - 16.0).clamp(0.0, 420.0);
        if width < 140.0 {
            return;
        }
        let center_x = (free[0] + free[2]) * 0.5;
        let bar_rect = Rect::from_center_size(pos2(center_x, free[3] - 28.0), vec2(width, 34.0));
        ui.interact(bar_rect, ui.scope_id().with("scrubber_bg"), Sense::click_and_drag());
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
                // The track takes what the label leaves: as much as "−5h 59m" needs.
                ui.spacing_mut().slider_width = (ui.available_width() - ui.spacing().item_spacing.x - 54.0).max(40.0);
                let slider = ui.add(egui::Slider::new(&mut t, 0.0..=1.0).show_value(false));
                if slider.changed() {
                    self.core.apply(Op::Scrub(t));
                }
                let label = if self.core.time >= 0.995 {
                    "Now".to_owned()
                } else {
                    let mins = ((1.0 - self.core.time) * 360.0).round() as u32;
                    format!("\u{2212}{}h {:02}m", mins / 60, mins % 60)
                };
                ui.label(RichText::new(label).font(plain(SMALL)).color(if self.core.time >= 0.995 { GREEN } else { AMBER }));
            });
        });
    }

    fn draw_speed_window(&mut self, ctx: &egui::Context) {
        if !self.core.is_open(Panel::Speed) {
            return;
        }
        let bounds = Rect::from_min_max(pos2(0.0, 48.0), ctx.content_rect().max);
        let open = dialogs::tool_window(ctx, bounds, Panel::Speed, "Speed & Budget lab", 380.0, |ui| {
            kv_row(ui, "Renderer", self.backend);
            kv_row(ui, "Interface", &format!("{:.2} ms", self.last_ui_ms));
            kv_row(ui, "Frame", &format!("{:.1} ms", self.last_dt_ms));
            kv_row(ui, "Budget for one interaction", &format!("{BUDGET_NS:.0} ns at 512 machines"));
            ui.separator();
            if self.bench.is_empty() {
                ui.label(RichText::new(format!("Times the {} interactions in this browser.", CASES.len())).font(plain(SMALL)).color(DIM));
            } else {
                ScrollArea::vertical().max_height(320.0).show(ui, |ui| {
                    ui.spacing_mut().item_spacing.y = 4.0;
                    for &(name, ns) in &self.bench {
                        ui.horizontal(|ui| {
                            ui.label(RichText::new(name).font(plain(SMALL)).color(DIM));
                            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                ui.label(RichText::new(format!("{ns:.1} ns")).font(plain(SMALL)).color(if ns < BUDGET_NS { GREEN } else { RED }));
                            });
                        });
                    }
                });
            }
            ui.allocate_ui_with_layout(vec2(ui.available_width(), 32.0), Layout::right_to_left(Align::Center), |ui| {
                if ui.add(primary("Run benchmark").size(Size::Small)).clicked() {
                    let mut core = full_fleet();
                    self.bench = CASES.iter().map(|c| (c.name, time(c, &mut core, now_ms, 8, 1 << 11))).collect();
                }
            });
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

        let tools: Vec<(Panel, &str)> = TOOLS.into_iter().filter(|t| self.offers(t.0)).collect();
        let mut tools_group = CommandGroup::new("Tools").item(CommandItem::new("Launch machine"));
        for (_, name) in &tools {
            tools_group = tools_group.item(CommandItem::new(*name));
        }

        let mut fleet_group = CommandGroup::new("Machines");
        for m in &self.fleet {
            fleet_group = fleet_group.item(CommandItem::new(format!("{} · {}", m.name, m.hub)).keywords([m.item.id.clone(), m.item.profile.clone()]));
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
                2 => match idx.item.checked_sub(1).and_then(|i| tools.get(i)) {
                    Some(&(panel, _)) => self.open_tool(panel),
                    None => self.dialogs.launch.open_fresh(&self.meta, &mut self.core),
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
        let one = req.on.count() == 1;
        let title = if names.len() <= 3 { format!("{} {}?", req.action.name(), names.join(", ")) } else { format!("{} {} machines?", req.action.name(), names.len()) };
        let mut open = true;
        let resp = AlertDialog::new("confirm_action")
            .title(title)
            .description(if one { "Stops the run and deletes its deploy key." } else { "Stops their runs and deletes their deploy keys." })
            .confirm()
            .destructive()
            .ok_text(req.action.name())
            .cancel_text("Cancel")
            .show_with_body(ctx, &mut open, |ui| {
                if one {
                    ui.add(Toggle::new(&mut self.dialogs.force_release, "Release even if sortie refuses").size(Size::Small));
                }
            });
        match resp.action {
            Some(AlertDialogAction::Ok) => self.core.apply(Op::Confirm),
            None if open => {}
            _ => {
                self.dialogs.force_release = false;
                self.core.apply(Op::Dismiss);
            }
        }
    }

    fn draw_toasts(&self, ctx: &egui::Context) {
        if self.toasts.is_empty() {
            return;
        }
        let screen = ctx.content_rect();
        let wrap_w = (screen.width() - 56.0).clamp(160.0, 396.0);
        // In the deck's corner over the scrubber, or the window's where the panels leave no deck.
        let [left, _, right, bottom] = self.last_free;
        let (right, bottom) = if right - left > wrap_w + 40.0 { (right, bottom - 40.0) } else { (screen.right(), screen.bottom()) };
        let painter = ctx.layer_painter(egui::LayerId::new(egui::Order::Foreground, egui::Id::unique("toasts")));
        let mut y = bottom - 16.0;
        for toast in self.toasts.iter().rev() {
            let galley = painter.layout(toast.message.clone(), plain(SMALL), TEXT, wrap_w);
            let w = (galley.size().x + 24.0).min(wrap_w + 24.0);
            let h = galley.size().y + 14.0;
            let rect = Rect::from_min_size(pos2(right - w - 16.0, y - h), vec2(w, h));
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
        // The dock stands between the side panels, or under them where they leave it no room.
        let under = full.width() < ONE_PANEL;
        let mut bottom_h = if under { self.draw_dock(ui) } else { 0.0 };
        let (left_w, row_hovered) = self.draw_fleet_panel(ui);
        let right_w = self.draw_detail_panel(ui);
        if !under {
            bottom_h = self.draw_dock(ui);
        }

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

/// Paints a name of the scene at `at`, or up to three lines further in the direction of `step` (-1 up, 1 down,
/// 0 stays), where it covers no other. Without room it is left out.
fn scene_label(placed: &mut Vec<Rect>, p: &egui::Painter, at: egui::Pos2, galley: &Arc<egui::Galley>, free: Free, step: f32) {
    let size = galley.size();
    let left = at.x.clamp(free[0] + 8.0, (free[2] - size.x - 8.0).max(free[0] + 8.0));
    // Pushed in from the border by more than this, it would point at something else.
    if (left - at.x).abs() > size.x * 0.4 {
        return;
    }
    for row in 0..if step == 0.0 { 1 } else { 4 } {
        let rect = Rect::from_min_size(pos2(left, at.y + step * row as f32 * (size.y + 1.0)), size);
        if rect.top() < free[1] || rect.bottom() > free[3] {
            return;
        }
        if !placed.iter().any(|r| r.expand2(vec2(6.0, 0.0)).intersects(rect)) {
            placed.push(rect);
            p.rect_filled(rect.expand2(vec2(4.0, 1.0)), 3.0, NIGHT.gamma_multiply(0.6));
            p.galley(rect.min, Arc::clone(galley), DIM);
            return;
        }
    }
}

fn clock_hms() -> String {
    let now = js_sys::Date::new_0();
    format!("{:02}:{:02}:{:02}", now.get_hours(), now.get_minutes(), now.get_seconds())
}
