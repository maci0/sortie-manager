//! All modal dialogs and fleet tool windows for the Flight deck:
//! Launch (with Clone), Provisioning queue, Preflight (Doctor & Recover), Custom Profiles editor,
//! Session Artifacts, Session Timeline, Server Logs search, Metric History, Nomad catalog,
//! Activity feed, Rename, Kill process, and Prune confirmation.

use std::collections::BTreeMap;

use egui::{Align, Layout, Rect, RichText, ScrollArea, Stroke, Ui, pos2, vec2};
use fastframe_ui::{AlertDialog, AlertDialogAction, Button, Input, Size};
use serde::{Deserialize, Serialize};

use crate::core::{Core, Lamp, Op, Panel};
use crate::data::{
    self, ArtifactList, ArtifactPreview, CustomProfile, DoctorReport, HistoryResult, LogsResp, Machine, Meta, NA, ProvisionJob, Run, TimelineEvent,
};
use crate::net::Net;
use crate::theme::{AMBER, BODY, CYAN, DIM, FIGURE, GREEN, IDLE, NIGHT, RED, SEAM, SMALL, TEXT, bold, mono, plain};

const PRESETS_KEY: &str = "sortie-manager.launch-presets";

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LaunchPreset {
    pub name: String,
    pub spec: serde_json::Value,
}

fn load_presets() -> Vec<LaunchPreset> {
    let Some(w) = web_sys::window() else { return Vec::new() };
    let Ok(Some(st)) = w.local_storage() else { return Vec::new() };
    let Ok(Some(raw)) = st.get_item(PRESETS_KEY) else { return Vec::new() };
    serde_json::from_str::<Vec<LaunchPreset>>(&raw).unwrap_or_default()
}

fn save_presets(presets: &[LaunchPreset]) {
    let Some(w) = web_sys::window() else { return };
    let Ok(Some(st)) = w.local_storage() else { return };
    if let Ok(json) = serde_json::to_string(presets) {
        let _ = st.set_item(PRESETS_KEY, &json);
    }
}

#[derive(Default)]
pub struct LaunchState {
    pub backend: String,
    pub profile: String,
    pub profile_file: String,
    pub dir: String,
    pub name: String,
    pub host: String,
    pub provider: String,
    pub labels: String,
    pub rendezvous: String,
    pub hold_mode: String,
    pub ttl: String,
    pub image: String,
    pub message: String,
    pub args: String,
    pub copies: u32,
    pub keep: bool,
    pub status: Option<(String, bool)>,
    pub presets: Vec<LaunchPreset>,
    pub presets_loaded: bool,
    pub preset_name: String,
}

impl LaunchState {
    fn ensure_presets(&mut self) {
        if !self.presets_loaded {
            self.presets = load_presets();
            self.presets_loaded = true;
        }
    }

    pub fn open_fresh(&mut self, meta: &Meta, core: &mut Core) {
        self.ensure_presets();
        if self.backend.is_empty()
            && let Some(b) = meta.backends.first()
        {
            self.backend = b.clone();
        }
        if self.profile.is_empty() && self.profile_file.is_empty() {
            self.profile = meta.profiles.first().cloned().unwrap_or_else(|| "gauntlet".into());
        }
        if self.copies == 0 {
            self.copies = 1;
        }
        self.status = None;
        core.apply(Op::Open(Panel::Launch));
    }

    pub fn clone_from(&mut self, m: &Machine, meta: &Meta, core: &mut Core) {
        self.open_fresh(meta, core);
        self.backend = m.item.backend.clone();
        if meta.profiles.iter().any(|p| p == &m.item.profile) {
            self.profile = m.item.profile.clone();
            self.profile_file.clear();
        } else {
            self.profile.clear();
        }
        self.dir = m.item.dir.clone().unwrap_or_default();
        self.host = if m.item.backend == "ssh" { m.item.host.clone().unwrap_or_default() } else { String::new() };
        self.name.clear();
        self.copies = 1;
        self.labels = m
            .item
            .labels
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .filter(|l| !l.starts_with("sortie.compose"))
            .cloned()
            .collect::<Vec<_>>()
            .join("\n");
        self.status = None;
    }

    pub fn build_spec(&self) -> serde_json::Value {
        let mut spec = serde_json::Map::new();
        if !self.backend.is_empty() {
            spec.insert("backend".into(), self.backend.clone().into());
        }
        if !self.profile_file.is_empty() {
            spec.insert("profileFile".into(), self.profile_file.clone().into());
        } else if !self.profile.is_empty() {
            spec.insert("profile".into(), self.profile.clone().into());
        }
        if !self.dir.trim().is_empty() {
            spec.insert("dir".into(), self.dir.trim().into());
        }
        if !self.host.trim().is_empty() {
            spec.insert("host".into(), self.host.trim().into());
        }
        if !self.provider.trim().is_empty() {
            spec.insert("provider".into(), self.provider.trim().into());
        }
        if !self.name.trim().is_empty() {
            spec.insert("name".into(), self.name.trim().into());
        }
        if !self.rendezvous.is_empty() {
            spec.insert("rendezvous".into(), self.rendezvous.clone().into());
        }
        if !self.hold_mode.is_empty() {
            spec.insert("holdMode".into(), self.hold_mode.clone().into());
        }
        if !self.ttl.trim().is_empty() {
            spec.insert("ttl".into(), self.ttl.trim().into());
        }
        if !self.image.trim().is_empty() {
            spec.insert("image".into(), self.image.trim().into());
        }
        if !self.message.trim().is_empty() {
            spec.insert("message".into(), self.message.clone().into());
        }
        let labels: Vec<String> = self.labels.lines().map(str::trim).filter(|s| !s.is_empty()).map(ToOwned::to_owned).collect();
        if !labels.is_empty() {
            spec.insert("labels".into(), labels.into());
        }
        let args: Vec<String> = self.args.lines().map(str::trim).filter(|s| !s.is_empty()).map(ToOwned::to_owned).collect();
        if !args.is_empty() {
            spec.insert("args".into(), args.into());
        }
        if self.keep {
            spec.insert("keep".into(), true.into());
        }
        serde_json::Value::Object(spec)
    }

    pub fn apply_spec(&mut self, spec: &serde_json::Value) {
        let s = |k: &str| spec.get(k).and_then(|v| v.as_str()).unwrap_or("").to_owned();
        self.backend = s("backend");
        self.profile = s("profile");
        self.profile_file = s("profileFile");
        self.dir = s("dir");
        self.host = s("host");
        self.provider = s("provider");
        self.name = s("name");
        self.rendezvous = s("rendezvous");
        self.hold_mode = s("holdMode");
        self.ttl = s("ttl");
        self.image = s("image");
        self.message = s("message");
        self.keep = spec.get("keep").and_then(|v| v.as_bool()).unwrap_or(false);
        self.labels = spec
            .get("labels")
            .and_then(|v| v.as_array())
            .map(|arr| arr.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join("\n"))
            .unwrap_or_default();
        self.args = spec
            .get("args")
            .and_then(|v| v.as_array())
            .map(|arr| arr.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join("\n"))
            .unwrap_or_default();
    }
}

#[derive(Default)]
pub struct DoctorState {
    pub backend: String,
    pub profile: String,
    pub host: String,
    pub provider: String,
    pub dir: String,
    pub all: bool,
    pub loading: bool,
    pub report: Option<Result<DoctorReport, String>>,
    pub recover_loading: bool,
    pub recover: Option<Result<serde_json::Value, String>>,
}

#[derive(Default)]
pub struct ProfilesState {
    pub builtin: Vec<String>,
    pub custom: Vec<CustomProfile>,
    pub edit_name: String,
    pub edit_script: String,
    pub status: Option<(String, bool)>,
}

#[derive(Default)]
pub struct ArtifactsState {
    pub session_id: String,
    pub session_name: String,
    pub list: Option<Result<ArtifactList, String>>,
    pub preview_path: Option<String>,
    pub preview: Option<Result<ArtifactPreview, String>>,
}

#[derive(Default)]
pub struct TimelineState {
    pub session_id: String,
    pub session_name: String,
    pub items: Option<Result<Vec<TimelineEvent>, String>>,
}

#[derive(Default)]
pub struct LogsState {
    pub query: String,
    pub level: String,
    pub resp: Option<Result<LogsResp, String>>,
}

pub struct HistoryState {
    pub range: String,
    pub metric: String,
    pub resp: Option<Result<HistoryResult, String>>,
}

impl Default for HistoryState {
    fn default() -> Self {
        Self { range: "6h".into(), metric: "cpu".into(), resp: None }
    }
}

#[derive(Default)]
pub struct NomadState {
    pub selected_job: String,
    pub status: Option<Result<serde_json::Value, String>>,
}

pub struct ActivityEntry {
    pub when: String,
    pub message: String,
    pub severity: u8, // 0 info, 1 warn, 2 error
}

#[derive(Default)]
pub struct ActivityState {
    pub unseen: usize,
    pub entries: Vec<ActivityEntry>,
}

impl ActivityState {
    pub fn push(&mut self, when: String, message: String, severity: u8, open: bool) {
        self.entries.insert(0, ActivityEntry { when, message, severity });
        if self.entries.len() > 200 {
            self.entries.truncate(200);
        }
        if !open {
            self.unseen = self.unseen.saturating_add(1);
        }
    }
}

#[derive(Default)]
pub struct Dialogs {
    pub launch: LaunchState,
    pub queue_jobs: Vec<ProvisionJob>,
    pub doctor: DoctorState,
    pub profiles: ProfilesState,
    pub artifacts: ArtifactsState,
    pub timeline: TimelineState,
    pub logs: LogsState,
    pub history: HistoryState,
    pub nomad: NomadState,
    pub activity: ActivityState,
    /// Pending rename modal: `(id, current_name, draft)`.
    pub rename: Option<(String, String, String)>,
    /// Pending process kill confirmation: `(session_id, pid, comm, started)`.
    pub kill_proc: Option<(String, u32, String, Option<u64>)>,
    /// Force flag inside Release confirmation.
    pub force_release: bool,
}

impl Dialogs {
    pub fn pending_copies(&self) -> usize {
        self.queue_jobs
            .iter()
            .flat_map(|j| j.copies.iter())
            .filter(|c| c.state == "queued" || c.state == "running")
            .count()
    }

    pub fn draw_all(
        &mut self,
        ctx: &egui::Context,
        core: &mut Core,
        meta: &Meta,
        net: &Net,
        fleet: &[Machine],
        fleet_run: &Run,
    ) {
        let selected_id = fleet.get(core.selected as usize).map(|m| m.item.id.as_str());
        let bounds = Rect::from_min_max(pos2(0.0, 48.0), ctx.content_rect().max);
        self.draw_launch(ctx, bounds, core, meta, net);
        self.draw_queue(ctx, bounds, core, net);
        self.draw_doctor(ctx, bounds, core, meta, net);
        self.draw_profiles(ctx, bounds, core, net);
        self.draw_artifacts(ctx, bounds, core, net);
        self.draw_timeline(ctx, bounds, core, net);
        self.draw_logs(ctx, bounds, core, net);
        if meta.metric_history {
            self.draw_history(ctx, bounds, core, net, selected_id);
        }
        if !meta.nomad_jobs.is_empty() {
            self.draw_nomad(ctx, bounds, core, meta, net);
        }
        self.draw_activity(ctx, bounds, core);
        self.draw_resources(ctx, bounds, core, fleet, fleet_run);
        self.draw_rename(ctx, net);
        self.draw_kill_confirm(ctx, net);
        self.draw_prune_confirm(ctx, core, net);
    }

    fn draw_launch(&mut self, ctx: &egui::Context, bounds: Rect, core: &mut Core, meta: &Meta, net: &Net) {
        if !core.is_open(Panel::Launch) {
            return;
        }
        self.launch.ensure_presets();
        let mut open = true;
        egui::Window::new("Launch machine")
            .open(&mut open)
            .resizable(true)
            .default_width(480.0)
            .constrain_to(bounds)
            .show(ctx, |ui| {
                ScrollArea::vertical().max_height(580.0).show(ui, |ui| {
                    // Presets bar (shared with classic UI localStorage key)
                    if !self.launch.presets.is_empty() {
                        let mut apply_idx: Option<usize> = None;
                        let mut del_idx: Option<usize> = None;
                        ui.horizontal_wrapped(|ui| {
                            ui.label(RichText::new("Presets").font(plain(SMALL)).color(DIM));
                            for (i, pr) in self.launch.presets.iter().enumerate() {
                                if ui.add(Button::ghost(&pr.name).size(Size::XSmall)).clicked() {
                                    apply_idx = Some(i);
                                }
                                if ui.add(Button::ghost(RichText::new("×").color(DIM)).size(Size::XSmall)).clicked() {
                                    del_idx = Some(i);
                                }
                            }
                        });
                        if let Some(i) = apply_idx {
                            let spec = self.launch.presets[i].spec.clone();
                            self.launch.apply_spec(&spec);
                            self.launch.status = Some((format!("Loaded preset '{}'", self.launch.presets[i].name), true));
                        }
                        if let Some(i) = del_idx {
                            self.launch.presets.remove(i);
                            save_presets(&self.launch.presets);
                        }
                    }
                    ui.horizontal(|ui| {
                        Input::new(&mut self.launch.preset_name).placeholder("Preset name…").size(Size::XSmall).show(ui);
                        if ui.add(Button::ghost("Save preset").size(Size::XSmall)).clicked() {
                            let name = self.launch.preset_name.trim().to_owned();
                            if !name.is_empty() {
                                let spec = self.launch.build_spec();
                                if let Some(existing) = self.launch.presets.iter_mut().find(|p| p.name == name) {
                                    existing.spec = spec;
                                } else {
                                    self.launch.presets.push(LaunchPreset { name: name.clone(), spec });
                                }
                                save_presets(&self.launch.presets);
                                self.launch.preset_name.clear();
                                self.launch.status = Some((format!("Saved preset '{name}'"), true));
                            }
                        }
                    });
                    ui.separator();
                    // Backend
                    ui.horizontal(|ui| {
                        ui.label(RichText::new("Backend").font(plain(SMALL)).color(DIM));
                        egui::ComboBox::from_id_salt("launch_backend")
                            .selected_text(if self.launch.backend.is_empty() { "default" } else { &self.launch.backend })
                            .show_ui(ui, |ui| {
                                for b in &meta.backends {
                                    ui.selectable_value(&mut self.launch.backend, b.clone(), b);
                                }
                            });
                    });

                    // Profile (built-in or custom script)
                    ui.horizontal(|ui| {
                        ui.label(RichText::new("Profile").font(plain(SMALL)).color(DIM));
                        let sel = if !self.launch.profile_file.is_empty() {
                            format!("script: {}", self.launch.profile_file.rsplit('/').next().unwrap_or(&self.launch.profile_file))
                        } else if self.launch.profile.is_empty() {
                            "choose…".into()
                        } else {
                            self.launch.profile.clone()
                        };
                        egui::ComboBox::from_id_salt("launch_profile").selected_text(sel).show_ui(ui, |ui| {
                            for p in &meta.profiles {
                                if ui.selectable_label(self.launch.profile_file.is_empty() && self.launch.profile == *p, p).clicked() {
                                    self.launch.profile = p.clone();
                                    self.launch.profile_file.clear();
                                }
                            }
                            for cp in &self.profiles.custom {
                                if ui.selectable_label(self.launch.profile_file == cp.path, format!("{} (script)", cp.name)).clicked() {
                                    self.launch.profile.clear();
                                    self.launch.profile_file = cp.path.clone();
                                }
                            }
                        });
                    });

                    if self.launch.backend == "ssh" {
                        field_input(ui, "SSH host", &mut self.launch.host, "user@host");
                    }
                    if self.launch.backend == "provider" {
                        field_input(ui, "Provider", &mut self.launch.provider, "provider-name");
                    }
                    field_input(ui, "Checkout dir", &mut self.launch.dir, "/abs/path/to/repo (optional)");

                    if meta.session_name {
                        field_input(ui, "Name", &mut self.launch.name, "optional (1 copy only)");
                    }

                    ui.horizontal(|ui| {
                        ui.label(RichText::new("Copies").font(plain(SMALL)).color(DIM));
                        let max_c = meta.launch_limits.as_ref().and_then(|l| l.max_machines).unwrap_or(20).clamp(1, 20);
                        ui.add(egui::Slider::new(&mut self.launch.copies, 1..=max_c));
                    });

                    if meta.workload_ttl {
                        let hint = meta
                            .launch_limits
                            .as_ref()
                            .and_then(|l| l.max_ttl_seconds)
                            .map_or_else(|| "e.g. 2h or 3600s".into(), |s| format!("max {s}s"));
                        field_input(ui, "TTL", &mut self.launch.ttl, &hint);
                    }

                    if !meta.rendezvous.is_empty() && self.launch.backend != "ssh" && self.launch.backend != "provider" {
                        ui.horizontal(|ui| {
                            ui.label(RichText::new("Rendezvous").font(plain(SMALL)).color(DIM));
                            egui::ComboBox::from_id_salt("launch_rv")
                                .selected_text(if self.launch.rendezvous.is_empty() { "default" } else { &self.launch.rendezvous })
                                .show_ui(ui, |ui| {
                                    ui.selectable_value(&mut self.launch.rendezvous, String::new(), "default");
                                    for rv in &meta.rendezvous {
                                        ui.selectable_value(&mut self.launch.rendezvous, rv.clone(), rv);
                                    }
                                });
                        });
                    }

                    if self.launch.backend == "grok" && (meta.no_hold || meta.hold) {
                        ui.horizontal(|ui| {
                            ui.label(RichText::new("Agent hold").font(plain(SMALL)).color(DIM));
                            egui::ComboBox::from_id_salt("launch_hold")
                                .selected_text(if self.launch.hold_mode.is_empty() { "default" } else { &self.launch.hold_mode })
                                .show_ui(ui, |ui| {
                                    ui.selectable_value(&mut self.launch.hold_mode, String::new(), "default");
                                    if meta.no_hold {
                                        ui.selectable_value(&mut self.launch.hold_mode, "no-hold".into(), "no-hold");
                                    }
                                    if meta.hold {
                                        ui.selectable_value(&mut self.launch.hold_mode, "hold".into(), "hold");
                                    }
                                });
                        });
                    }

                    if meta.labels {
                        ui.label(RichText::new("Labels (KEY=VALUE, one per line)").font(plain(SMALL)).color(DIM));
                        ui.add(egui::TextEdit::multiline(&mut self.launch.labels).desired_rows(2).desired_width(f32::INFINITY));
                    }

                    if self.launch.backend != "ssh" && self.launch.backend != "provider" {
                        ui.label(RichText::new("Instructions (--message, optional)").font(plain(SMALL)).color(DIM));
                        ui.add(egui::TextEdit::multiline(&mut self.launch.message).desired_rows(2).desired_width(f32::INFINITY));
                    }

                    ui.label(RichText::new("Profile args (one per line, optional)").font(plain(SMALL)).color(DIM));
                    ui.add(egui::TextEdit::multiline(&mut self.launch.args).desired_rows(2).desired_width(f32::INFINITY));

                    ui.checkbox(&mut self.launch.keep, "Keep machine after exit (--keep)");

                    if let Some((msg, ok)) = &self.launch.status {
                        ui.add_space(4.0);
                        ui.label(RichText::new(msg).font(plain(SMALL)).color(if *ok { GREEN } else { RED }));
                    }

                    ui.add_space(8.0);
                    ui.horizontal(|ui| {
                        if ui.add(Button::primary("Launch").size(Size::Small)).clicked() {
                            let spec = self.launch.build_spec();
                            self.launch.status = Some(("Submitting to provisioning queue…".into(), true));
                            net.submit_launch(spec, self.launch.copies.max(1));
                        }
                        if ui.add(Button::ghost("Queue").size(Size::Small)).clicked() {
                            core.apply(Op::Open(Panel::Queue));
                            net.fetch_provisioning();
                        }
                    });
                });
            });
        if !open {
            core.apply(Op::Close(Panel::Launch));
        }
    }

    fn draw_queue(&mut self, ctx: &egui::Context, bounds: Rect, core: &mut Core, net: &Net) {
        if !core.is_open(Panel::Queue) {
            return;
        }
        let mut open = true;
        egui::Window::new("Provisioning Queue")
            .open(&mut open)
            .resizable(true)
            .default_width(440.0)
            .constrain_to(bounds)
            .show(ctx, |ui| {
                ui.horizontal(|ui| {
                    ui.label(RichText::new(format!("{} job(s)", self.queue_jobs.len())).font(mono(SMALL)).color(DIM));
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if ui.add(Button::ghost("Refresh").size(Size::XSmall)).clicked() {
                            net.fetch_provisioning();
                        }
                    });
                });
                ui.separator();
                if self.queue_jobs.is_empty() {
                    ui.label(RichText::new("No active or recent launch jobs.").font(plain(SMALL)).color(DIM));
                } else {
                    ScrollArea::vertical().max_height(380.0).show(ui, |ui| {
                        for job in &self.queue_jobs {
                            let active = job.copies.iter().any(|c| c.state == "queued" || c.state == "running");
                            ui.horizontal(|ui| {
                                ui.label(RichText::new(&job.from).font(bold(BODY)).color(TEXT));
                                ui.label(RichText::new(&job.id[..job.id.len().min(8)]).font(mono(SMALL)).color(DIM));
                                if active {
                                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                        if ui.add(Button::ghost(RichText::new("Cancel").color(RED)).size(Size::XSmall)).clicked() {
                                            net.cancel_provisioning(&job.id);
                                        }
                                    });
                                }
                            });
                            for (i, c) in job.copies.iter().enumerate() {
                                let col = match c.state.as_str() {
                                    "started" => GREEN,
                                    "failed" => RED,
                                    "running" => CYAN,
                                    "queued" => AMBER,
                                    _ => DIM,
                                };
                                let detail = c.session.as_deref().or(c.message.as_deref()).unwrap_or("");
                                ui.label(RichText::new(format!("  #{}: {} {detail}", i + 1, c.state)).font(mono(SMALL)).color(col));
                            }
                            ui.add_space(6.0);
                        }
                    });
                }
            });
        if !open {
            core.apply(Op::Close(Panel::Queue));
        }
    }

    fn draw_doctor(&mut self, ctx: &egui::Context, bounds: Rect, core: &mut Core, meta: &Meta, net: &Net) {
        if !core.is_open(Panel::Doctor) {
            return;
        }
        let mut open = true;
        egui::Window::new("Preflight & Recover")
            .open(&mut open)
            .resizable(true)
            .default_width(500.0)
            .constrain_to(bounds)
            .show(ctx, |ui| {
                ui.horizontal(|ui| {
                    egui::ComboBox::from_id_salt("doc_backend")
                        .selected_text(if self.doctor.backend.is_empty() { "any backend" } else { &self.doctor.backend })
                        .show_ui(ui, |ui| {
                            ui.selectable_value(&mut self.doctor.backend, String::new(), "any backend");
                            for b in &meta.backends {
                                ui.selectable_value(&mut self.doctor.backend, b.clone(), b);
                            }
                        });
                    egui::ComboBox::from_id_salt("doc_profile")
                        .selected_text(if self.doctor.profile.is_empty() { "any profile" } else { &self.doctor.profile })
                        .show_ui(ui, |ui| {
                            ui.selectable_value(&mut self.doctor.profile, String::new(), "any profile");
                            for p in &meta.profiles {
                                ui.selectable_value(&mut self.doctor.profile, p.clone(), p);
                            }
                        });
                    if meta.doctor_all {
                        ui.checkbox(&mut self.doctor.all, "--all");
                    }
                });
                if self.doctor.backend == "ssh" {
                    field_input(ui, "SSH host", &mut self.doctor.host, "user@host");
                }
                if self.doctor.backend == "provider" {
                    field_input(ui, "Provider", &mut self.doctor.provider, "provider-name");
                }
                field_input(ui, "Checkout dir", &mut self.doctor.dir, "/abs/path (optional)");

                ui.horizontal(|ui| {
                    if ui.add(Button::primary("Run checks").size(Size::XSmall)).clicked() {
                        self.doctor.loading = true;
                        net.fetch_doctor(
                            &self.doctor.backend,
                            &self.doctor.profile,
                            self.doctor.host.trim(),
                            self.doctor.provider.trim(),
                            self.doctor.dir.trim(),
                            self.doctor.all,
                        );
                    }
                    if meta.recover && ui.add(Button::new("Scan untracked (recover)").size(Size::XSmall)).clicked() {
                        self.doctor.recover_loading = true;
                        net.fetch_recover();
                    }
                });
                ui.separator();

                ScrollArea::vertical().max_height(380.0).show(ui, |ui| {
                    if self.doctor.loading {
                        ui.label(RichText::new("Running preflight checks…").font(plain(SMALL)).color(AMBER));
                    } else if let Some(res) = &self.doctor.report {
                        match res {
                            Ok(rep) => {
                                if rep.checks.is_empty() {
                                    ui.label(RichText::new("No checks returned.").font(plain(SMALL)).color(DIM));
                                }
                                for c in &rep.checks {
                                    let col = match c.status.as_str() {
                                        "ok" | "pass" => GREEN,
                                        "warn" | "warning" => AMBER,
                                        "fail" | "error" => RED,
                                        _ => DIM,
                                    };
                                    let msg = c.message.as_deref().or(c.detail.as_deref()).unwrap_or("");
                                    ui.horizontal_wrapped(|ui| {
                                        ui.label(RichText::new(format!("[{}]", c.status)).font(mono(SMALL)).color(col));
                                        ui.label(RichText::new(&c.name).font(bold(SMALL)).color(TEXT));
                                        if !msg.is_empty() {
                                            ui.label(RichText::new(msg).font(plain(SMALL)).color(DIM));
                                        }
                                    });
                                }
                            }
                            Err(e) => {
                                ui.label(RichText::new(format!("Could not run preflight checks: {e}")).font(plain(SMALL)).color(RED));
                            }
                        }
                    }

                    if self.doctor.recover_loading {
                        ui.add_space(6.0);
                        ui.label(RichText::new("Scanning for untracked agents…").font(plain(SMALL)).color(AMBER));
                    } else if let Some(res) = &self.doctor.recover {
                        ui.add_space(8.0);
                        ui.label(RichText::new("RECOVER SCAN").font(bold(SMALL)).color(IDLE));
                        match res {
                            Ok(val) => {
                                let pretty = serde_json::to_string_pretty(val).unwrap_or_default();
                                ui.label(RichText::new(pretty).font(mono(SMALL)).color(DIM));
                            }
                            Err(e) => {
                                ui.label(RichText::new(e).font(plain(SMALL)).color(RED));
                            }
                        }
                    }
                });
            });
        if !open {
            core.apply(Op::Close(Panel::Doctor));
        }
    }

    fn draw_profiles(&mut self, ctx: &egui::Context, bounds: Rect, core: &mut Core, net: &Net) {
        if !core.is_open(Panel::Profiles) {
            return;
        }
        let mut open = true;
        egui::Window::new("Profile Scripts")
            .open(&mut open)
            .resizable(true)
            .default_width(540.0)
            .constrain_to(bounds)
            .show(ctx, |ui| {
                ui.horizontal(|ui| {
                    ui.label(RichText::new(format!("Built-in: {}", self.profiles.builtin.join(", "))).font(plain(SMALL)).color(DIM));
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if ui.add(Button::ghost("Refresh").size(Size::XSmall)).clicked() {
                            net.fetch_profiles();
                        }
                    });
                });
                ui.separator();
                ui.horizontal_wrapped(|ui| {
                    if ui.add(Button::ghost("+ New").size(Size::XSmall)).clicked() {
                        self.profiles.edit_name.clear();
                        self.profiles.edit_script = "#!/bin/sh\nset -eu\n".into();
                        self.profiles.status = None;
                    }
                    for cp in &self.profiles.custom {
                        let active = self.profiles.edit_name == cp.name;
                        let btn = if active { Button::primary(&cp.name).size(Size::XSmall) } else { Button::ghost(&cp.name).size(Size::XSmall) };
                        if ui.add(btn).clicked() {
                            self.profiles.edit_name = cp.name.clone();
                            self.profiles.edit_script = cp.script.clone();
                            self.profiles.status = None;
                        }
                    }
                });
                ui.add_space(6.0);
                field_input(ui, "Profile name", &mut self.profiles.edit_name, "my-script (lowercase, digits, hyphens)");
                ui.add(
                    egui::TextEdit::multiline(&mut self.profiles.edit_script)
                        .font(mono(12.5))
                        .desired_rows(12)
                        .desired_width(f32::INFINITY),
                );
                if let Some((msg, ok)) = &self.profiles.status {
                    ui.label(RichText::new(msg).font(plain(SMALL)).color(if *ok { GREEN } else { RED }));
                }
                ui.add_space(6.0);
                ui.horizontal(|ui| {
                    if ui.add(Button::primary("Save").size(Size::XSmall)).clicked() {
                        let name = self.profiles.edit_name.trim().to_owned();
                        if name.is_empty() {
                            self.profiles.status = Some(("Enter a profile name first.".into(), false));
                        } else {
                            net.save_profile(name, self.profiles.edit_script.clone());
                        }
                    }
                    if !self.profiles.edit_name.trim().is_empty()
                        && ui.add(Button::ghost(RichText::new("Delete").color(RED)).size(Size::XSmall)).clicked()
                    {
                        net.delete_profile(self.profiles.edit_name.trim().to_owned());
                    }
                });
            });
        if !open {
            core.apply(Op::Close(Panel::Profiles));
        }
    }

    fn draw_artifacts(&mut self, ctx: &egui::Context, bounds: Rect, core: &mut Core, net: &Net) {
        if !core.is_open(Panel::Artifacts) {
            return;
        }
        let mut open = true;
        let title = format!("Artifacts · {}", self.artifacts.session_name);
        egui::Window::new(title)
            .open(&mut open)
            .resizable(true)
            .default_width(560.0)
            .constrain_to(bounds)
            .show(ctx, |ui| {
                ui.horizontal(|ui| {
                    ui.label(RichText::new(&self.artifacts.session_id).font(mono(SMALL)).color(DIM));
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if ui.add(Button::ghost("Refresh").size(Size::XSmall)).clicked() {
                            net.fetch_artifacts_list(self.artifacts.session_id.clone());
                        }
                    });
                });
                ui.separator();
                match &self.artifacts.list {
                    None => {
                        ui.label(RichText::new("Loading artifacts…").font(plain(SMALL)).color(DIM));
                    }
                    Some(Err(e)) => {
                        ui.label(RichText::new(e).font(plain(SMALL)).color(RED));
                    }
                    Some(Ok(list)) => {
                        if list.entries.is_empty() {
                            ui.label(RichText::new("No artifacts found for this session.").font(plain(SMALL)).color(DIM));
                        } else {
                            if list.truncated {
                                ui.label(RichText::new("Showing first 250 entries.").font(plain(SMALL)).color(AMBER));
                            }
                            let mut pick: Option<String> = None;
                            let mut dl: Option<String> = None;
                            ScrollArea::vertical().id_salt("art_list").max_height(200.0).show(ui, |ui| {
                                for e in &list.entries {
                                    ui.horizontal(|ui| {
                                        let active = self.artifacts.preview_path.as_deref() == Some(e.path.as_str());
                                        if ui.selectable_label(active, RichText::new(&e.path).font(mono(SMALL))).clicked() {
                                            pick = Some(e.path.clone());
                                        }
                                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                            if ui.add(Button::ghost("Download").size(Size::XSmall)).clicked() {
                                                dl = Some(e.path.clone());
                                            }
                                            ui.label(RichText::new(data::bytes(Some(e.size), 0)).font(mono(SMALL)).color(DIM));
                                        });
                                    });
                                }
                            });
                            if let Some(p) = pick {
                                self.artifacts.preview_path = Some(p.clone());
                                self.artifacts.preview = None;
                                net.fetch_artifact_preview(self.artifacts.session_id.clone(), p);
                            }
                            if let Some(p) = dl {
                                net.download_artifact(&self.artifacts.session_id, &p);
                            }
                        }
                    }
                }
                if let Some(path) = &self.artifacts.preview_path {
                    ui.separator();
                    ui.label(RichText::new(path).font(bold(SMALL)).color(CYAN));
                    ScrollArea::vertical().id_salt("art_prev").max_height(220.0).show(ui, |ui| match &self.artifacts.preview {
                        None => {
                            ui.label(RichText::new("Loading preview…").font(plain(SMALL)).color(DIM));
                        }
                        Some(Err(e)) => {
                            ui.label(RichText::new(e).font(plain(SMALL)).color(RED));
                        }
                        Some(Ok(prev)) => {
                            if prev.truncated {
                                ui.label(RichText::new("Preview truncated at 32 KiB.").font(plain(SMALL)).color(AMBER));
                            }
                            ui.label(RichText::new(&prev.text).font(mono(12.0)).color(TEXT));
                        }
                    });
                }
            });
        if !open {
            core.apply(Op::Close(Panel::Artifacts));
        }
    }

    fn draw_timeline(&mut self, ctx: &egui::Context, bounds: Rect, core: &mut Core, net: &Net) {
        if !core.is_open(Panel::Timeline) {
            return;
        }
        let mut open = true;
        let title = format!("Timeline · {}", self.timeline.session_name);
        egui::Window::new(title)
            .open(&mut open)
            .resizable(true)
            .default_width(480.0)
            .constrain_to(bounds)
            .show(ctx, |ui| {
                ui.horizontal(|ui| {
                    ui.label(RichText::new(&self.timeline.session_id).font(mono(SMALL)).color(DIM));
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if ui.add(Button::ghost("Refresh").size(Size::XSmall)).clicked() {
                            net.fetch_timeline(self.timeline.session_id.clone());
                        }
                    });
                });
                ui.separator();
                ScrollArea::vertical().max_height(360.0).show(ui, |ui| match &self.timeline.items {
                    None => {
                        ui.label(RichText::new("Loading timeline…").font(plain(SMALL)).color(DIM));
                    }
                    Some(Err(e)) => {
                        ui.label(RichText::new(e).font(plain(SMALL)).color(RED));
                    }
                    Some(Ok(items)) if items.is_empty() => {
                        ui.label(RichText::new("No timeline events recorded.").font(plain(SMALL)).color(DIM));
                    }
                    Some(Ok(items)) => {
                        for ev in items.iter().rev() {
                            ui.horizontal_wrapped(|ui| {
                                ui.label(RichText::new(&ev.time).font(mono(11.5)).color(DIM));
                                ui.label(RichText::new(&ev.action).font(plain(SMALL)).color(TEXT));
                                if let Some(code) = ev.exit_code {
                                    ui.label(RichText::new(format!("exit {code}")).font(mono(11.5)).color(if code == 0 { GREEN } else { RED }));
                                }
                            });
                        }
                    }
                });
            });
        if !open {
            core.apply(Op::Close(Panel::Timeline));
        }
    }

    fn draw_logs(&mut self, ctx: &egui::Context, bounds: Rect, core: &mut Core, net: &Net) {
        if !core.is_open(Panel::Logs) {
            return;
        }
        let mut open = true;
        egui::Window::new("Server Logs")
            .open(&mut open)
            .resizable(true)
            .default_width(600.0)
            .constrain_to(bounds)
            .show(ctx, |ui| {
                let mut run = false;
                ui.horizontal(|ui| {
                    let inp = Input::new(&mut self.logs.query).placeholder("Search logs…").size(Size::Small).show(ui);
                    if inp.response.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter)) {
                        run = true;
                    }
                    egui::ComboBox::from_id_salt("log_level")
                        .selected_text(if self.logs.level.is_empty() { "all levels" } else { &self.logs.level })
                        .show_ui(ui, |ui| {
                            for lv in ["", "debug", "info", "warn", "error"] {
                                if ui.selectable_value(&mut self.logs.level, lv.into(), if lv.is_empty() { "all levels" } else { lv }).changed() {
                                    run = true;
                                }
                            }
                        });
                    if ui.add(Button::primary("Search").size(Size::XSmall)).clicked() {
                        run = true;
                    }
                });
                if run {
                    net.fetch_logs(&self.logs.query, &self.logs.level);
                }
                ui.separator();
                ScrollArea::vertical().max_height(380.0).show(ui, |ui| match &self.logs.resp {
                    None => {
                        ui.label(RichText::new("Press Search to load recent server logs.").font(plain(SMALL)).color(DIM));
                    }
                    Some(Err(e)) => {
                        ui.label(RichText::new(e).font(plain(SMALL)).color(RED));
                    }
                    Some(Ok(resp)) => {
                        if resp.more {
                            ui.label(RichText::new("Showing newest 100 matching lines.").font(plain(SMALL)).color(AMBER));
                        }
                        for row in &resp.items {
                            let col = match row.level.as_str() {
                                "error" => RED,
                                "warn" => AMBER,
                                "debug" => DIM,
                                _ => CYAN,
                            };
                            let ts = row.ts.as_deref().unwrap_or("n/a");
                            let route = row.route.as_deref().unwrap_or("");
                            let err = row.error.as_deref().unwrap_or("");
                            ui.horizontal_wrapped(|ui| {
                                ui.label(RichText::new(ts).font(mono(11.0)).color(DIM));
                                ui.label(RichText::new(&row.level).font(mono(11.0)).color(col));
                                ui.label(RichText::new(&row.msg).font(plain(SMALL)).color(TEXT));
                                if !route.is_empty() {
                                    ui.label(RichText::new(route).font(mono(11.0)).color(DIM));
                                }
                                if !err.is_empty() {
                                    ui.label(RichText::new(err).font(mono(11.0)).color(RED));
                                }
                            });
                        }
                    }
                });
            });
        if !open {
            core.apply(Op::Close(Panel::Logs));
        }
    }

    fn draw_history(&mut self, ctx: &egui::Context, bounds: Rect, core: &mut Core, net: &Net, selected_id: Option<&str>) {
        if !core.is_open(Panel::History) {
            return;
        }
        let mut open = true;
        egui::Window::new("Metric History")
            .open(&mut open)
            .resizable(true)
            .default_width(540.0)
            .constrain_to(bounds)
            .show(ctx, |ui| {
                let mut reload = false;
                ui.horizontal(|ui| {
                    for r in ["1h", "6h", "24h", "7d"] {
                        let btn = if self.history.range == r { Button::primary(r).size(Size::XSmall) } else { Button::ghost(r).size(Size::XSmall) };
                        if ui.add(btn).clicked() {
                            self.history.range = r.into();
                            reload = true;
                        }
                    }
                    ui.separator();
                    for m in ["cpu", "mem", "disk", "net"] {
                        let btn = if self.history.metric == m { Button::primary(m).size(Size::XSmall) } else { Button::ghost(m).size(Size::XSmall) };
                        if ui.add(btn).clicked() {
                            self.history.metric = m.into();
                            reload = true;
                        }
                    }
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if ui.add(Button::ghost("Refresh").size(Size::XSmall)).clicked() {
                            reload = true;
                        }
                    });
                });
                if reload {
                    let ids: Vec<String> = selected_id.into_iter().map(ToOwned::to_owned).collect();
                    net.fetch_history(&self.history.range, &self.history.metric, &ids);
                }
                ui.separator();
                match &self.history.resp {
                    None => {
                        ui.label(RichText::new("Loading metric history…").font(plain(SMALL)).color(DIM));
                    }
                    Some(Err(e)) => {
                        ui.label(RichText::new(e).font(plain(SMALL)).color(RED));
                    }
                    Some(Ok(hist)) => {
                        // Draw sparkline chart across buckets
                        let (rect, _) = ui.allocate_exact_size(vec2(ui.available_width().max(200.0), 120.0), egui::Sense::hover());
                        let p = ui.painter_at(rect);
                        p.rect_filled(rect, 4.0, NIGHT);
                        p.rect_stroke(rect, 4.0, Stroke::new(1.0, SEAM), egui::StrokeKind::Inside);
                        let max_v = hist.points.iter().filter_map(|pt| pt.value).fold(0.0f64, f64::max).max(1.0);
                        let buckets = hist.buckets.max(2) as f32;
                        let mut prev: Option<egui::Pos2> = None;
                        for pt in &hist.points {
                            if let Some(v) = pt.value {
                                let x = rect.left() + 6.0 + (pt.bucket as f32 / (buckets - 1.0)) * (rect.width() - 12.0);
                                let y = rect.bottom() - 6.0 - ((v / max_v).clamp(0.0, 1.0) as f32) * (rect.height() - 12.0);
                                let cur = pos2(x, y);
                                if let Some(pr) = prev
                                    && cur.x >= pr.x
                                {
                                    p.line_segment([pr, cur], Stroke::new(1.8, CYAN));
                                }
                                prev = Some(cur);
                            } else {
                                prev = None;
                            }
                        }
                        ui.add_space(6.0);
                        ui.label(RichText::new(format!("{} points · {} alert(s)", hist.points.len(), hist.events.len())).font(mono(SMALL)).color(DIM));
                        ScrollArea::vertical().max_height(160.0).show(ui, |ui| {
                            for ev in hist.events.iter().rev().take(30) {
                                ui.label(RichText::new(format!("[{}] {} — {}", ev.kind, ev.id, ev.detail)).font(mono(11.5)).color(AMBER));
                            }
                        });
                    }
                }
            });
        if !open {
            core.apply(Op::Close(Panel::History));
        }
    }

    fn draw_nomad(&mut self, ctx: &egui::Context, bounds: Rect, core: &mut Core, meta: &Meta, net: &Net) {
        if !core.is_open(Panel::Nomad) {
            return;
        }
        let mut open = true;
        if self.nomad.selected_job.is_empty()
            && let Some(first) = meta.nomad_jobs.first()
        {
            self.nomad.selected_job = first.clone();
        }
        egui::Window::new("Nomad Catalog")
            .open(&mut open)
            .resizable(true)
            .default_width(500.0)
            .constrain_to(bounds)
            .show(ctx, |ui| {
                ui.horizontal(|ui| {
                    egui::ComboBox::from_id_salt("nomad_job")
                        .selected_text(&self.nomad.selected_job)
                        .show_ui(ui, |ui| {
                            for j in &meta.nomad_jobs {
                                if ui.selectable_value(&mut self.nomad.selected_job, j.clone(), j).changed() {
                                    net.fetch_nomad_status(j.clone());
                                }
                            }
                        });
                    if ui.add(Button::ghost("Status").size(Size::XSmall)).clicked() {
                        net.fetch_nomad_status(self.nomad.selected_job.clone());
                    }
                    if ui.add(Button::primary("Run").size(Size::XSmall)).clicked() {
                        net.nomad_action(self.nomad.selected_job.clone(), "run".into());
                    }
                    if ui.add(Button::ghost(RichText::new("Stop").color(RED)).size(Size::XSmall)).clicked() {
                        net.nomad_action(self.nomad.selected_job.clone(), "stop".into());
                    }
                });
                ui.separator();
                ScrollArea::vertical().max_height(320.0).show(ui, |ui| match &self.nomad.status {
                    None => {
                        ui.label(RichText::new("Press Status to query Nomad.").font(plain(SMALL)).color(DIM));
                    }
                    Some(Err(e)) => {
                        ui.label(RichText::new(e).font(plain(SMALL)).color(RED));
                    }
                    Some(Ok(v)) => {
                        ui.label(RichText::new(serde_json::to_string_pretty(v).unwrap_or_default()).font(mono(11.5)).color(TEXT));
                    }
                });
            });
        if !open {
            core.apply(Op::Close(Panel::Nomad));
        }
    }

    fn draw_activity(&mut self, ctx: &egui::Context, bounds: Rect, core: &mut Core) {
        if !core.is_open(Panel::Activity) {
            return;
        }
        self.activity.unseen = 0;
        let mut open = true;
        egui::Window::new("Activity")
            .open(&mut open)
            .resizable(true)
            .default_width(420.0)
            .constrain_to(bounds)
            .show(ctx, |ui| {
                ui.horizontal(|ui| {
                    ui.label(RichText::new(format!("{} event(s)", self.activity.entries.len())).font(mono(SMALL)).color(DIM));
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if ui.add(Button::ghost("Clear").size(Size::XSmall)).clicked() {
                            self.activity.entries.clear();
                        }
                    });
                });
                ui.separator();
                if self.activity.entries.is_empty() {
                    ui.label(RichText::new("No fleet transitions or alerts recorded yet.").font(plain(SMALL)).color(DIM));
                } else {
                    ScrollArea::vertical().max_height(340.0).show(ui, |ui| {
                        for e in &self.activity.entries {
                            let col = match e.severity {
                                2 => RED,
                                1 => AMBER,
                                _ => TEXT,
                            };
                            ui.horizontal_wrapped(|ui| {
                                ui.label(RichText::new(&e.when).font(mono(11.0)).color(DIM));
                                ui.label(RichText::new(&e.message).font(plain(SMALL)).color(col));
                            });
                        }
                    });
                }
            });
        if !open {
            core.apply(Op::Close(Panel::Activity));
        }
    }

    fn draw_resources(&mut self, ctx: &egui::Context, bounds: Rect, core: &mut Core, fleet: &[Machine], fleet_run: &Run) {
        if !core.is_open(Panel::Resources) {
            return;
        }
        let mut open = true;
        egui::Window::new("Fleet Resources & Summary")
            .open(&mut open)
            .resizable(true)
            .default_width(500.0)
            .constrain_to(bounds)
            .show(ctx, |ui| {
                ScrollArea::vertical().max_height(460.0).show(ui, |ui| {
                    ui.horizontal(|ui| {
                        let rate = fleet_run.rate().map_or_else(|| NA.to_owned(), |r| data::count(Some(r)));
                        ui.label(RichText::new(rate).font(bold(FIGURE)).color(CYAN));
                        ui.label(RichText::new("tok/s fleet-wide").font(plain(SMALL)).color(DIM));
                    });
                    ui.label(
                        RichText::new(format!(
                            "{} machines · {} reviews ({} ok, {} fail, {} active) · {} tokens",
                            fleet.len(),
                            data::grouped(Some(fleet_run.reviews)),
                            data::grouped(Some(fleet_run.ok)),
                            data::grouped(Some(fleet_run.failed)),
                            data::grouped(Some(fleet_run.in_flight)),
                            data::count(Some(fleet_run.tokens))
                        ))
                        .font(mono(SMALL))
                        .color(DIM),
                    );
                    ui.separator();

                    ui.label(RichText::new("BY STATE").font(bold(SMALL)).color(IDLE));
                    ui.horizontal_wrapped(|ui| {
                        for l in Lamp::ALL {
                            ui.label(RichText::new(format!("{}: {}", l.name(), core.lamp_count(l))).font(mono(SMALL)).color(TEXT));
                            ui.add_space(8.0);
                        }
                    });
                    ui.add_space(6.0);

                    let mut by_backend: BTreeMap<&str, usize> = BTreeMap::new();
                    let mut by_profile: BTreeMap<&str, usize> = BTreeMap::new();
                    for m in fleet {
                        *by_backend.entry(&m.item.backend).or_default() += 1;
                        *by_profile.entry(&m.item.profile).or_default() += 1;
                    }
                    ui.label(RichText::new("BY BACKEND").font(bold(SMALL)).color(IDLE));
                    ui.horizontal_wrapped(|ui| {
                        for (k, v) in by_backend {
                            ui.label(RichText::new(format!("{k}: {v}")).font(mono(SMALL)).color(TEXT));
                            ui.add_space(8.0);
                        }
                    });
                    ui.add_space(6.0);

                    ui.label(RichText::new("BY PROFILE").font(bold(SMALL)).color(IDLE));
                    ui.horizontal_wrapped(|ui| {
                        for (k, v) in by_profile {
                            ui.label(RichText::new(format!("{k}: {v}")).font(mono(SMALL)).color(TEXT));
                            ui.add_space(8.0);
                        }
                    });

                    if !fleet_run.by_agent.is_empty() {
                        ui.add_space(6.0);
                        ui.label(RichText::new("BY AGENT").font(bold(SMALL)).color(IDLE));
                        for (agent, st) in &fleet_run.by_agent {
                            ui.horizontal(|ui| {
                                ui.label(RichText::new(agent).font(plain(SMALL)).color(TEXT));
                                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                    ui.label(
                                        RichText::new(format!("{} rev · {} tok", data::grouped(Some(st.reviews)), data::count(Some(st.tokens))))
                                            .font(mono(SMALL))
                                            .color(CYAN),
                                    );
                                });
                            });
                        }
                    }

                    let mut top: Vec<(usize, f64)> = fleet
                        .iter()
                        .enumerate()
                        .filter_map(|(i, m)| m.rate().map(|r| (i, r)))
                        .collect();
                    top.sort_by(|a, b| b.1.total_cmp(&a.1));
                    if !top.is_empty() {
                        ui.add_space(6.0);
                        ui.label(RichText::new("TOP THROUGHPUT").font(bold(SMALL)).color(IDLE));
                        for (idx, r) in top.into_iter().take(10) {
                            let m = &fleet[idx];
                            ui.horizontal(|ui| {
                                if ui.selectable_label(false, RichText::new(&m.name).font(plain(SMALL))).clicked() {
                                    core.apply(Op::Select(idx as u16));
                                    core.dirty.reveal = true;
                                }
                                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                    ui.label(RichText::new(format!("{} tok/s", data::count(Some(r)))).font(mono(SMALL)).color(CYAN));
                                });
                            });
                        }
                    }
                });
            });
        if !open {
            core.apply(Op::Close(Panel::Resources));
        }
    }

    fn draw_rename(&mut self, ctx: &egui::Context, net: &Net) {
        let Some((id, current, mut draft)) = self.rename.take() else { return };
        let mut open = true;
        let mut submit = false;
        let mut cancel = false;
        egui::Window::new(format!("Rename {current}"))
            .open(&mut open)
            .collapsible(false)
            .resizable(false)
            .show(ctx, |ui| {
                let inp = Input::new(&mut draft).placeholder("new-session-name").size(Size::Small).show(ui);
                if inp.response.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter)) {
                    submit = true;
                }
                ui.add_space(6.0);
                ui.horizontal(|ui| {
                    if ui.add(Button::primary("Rename").size(Size::XSmall)).clicked() {
                        submit = true;
                    }
                    if ui.add(Button::ghost("Cancel").size(Size::XSmall)).clicked() {
                        cancel = true;
                    }
                });
            });
        if submit {
            let trimmed = draft.trim().to_owned();
            if !trimmed.is_empty() {
                net.rename_session(id, trimmed);
            }
        } else if open && !cancel {
            self.rename = Some((id, current, draft));
        }
    }

    fn draw_kill_confirm(&mut self, ctx: &egui::Context, net: &Net) {
        let Some((id, pid, comm, started)) = self.kill_proc.clone() else { return };
        let mut open = true;
        let resp = AlertDialog::new("confirm_kill_proc")
            .title(format!("Kill {comm} (PID {pid})?"))
            .description(format!("Sends SIGTERM to process {pid} ({comm}) on session {id}."))
            .confirm()
            .destructive()
            .ok_text("Kill process")
            .cancel_text("Cancel")
            .show(ctx, &mut open);
        match resp.action {
            Some(AlertDialogAction::Ok) => {
                net.kill_process(id, pid, started);
                self.kill_proc = None;
            }
            Some(AlertDialogAction::Cancel) => self.kill_proc = None,
            None if !open => self.kill_proc = None,
            None => {}
        }
    }

    fn draw_prune_confirm(&mut self, ctx: &egui::Context, core: &mut Core, net: &Net) {
        if !core.is_open(Panel::Prune) {
            return;
        }
        let mut open = true;
        let resp = AlertDialog::new("confirm_prune")
            .title("Prune old sessions?")
            .description("Removes stopped and archived session records from local sortie state.")
            .confirm()
            .destructive()
            .ok_text("Prune")
            .cancel_text("Cancel")
            .show(ctx, &mut open);
        match resp.action {
            Some(AlertDialogAction::Ok) => {
                net.prune_sessions();
                core.apply(Op::Close(Panel::Prune));
            }
            Some(AlertDialogAction::Cancel) => core.apply(Op::Close(Panel::Prune)),
            None if !open => core.apply(Op::Close(Panel::Prune)),
            None => {}
        }
    }
}

fn field_input(ui: &mut Ui, label: &str, value: &mut String, placeholder: &str) {
    ui.horizontal(|ui| {
        ui.label(RichText::new(label).font(plain(SMALL)).color(DIM));
        Input::new(value).placeholder(placeholder).size(Size::Small).show(ui);
    });
}
