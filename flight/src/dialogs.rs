//! All modal dialogs and fleet tool windows for the Flight deck:
//! Launch (with Clone), Provisioning queue, Preflight (Doctor & Recover), Custom Profiles editor,
//! Session Artifacts, Session Timeline, Server Logs search, Metric History, Nomad catalog,
//! Activity feed, Rename, Kill process, and Prune confirmation.

use std::collections::BTreeMap;

use egui::{Align, Align2, Color32, Frame, Id, Layout, Margin, Rect, RichText, ScrollArea, Stroke, Ui, pos2, vec2};
use fastframe_ui::{AlertDialog, AlertDialogAction, Button, Icon, Input, NumberInput, Picker, Size, Toggle};
use serde::{Deserialize, Serialize};

use crate::core::{Core, Lamp, Op, Panel};
use crate::data::{
    self, ArtifactList, ArtifactPreview, CustomProfile, DoctorReport, HistoryResult, LogsResp, Machine, Meta, NA, ProvisionJob, Run, TimelineEvent,
};
use crate::net::Net;
use crate::theme::{AMBER, BODY, CYAN, DIM, GREEN, MenuField, NIGHT, RED, SEAM, SMALL, TEXT, TITLE, beacon, bold, choice, clipped, figure, icon_button, kv_row, mono, pick, plain, primary, scroll_in_margin, section_heading, text, tinted};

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

    /// The lifetime in the seconds `POST /api/provisioning` takes. A plain number counts seconds.
    fn ttl_seconds(&self) -> Result<Option<u64>, String> {
        let text = self.ttl.trim();
        if text.is_empty() {
            return Ok(None);
        }
        data::span_seconds(text).map(Some).ok_or_else(|| "Lifetime must be a number with s, m, h or d, such as 90m.".into())
    }

    fn save_preset(&mut self) {
        let name = self.preset_name.trim().to_owned();
        if name.is_empty() {
            self.status = Some(("Enter a preset name first.".into(), false));
            return;
        }
        let spec = self.build_spec();
        if let Some(existing) = self.presets.iter_mut().find(|p| p.name == name) {
            existing.spec = spec;
        } else {
            self.presets.push(LaunchPreset { name: name.clone(), spec });
        }
        save_presets(&self.presets);
        self.preset_name.clear();
        self.status = Some((format!("Saved preset {name}"), true));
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
        if let Ok(Some(seconds)) = self.ttl_seconds() {
            spec.insert("ttlSeconds".into(), seconds.into());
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
        self.ttl = spec.get("ttlSeconds").and_then(serde_json::Value::as_u64).map(|n| format!("{n}s")).unwrap_or_default();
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
    pub recover: Option<Result<data::Untracked, String>>,
}

#[derive(Default)]
pub struct ProfilesState {
    pub builtin: Vec<String>,
    pub custom: Vec<CustomProfile>,
    pub edit_name: String,
    pub edit_script: String,
    pub status: Option<(String, bool)>,
}

impl ProfilesState {
    /// Gives an empty editor the first lines of a script.
    pub fn start(&mut self) {
        if self.edit_name.is_empty() && self.edit_script.is_empty() {
            self.edit_script = NEW_SCRIPT.into();
        }
    }
}

const NEW_SCRIPT: &str = "#!/bin/sh\nset -eu\n";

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
    /// The session `resp` was asked for.
    pub of: String,
    pub range: String,
    pub metric: String,
    pub resp: Option<Result<HistoryResult, String>>,
}

impl Default for HistoryState {
    fn default() -> Self {
        Self { of: String::new(), range: "24h".into(), metric: "cpu".into(), resp: None }
    }
}

#[derive(Default)]
pub struct NomadState {
    pub selected_job: String,
    pub status: Option<Result<data::NomadStatus, String>>,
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

    /// A question is open that takes the keys.
    pub fn asks(&self, core: &Core) -> bool {
        self.rename.is_some() || self.kill_proc.is_some() || core.is_open(Panel::Prune)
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
        let open = tool_window(ctx, bounds, Panel::Launch, "Launch machine", 480.0, |ui| {
            if !self.launch.presets.is_empty() {
                let mut apply_idx: Option<usize> = None;
                let mut del_idx: Option<usize> = None;
                row(ui, "Presets", |ui| {
                    ui.horizontal_wrapped(|ui| {
                        for (i, pr) in self.launch.presets.iter().enumerate() {
                            if ui.add(Button::new(&pr.name).size(Size::XSmall)).clicked() {
                                apply_idx = Some(i);
                            }
                            if ui.add(tinted("×", DIM, false)).on_hover_text(format!("Delete preset {}", pr.name)).clicked() {
                                del_idx = Some(i);
                            }
                        }
                    });
                });
                if let Some(i) = apply_idx {
                    let spec = self.launch.presets[i].spec.clone();
                    self.launch.apply_spec(&spec);
                    self.launch.status = Some((format!("Loaded preset {}", self.launch.presets[i].name), true));
                }
                if let Some(i) = del_idx {
                    self.launch.presets.remove(i);
                    save_presets(&self.launch.presets);
                }
            }
            row(ui, "Preset name", |ui| {
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    let save = ui.add(Button::new("Save preset").size(Size::Small)).clicked();
                    Input::new(&mut self.launch.preset_name)
                        .accessibility_label("Preset name")
                        .placeholder("a name for this form")
                        .size(Size::Small)
                        .width(ui.available_width())
                        .show(ui);
                    if save {
                        self.launch.save_preset();
                    }
                });
            });
            ui.separator();
            scroll(ui, bounds, 500.0, |ui| {
                ui.spacing_mut().item_spacing.y = 8.0;
                row(ui, "Backend", |ui| menu(ui, "launch_backend", "Backend", &mut self.launch.backend, None, &meta.backends));
                row(ui, "Profile", |ui| {
                    let was = (!self.launch.profile_file.is_empty(), if self.launch.profile_file.is_empty() { &self.launch.profile } else { &self.launch.profile_file }.clone());
                    let mut chosen = was.clone();
                    let picker = Picker::new("launch_profile", &mut chosen)
                        .items(meta.profiles.iter().map(|p| ((false, p.clone()), p.clone())))
                        .items(self.profiles.custom.iter().map(|c| ((true, c.path.clone()), format!("{} (script)", c.name))))
                        .placeholder("choose…")
                        .label("Profile")
                        .style(&MenuField)
                        .size(Size::Small)
                        .width(ui.available_width());
                    pick(ui, picker);
                    if chosen != was {
                        (self.launch.profile, self.launch.profile_file) = if chosen.0 { (String::new(), chosen.1) } else { (chosen.1, String::new()) };
                    }
                });
                if self.launch.backend == "ssh" {
                    field_input(ui, "SSH host", &mut self.launch.host, "user@host:22");
                }
                if self.launch.backend == "provider" {
                    field_input(ui, "Provider", &mut self.launch.provider, "name of sortie-provider-NAME");
                }
                field_input(ui, "Checkout", &mut self.launch.dir, "/home/you/src/project");
                if meta.session_name {
                    field_input(ui, "Session name", &mut self.launch.name, "optional, for one machine");
                }
                row(ui, "Machines", |ui| {
                    let most = meta.launch_limits.as_ref().and_then(|l| l.max_machines).unwrap_or(20).clamp(1, 20);
                    ui.add(
                        NumberInput::new(&mut self.launch.copies)
                            .range(1.0..=f64::from(most))
                            .accessibility_label("Machines")
                            .size(Size::Small)
                            .width(120.0),
                    );
                });
                if meta.workload_ttl {
                    let most = meta.launch_limits.as_ref().and_then(|l| l.max_ttl_seconds);
                    let hint = most.map_or_else(|| "optional, such as 90m or 2h".into(), |s| format!("at most {s}s, such as 90m or 2h"));
                    field_input(ui, "Lifetime", &mut self.launch.ttl, &hint);
                }
                if !meta.rendezvous.is_empty() && self.launch.backend != "ssh" && self.launch.backend != "provider" {
                    row(ui, "Rendezvous", |ui| {
                        menu(ui, "launch_rv", "Rendezvous", &mut self.launch.rendezvous, Some("default"), &meta.rendezvous);
                    });
                }
                if self.launch.backend == "grok" && (meta.no_hold || meta.hold) {
                    let modes: Vec<String> = [(meta.no_hold, "no-hold"), (meta.hold, "hold")].into_iter().filter(|m| m.0).map(|m| m.1.into()).collect();
                    row(ui, "Agent hold", |ui| menu(ui, "launch_hold", "Agent hold", &mut self.launch.hold_mode, Some("default"), &modes));
                }
                if meta.labels {
                    field_lines(ui, "Labels", &mut self.launch.labels, "KEY=VALUE, one per line", 2);
                }
                if self.launch.backend != "ssh" && self.launch.backend != "provider" {
                    field_lines(ui, "Instructions", &mut self.launch.message, "optional, for the cloud agent", 2);
                }
                field_lines(ui, "Arguments", &mut self.launch.args, "optional, for the profile, one per line", 2);
                let keep = Toggle::new(&mut self.launch.keep, "Keep the VM after the profile exits").size(Size::Small);
                unlabelled(ui, |ui| ui.add(keep));
            });
            ui.separator();
            ui.horizontal(|ui| {
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if ui.add(primary("Launch").size(Size::Small)).clicked() {
                        match self.launch.ttl_seconds() {
                            Err(why) => self.launch.status = Some((why, false)),
                            Ok(_) => {
                                let spec = self.launch.build_spec();
                                self.launch.status = Some(("Adding to the launch queue…".into(), true));
                                net.submit_launch(spec, self.launch.copies.max(1));
                            }
                        }
                    }
                    if ui.add(Button::new("Queue").size(Size::Small)).clicked() {
                        core.apply(Op::Open(Panel::Queue));
                        net.fetch_provisioning();
                    }
                    if let Some((msg, ok)) = &self.launch.status {
                        ui.with_layout(Layout::left_to_right(Align::Center).with_main_wrap(true), |ui| note(ui, msg, if *ok { GREEN } else { RED }));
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
        let open = tool_window(ctx, bounds, Panel::Queue, "Provisioning queue", 440.0, |ui| {
            if bar(ui, &data::counted(self.queue_jobs.len(), "job"), "Refresh") {
                net.fetch_provisioning();
            }
            if self.queue_jobs.is_empty() {
                note(ui, "No active or recent launches.", DIM);
                return;
            }
            scroll(ui, bounds, 380.0, |ui| {
                for job in &self.queue_jobs {
                    let active = job.copies.iter().any(|c| c.state == "queued" || c.state == "running");
                    ui.horizontal(|ui| {
                        ui.set_min_height(24.0);
                        ui.label(RichText::new(&job.from).font(bold(BODY)).color(TEXT));
                        ui.label(RichText::new(data::prefix(&job.id, 8)).font(mono(SMALL)).color(DIM));
                        if active {
                            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                if ui.add(tinted("Cancel", RED, true)).clicked() {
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
                        ui.horizontal_top(|ui| {
                            for (width, word, color) in [(16.0, (i + 1).to_string(), DIM), (56.0, c.state.clone(), col)] {
                                ui.allocate_ui(vec2(width, 15.0), |ui| {
                                    ui.set_min_width(width);
                                    note(ui, word, color);
                                });
                            }
                            if let Some(detail) = c.session.as_deref().or(c.message.as_deref()) {
                                ui.vertical(|ui| note(ui, detail, TEXT));
                            }
                        });
                    }
                    ui.add_space(8.0);
                }
            });
        });
        if !open {
            core.apply(Op::Close(Panel::Queue));
        }
    }

    fn draw_doctor(&mut self, ctx: &egui::Context, bounds: Rect, core: &mut Core, meta: &Meta, net: &Net) {
        if !core.is_open(Panel::Doctor) {
            return;
        }
        let open = tool_window(ctx, bounds, Panel::Doctor, "Preflight & Recover", 500.0, |ui| {
            row(ui, "Backend", |ui| menu(ui, "doc_backend", "Backend", &mut self.doctor.backend, Some("any backend"), &meta.backends));
            row(ui, "Profile", |ui| menu(ui, "doc_profile", "Profile", &mut self.doctor.profile, Some("any profile"), &meta.profiles));
            if self.doctor.backend == "ssh" {
                field_input(ui, "SSH host", &mut self.doctor.host, "user@host:22");
            }
            if self.doctor.backend == "provider" {
                field_input(ui, "Provider", &mut self.doctor.provider, "name of sortie-provider-NAME");
            }
            field_input(ui, "Checkout", &mut self.doctor.dir, "optional, /home/you/src/project");
            if meta.doctor_all {
                unlabelled(ui, |ui| ui.add(Toggle::new(&mut self.doctor.all, "Check every backend").size(Size::Small)));
            }
            unlabelled(ui, |ui| {
                if ui.add(primary("Run checks").size(Size::Small)).clicked() {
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
                if meta.recover && ui.add(Button::new("Scan untracked agents").size(Size::Small)).clicked() {
                    self.doctor.recover_loading = true;
                    net.fetch_recover();
                }
            });
            if !self.doctor.loading && self.doctor.report.is_none() && !self.doctor.recover_loading && self.doctor.recover.is_none() {
                return;
            }
            ui.separator();
            scroll(ui, bounds, 340.0, |ui| {
                if self.doctor.loading {
                    note(ui, "Running the checks…", AMBER);
                } else if let Some(res) = &self.doctor.report {
                    match res {
                        Ok(rep) => {
                            if rep.checks.is_empty() {
                                note(ui, "No checks came back.", DIM);
                            }
                            for c in &rep.checks {
                                let lamp = match c.status.as_str() {
                                    "ok" | "pass" => Lamp::Running,
                                    "warn" | "warning" => Lamp::Caution,
                                    "fail" | "error" => Lamp::Failed,
                                    _ => Lamp::Idle,
                                };
                                let msg = c.message.as_deref().or(c.detail.as_deref()).unwrap_or("");
                                ui.horizontal_top(|ui| {
                                    lamp_mark(ui, lamp).on_hover_text(&c.status);
                                    ui.vertical(|ui| {
                                        ui.label(RichText::new(&c.name).font(bold(SMALL)).color(TEXT));
                                        if !msg.is_empty() {
                                            note(ui, msg, DIM);
                                        }
                                    });
                                });
                                ui.add_space(6.0);
                            }
                        }
                        Err(e) => note(ui, format!("Could not run the checks: {e}"), RED),
                    }
                }
                if self.doctor.recover_loading {
                    ui.add_space(6.0);
                    note(ui, "Scanning for untracked Grok agents…", AMBER);
                } else if let Some(res) = &self.doctor.recover {
                    ui.add_space(6.0);
                    section_heading(ui, "Untracked agents");
                    match res {
                        Ok(found) if found.agents.is_empty() => note(ui, "None found.", DIM),
                        Ok(found) => {
                            for agent in &found.agents {
                                ui.horizontal(|ui| {
                                    lamp_mark(ui, Lamp::Caution);
                                    ui.label(RichText::new(agent).font(mono(SMALL)).color(TEXT));
                                });
                            }
                            note(ui, "Inspect or remove one with sortie rm --force <id>.", DIM);
                        }
                        Err(e) => note(ui, e, RED),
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
        let open = tool_window(ctx, bounds, Panel::Profiles, "Profile scripts", 540.0, |ui| {
            if bar(ui, &format!("Built in: {}", self.profiles.builtin.join(", ")), "Refresh") {
                net.fetch_profiles();
            }
            ui.horizontal_wrapped(|ui| {
                for cp in &self.profiles.custom {
                    let on = self.profiles.edit_name == cp.name;
                    if choice(ui, &cp.name, on, "").clicked() {
                        self.profiles.edit_name = cp.name.clone();
                        self.profiles.edit_script = cp.script.clone();
                        self.profiles.status = None;
                    }
                }
                if ui.add(Button::new("New script").size(Size::Small)).clicked() {
                    self.profiles.edit_name.clear();
                    self.profiles.edit_script = NEW_SCRIPT.into();
                    self.profiles.status = None;
                }
            });
            field_input(ui, "Name", &mut self.profiles.edit_name, "lowercase letters, digits and hyphens");
            scroll(ui, bounds, 320.0, |ui| {
                ui.add(
                    egui::TextEdit::multiline(&mut self.profiles.edit_script)
                        .font(mono(12.5))
                        .margin(Margin::symmetric(10, 8))
                        .desired_rows(14)
                        .desired_width(f32::INFINITY),
                );
            });
            ui.horizontal(|ui| {
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if ui.add(primary("Save").size(Size::Small)).clicked() {
                        let name = self.profiles.edit_name.trim().to_owned();
                        if name.is_empty() {
                            self.profiles.status = Some(("Enter a name first.".into(), false));
                        } else {
                            net.save_profile(name, self.profiles.edit_script.clone());
                        }
                    }
                    let name = self.profiles.edit_name.trim();
                    if self.profiles.custom.iter().any(|c| c.name == name)
                        && ui.add(tinted("Delete", RED, true).size(Size::Small)).clicked()
                    {
                        net.delete_profile(name.to_owned());
                    }
                    if let Some((msg, ok)) = &self.profiles.status {
                        ui.with_layout(Layout::left_to_right(Align::Center).with_main_wrap(true), |ui| note(ui, msg, if *ok { GREEN } else { RED }));
                    }
                });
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
        let title = format!("Artifacts · {}", self.artifacts.session_name);
        let open = tool_window(ctx, bounds, Panel::Artifacts, &title, 560.0, |ui| {
            if bar(ui, &self.artifacts.session_id, "Refresh") {
                net.fetch_artifacts_list(self.artifacts.session_id.clone());
            }
            match &self.artifacts.list {
                None => note(ui, "Loading artifacts…", DIM),
                Some(Err(e)) => note(ui, e, RED),
                Some(Ok(list)) if list.entries.is_empty() => note(ui, "This session has no artifacts.", DIM),
                Some(Ok(list)) => {
                    if list.truncated {
                        note(ui, "Showing the first 250 entries.", AMBER);
                    }
                    let mut pick: Option<String> = None;
                    let mut dl: Option<String> = None;
                    scroll(ui, bounds, 200.0, |ui| {
                        for e in &list.entries {
                            ui.horizontal(|ui| {
                                let active = self.artifacts.preview_path.as_deref() == Some(e.path.as_str());
                                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                    if ui.add(Button::new("Download").size(Size::XSmall)).clicked() {
                                        dl = Some(e.path.clone());
                                    }
                                    note(ui, data::bytes(Some(e.size), 0), DIM);
                                    ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                                        let name = RichText::new(&e.path).font(mono(SMALL)).color(if active { TEXT } else { CYAN });
                                        if ui.add(egui::Link::new(name)).clicked() {
                                            pick = Some(e.path.clone());
                                        }
                                    });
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
            if let Some(path) = &self.artifacts.preview_path {
                ui.separator();
                ui.label(RichText::new(path).font(bold(SMALL)).color(TEXT));
                scroll(ui, bounds, 220.0, |ui| match &self.artifacts.preview {
                    None => note(ui, "Loading the preview…", DIM),
                    Some(Err(e)) => note(ui, e, RED),
                    Some(Ok(prev)) => {
                        if prev.truncated {
                            note(ui, "Showing the first 32 KiB.", AMBER);
                        }
                        ui.label(RichText::new(&prev.text).font(mono(SMALL)).color(TEXT));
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
        let title = format!("Timeline · {}", self.timeline.session_name);
        let open = tool_window(ctx, bounds, Panel::Timeline, &title, 480.0, |ui| {
            if bar(ui, &self.timeline.session_id, "Refresh") {
                net.fetch_timeline(self.timeline.session_id.clone());
            }
            scroll(ui, bounds, 360.0, |ui| match &self.timeline.items {
                None => note(ui, "Loading the timeline…", DIM),
                Some(Err(e)) => note(ui, e, RED),
                Some(Ok(items)) if items.is_empty() => note(ui, "Nothing recorded for this session.", DIM),
                Some(Ok(items)) => {
                    for ev in items.iter().rev() {
                        ui.horizontal_wrapped(|ui| {
                            note(ui, local_time(&ev.time), DIM);
                            note(ui, &ev.action, TEXT);
                            if let Some(code) = ev.exit_code {
                                note(ui, format!("exit {code}"), if code == 0 { GREEN } else { RED });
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
        let open = tool_window(ctx, bounds, Panel::Logs, "Server logs", 640.0, |ui| {
            let mut run = false;
            ui.horizontal(|ui| {
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if ui.add(primary("Search").size(Size::Small)).clicked() {
                        run = true;
                    }
                    let was = self.logs.level.clone();
                    let levels = ["debug", "info", "warn", "error"].map(String::from);
                    ui.allocate_ui(vec2(120.0, FIELD), |ui| menu(ui, "log_level", "Level", &mut self.logs.level, Some("all levels"), &levels));
                    run |= was != self.logs.level;
                    let field = Input::new(&mut self.logs.query)
                        .accessibility_label("Search the logs")
                        .placeholder("Search the logs")
                        .size(Size::Small)
                        .width(ui.available_width())
                        .show(ui);
                    if field.response.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter)) {
                        run = true;
                    }
                });
            });
            if run {
                net.fetch_logs(&self.logs.query, &self.logs.level);
            }
            ui.separator();
            scroll(ui, bounds, 420.0, |ui| match &self.logs.resp {
                None => note(ui, "Loading the recent lines…", DIM),
                Some(Err(e)) => note(ui, e, RED),
                Some(Ok(resp)) if resp.items.is_empty() => note(ui, "No line matches.", DIM),
                Some(Ok(resp)) => {
                    if resp.more {
                        note(ui, "Showing the newest 100 matching lines.", AMBER);
                    }
                    for line in &resp.items {
                        let col = match line.level.as_str() {
                            "error" => RED,
                            "warn" => AMBER,
                            "debug" => DIM,
                            _ => CYAN,
                        };
                        ui.horizontal_wrapped(|ui| {
                            note(ui, line.ts.as_deref().map_or_else(|| NA.to_owned(), local_time), DIM);
                            note(ui, &line.level, col);
                            note(ui, &line.msg, TEXT);
                            for (part, col) in [(&line.route, DIM), (&line.error, RED)] {
                                if let Some(part) = part.as_deref().filter(|p| !p.is_empty()) {
                                    ui.label(RichText::new(part).font(mono(SMALL)).color(col));
                                }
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
        let open = tool_window(ctx, bounds, Panel::History, "Metric history", 620.0, |ui| {
            let mut reload = false;
            let apart = ui.available_width() < 600.0;
            ui.horizontal(|ui| {
                ui.spacing_mut().item_spacing.x = 2.0;
                for (r, hint) in [("1h", "The last hour"), ("24h", "The last day"), ("7d", "The last week")] {
                    if choice(ui, r, self.history.range == r, hint).clicked() {
                        self.history.range = r.into();
                        reload = true;
                    }
                }
                if !apart {
                    ui.add_space(6.0);
                    ui.separator();
                    ui.add_space(6.0);
                    reload |= metric_tabs(ui, &mut self.history.metric);
                }
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    reload |= icon_button(ui, Icon::RefreshCw, "Refresh", false).clicked();
                });
            });
            if apart {
                ui.horizontal_wrapped(|ui| {
                    ui.spacing_mut().item_spacing = vec2(2.0, 2.0);
                    reload |= metric_tabs(ui, &mut self.history.metric);
                });
            }
            let Some(id) = selected_id else {
                note(ui, "Pick a machine to see its history.", DIM);
                return;
            };
            if reload || self.history.of != id {
                id.clone_into(&mut self.history.of);
                self.history.resp = None;
                net.fetch_history(&self.history.range, &self.history.metric, &[id.to_owned()]);
            }
            match &self.history.resp {
                None => note(ui, "Loading the history…", DIM),
                Some(Err(e)) => note(ui, e, RED),
                Some(Ok(hist)) => {
                    history_chart(ui, hist, &self.history.metric);
                    note(ui, format!("{} · {}", data::counted(hist.points.len(), "sample"), data::counted(hist.events.len(), "alert")), DIM);
                    scroll(ui, bounds, 160.0, |ui| {
                        for ev in hist.events.iter().rev().take(30) {
                            note(ui, format!("{} {}", clock(&js_sys::Date::new(&ev.at.into())), ev.detail), AMBER);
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
        if self.nomad.selected_job.is_empty()
            && let Some(first) = meta.nomad_jobs.first()
        {
            self.nomad.selected_job = first.clone();
        }
        let open = tool_window(ctx, bounds, Panel::Nomad, "Nomad catalog", 500.0, |ui| {
            let act = |ui: &mut Ui, job: &str| {
                if ui.add(tinted("Stop", RED, true).size(Size::Small)).clicked() {
                    net.nomad_action(job.to_owned(), "stop".into());
                }
                if ui.add(primary("Run").size(Size::Small)).clicked() {
                    net.nomad_action(job.to_owned(), "run".into());
                }
                if ui.add(Button::new("Status").size(Size::Small)).clicked() {
                    net.fetch_nomad_status(job.to_owned());
                }
            };
            let apart = narrow(ui);
            row_in(ui, "Job", Layout::right_to_left(Align::Center), |ui| {
                if !apart {
                    act(ui, &self.nomad.selected_job);
                }
                let was = self.nomad.selected_job.clone();
                menu(ui, "nomad_job", "Job", &mut self.nomad.selected_job, None, &meta.nomad_jobs);
                if was != self.nomad.selected_job {
                    net.fetch_nomad_status(self.nomad.selected_job.clone());
                }
            });
            if apart {
                ui.allocate_ui_with_layout(vec2(ui.available_width(), FIELD), Layout::right_to_left(Align::Center), |ui| act(ui, &self.nomad.selected_job));
            }
            ui.separator();
            scroll(ui, bounds, 320.0, |ui| match &self.nomad.status {
                None => note(ui, "Asking Nomad…", DIM),
                Some(Err(e)) => note(ui, e, RED),
                Some(Ok(status)) => nomad_status(ui, status),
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
        let open = tool_window(ctx, bounds, Panel::Activity, "Activity feed", 420.0, |ui| {
            if self.activity.entries.is_empty() {
                note(ui, "Nothing has changed since this page was opened.", DIM);
                return;
            }
            let clear = bar(ui, &data::counted(self.activity.entries.len(), "event"), "Clear");
            scroll(ui, bounds, 340.0, |ui| {
                for e in &self.activity.entries {
                    let col = match e.severity {
                        2 => RED,
                        1 => AMBER,
                        _ => TEXT,
                    };
                    ui.horizontal_wrapped(|ui| {
                        note(ui, &e.when, DIM);
                        note(ui, &e.message, col);
                    });
                }
            });
            if clear {
                self.activity.entries.clear();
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
        let open = tool_window(ctx, bounds, Panel::Resources, "Fleet resources", 440.0, |ui| {
            scroll(ui, bounds, 640.0, |ui| {
                figure(ui, &fleet_run.rate().map_or_else(|| NA.to_owned(), |r| data::count(Some(r))), "tok/s");
                kv_row(ui, "Machines", &data::grouped(Some(fleet.len() as f64)));
                kv_row(ui, "Reviews", &data::grouped(Some(fleet_run.reviews)));
                kv_row(
                    ui,
                    "Outcome",
                    &format!(
                        "{} ok, {} failed, {} active",
                        data::grouped(Some(fleet_run.ok)),
                        data::grouped(Some(fleet_run.failed)),
                        data::grouped(Some(fleet_run.in_flight))
                    ),
                );
                kv_row(ui, "Tokens", &data::count(Some(fleet_run.tokens)));

                ui.add_space(8.0);
                section_heading(ui, "By state");
                for l in Lamp::ALL {
                    let n = core.lamp_count(l);
                    if n > 0 {
                        ui.horizontal(|ui| {
                            lamp_mark(ui, l);
                            note(ui, l.name(), DIM);
                            ui.with_layout(Layout::right_to_left(Align::Center), |ui| note(ui, n.to_string(), TEXT));
                        });
                    }
                }

                let mut by_backend: BTreeMap<&str, usize> = BTreeMap::new();
                let mut by_profile: BTreeMap<&str, usize> = BTreeMap::new();
                for m in fleet {
                    *by_backend.entry(&m.item.backend).or_default() += 1;
                    *by_profile.entry(&m.item.profile).or_default() += 1;
                }
                for (name, counts) in [("By backend", by_backend), ("By profile", by_profile)] {
                    if !counts.is_empty() {
                        ui.add_space(8.0);
                        section_heading(ui, name);
                        for (k, v) in counts {
                            kv_row(ui, k, &v.to_string());
                        }
                    }
                }

                if !fleet_run.by_agent.is_empty() {
                    ui.add_space(8.0);
                    section_heading(ui, "By agent");
                    for (agent, st) in &fleet_run.by_agent {
                        kv_row(ui, agent, &data::agent_line(st));
                    }
                }

                let mut top: Vec<(usize, f64)> = fleet.iter().enumerate().filter_map(|(i, m)| m.rate().map(|r| (i, r))).collect();
                top.sort_by(|a, b| b.1.total_cmp(&a.1));
                if !top.is_empty() {
                    ui.add_space(8.0);
                    section_heading(ui, "Fastest machines");
                    for (idx, r) in top.into_iter().take(10) {
                        let m = &fleet[idx];
                        ui.horizontal(|ui| {
                            if ui.link(RichText::new(&m.name).font(plain(SMALL)).color(CYAN)).clicked() {
                                core.apply(Op::Select(idx as u16));
                                core.dirty.reveal = true;
                            }
                            ui.with_layout(Layout::right_to_left(Align::Center), |ui| note(ui, format!("{} tok/s", data::count(Some(r))), TEXT));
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
        let resp = AlertDialog::new("rename")
            .title(format!("Rename {current}"))
            .confirm()
            .ok_text("Rename")
            .cancel_text("Cancel")
            .show_with_body(ctx, &mut open, |ui| {
                Input::new(&mut draft).accessibility_label("New name").placeholder("new name").size(Size::Small).width(ui.available_width()).show(ui);
            });
        match resp.action {
            Some(AlertDialogAction::Ok) if !draft.trim().is_empty() => net.rename_session(id, draft.trim().to_owned()),
            Some(AlertDialogAction::Cancel) => {}
            _ if !open => {}
            _ => self.rename = Some((id, current, draft)),
        }
    }

    fn draw_kill_confirm(&mut self, ctx: &egui::Context, net: &Net) {
        let Some((id, pid, comm, started)) = self.kill_proc.clone() else { return };
        let mut open = true;
        let resp = AlertDialog::new("confirm_kill_proc")
            .title(format!("Kill {comm} ({pid})?"))
            .description(format!("Sends SIGTERM to process {pid} of session {id}."))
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
            .description("Removes the records of stopped and archived sessions.")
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

/// The metrics of `GET /api/history` a machine without a GPU has, and their names here.
const HISTORY_METRICS: [(&str, &str); 6] =
    [("cpu", "CPU"), ("memory", "Memory"), ("diskRead", "Disk read"), ("diskWrite", "Disk write"), ("networkIn", "Net in"), ("networkOut", "Net out")];

fn metric_tabs(ui: &mut Ui, metric: &mut String) -> bool {
    let mut changed = false;
    for (m, name) in HISTORY_METRICS {
        if choice(ui, name, metric == m, "").clicked() {
            *metric = m.into();
            changed = true;
        }
    }
    changed
}

/// The height of a one-line field, and so of the row it stands in.
const FIELD: f32 = 32.0;
const LABEL: f32 = 92.0;

fn window_id(panel: Panel) -> Id {
    Id::unique(("tool", panel as u32))
}

/// Closes the tool window in front. `false` when none is open.
pub fn close_front(ctx: &egui::Context, core: &mut Core) -> bool {
    let front = ctx.memory(|m| m.layer_ids().filter_map(|l| TOOL_WINDOWS.into_iter().find(|&p| core.is_open(p) && window_id(p) == l.id)).last());
    if let Some(panel) = front {
        core.apply(Op::Close(panel));
    }
    front.is_some()
}

const TOOL_WINDOWS: [Panel; 12] = [
    Panel::Launch,
    Panel::Queue,
    Panel::Doctor,
    Panel::Profiles,
    Panel::Artifacts,
    Panel::Timeline,
    Panel::Logs,
    Panel::History,
    Panel::Nomad,
    Panel::Activity,
    Panel::Resources,
    Panel::Speed,
];

/// A window of one width that opens in the middle of the deck and moves by its surface. `false` once
/// its close button was pressed.
pub fn tool_window(ctx: &egui::Context, bounds: Rect, panel: Panel, title: &str, width: f32, body: impl FnOnce(&mut Ui)) -> bool {
    let mut open = true;
    let width = width.min(bounds.width() - 64.0);
    egui::Window::new(title)
        .id(window_id(panel))
        .title_bar(false)
        .resizable(false)
        .frame(Frame::window(&ctx.global_style()).inner_margin(16))
        .pivot(Align2::CENTER_TOP)
        .default_pos(bounds.center_top() + vec2(0.0, 32.0))
        .constrain_to(bounds.shrink(8.0))
        .show(ctx, |ui| {
            ui.set_width(width);
            ui.spacing_mut().item_spacing.y = 8.0;
            let (head, _) = ui.allocate_exact_size(vec2(width, 32.0), egui::Sense::hover());
            clipped(ui.painter(), head.left_center(), title, bold(TITLE), TEXT, width - 40.0);
            // The cross itself, not the square round it, ends where the fields below do.
            let corner = Rect::from_center_size(head.right_center() - vec2(6.0, 0.0), vec2(32.0, 32.0));
            let mut corner = ui.new_child(egui::UiBuilder::new().max_rect(corner));
            open = !icon_button(&mut corner, Icon::X, "Close (Esc)", false).clicked();
            body(ui);
        });
    open
}

/// Lines that scroll once they are taller than `most`, or than a low screen has room for.
fn scroll(ui: &mut Ui, bounds: Rect, most: f32, body: impl FnOnce(&mut Ui)) {
    let tall = most.min(bounds.height() - 220.0).max(120.0);
    // An automatic window does not grow for a scroll area unless that asks for the height.
    scroll_in_margin(ui, 16.0);
    ScrollArea::vertical().id_salt(ui.next_auto_id()).max_height(tall).min_scrolled_height(tall).auto_shrink([false, true]).show(ui, |ui| {
        ui.spacing_mut().item_spacing.y = 4.0;
        body(ui);
    });
}

fn note(ui: &mut Ui, text: impl Into<String>, color: Color32) {
    ui.label(RichText::new(text).font(plain(SMALL)).color(color));
}

/// An instant of the server in this browser's time zone, or the text as it came when it is none.
fn local_time(iso: &str) -> String {
    let at = js_sys::Date::new(&iso.into());
    if at.get_time().is_nan() { iso.to_owned() } else { clock(&at) }
}

fn clock(at: &js_sys::Date) -> String {
    format!(
        "{}-{:02}-{:02} {:02}:{:02}:{:02}",
        at.get_full_year(),
        at.get_month() + 1,
        at.get_date(),
        at.get_hours(),
        at.get_minutes(),
        at.get_seconds()
    )
}

/// The averages of a range as a line, broken where no sample was taken, between its bounds.
fn history_chart(ui: &mut Ui, hist: &HistoryResult, metric: &str) {
    let (rect, _) = ui.allocate_exact_size(vec2(ui.available_width(), 160.0), egui::Sense::hover());
    let p = ui.painter_at(rect);
    p.rect_filled(rect, 6.0, NIGHT);
    p.rect_stroke(rect, 6.0, Stroke::new(1.0, SEAM), egui::StrokeKind::Inside);
    let percent = matches!(metric, "cpu" | "memory");
    let highest = hist.points.iter().filter_map(|pt| pt.value).fold(0.0_f64, f64::max);
    let top = if percent { 100.0 } else { highest.max(1.0) };
    let words = |v: f64| if percent { format!("{v:.0}%") } else { format!("{}/s", data::bytes(Some(v), 0)) };
    let plot = Rect::from_min_max(rect.min + vec2(12.0, 26.0), rect.max - vec2(12.0, 26.0));
    for y in [plot.top(), plot.bottom()] {
        p.hline(plot.x_range(), y, Stroke::new(1.0, SEAM));
    }
    text(&p, pos2(plot.left(), plot.top() - 4.0), Align2::LEFT_BOTTOM, words(top), plain(SMALL), DIM);
    let from = js_sys::Date::new(&hist.start.into());
    let to = js_sys::Date::new(&(hist.start + hist.step * hist.buckets as f64).into());
    text(&p, pos2(plot.left(), plot.bottom() + 4.0), Align2::LEFT_TOP, data::prefix(&clock(&from), 16), plain(SMALL), DIM);
    text(&p, pos2(plot.right(), plot.bottom() + 4.0), Align2::RIGHT_TOP, data::prefix(&clock(&to), 16), plain(SMALL), DIM);
    let last = hist.buckets.max(2) as f32 - 1.0;
    let mut before: Option<(usize, egui::Pos2)> = None;
    for pt in &hist.points {
        let Some(v) = pt.value else { continue };
        let at = pos2(
            plot.left() + pt.bucket as f32 / last * plot.width(),
            plot.bottom() - (v / top).clamp(0.0, 1.0) as f32 * plot.height(),
        );
        match before {
            Some((bucket, prev)) if bucket + 1 == pt.bucket => _ = p.line_segment([prev, at], Stroke::new(1.8, CYAN)),
            _ => _ = p.circle_filled(at, 2.0, CYAN),
        }
        before = Some((pt.bucket, at));
    }
}

fn nomad_status(ui: &mut Ui, status: &data::NomadStatus) {
    let why = status.scheduling.as_ref().map_or("Scheduling details unavailable", |s| s.reason.as_str());
    if !why.is_empty() {
        note(ui, why, AMBER);
    }
    for f in status.scheduling.iter().flat_map(|s| &s.failures) {
        ui.label(RichText::new(if f.group.is_empty() { "Task group" } else { &f.group }).font(bold(SMALL)).color(TEXT));
        if let Some(n) = f.exhausted {
            note(ui, format!("Nodes exhausted: {}", data::grouped(Some(n))), DIM);
        }
        for r in f.constraints.iter().chain(&f.resources) {
            note(ui, format!("{}, nodes: {}", r.reason, data::grouped(r.count)), DIM);
        }
    }
    ui.add_space(8.0);
    note(ui, format!("Latest {} of {}", status.allocations.len(), data::counted(status.total, "allocation")), DIM);
    for a in &status.allocations {
        ui.add_space(4.0);
        let lamp = match a.state.as_str() {
            "running" => Lamp::Running,
            "failed" => Lamp::Failed,
            "complete" => Lamp::Idle,
            _ => Lamp::Caution,
        };
        ui.horizontal(|ui| {
            lamp_mark(ui, lamp);
            ui.label(RichText::new(data::prefix(&a.id, 8)).font(mono(SMALL)).color(TEXT));
            note(ui, &a.state, DIM);
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                let load = [a.cpu.map(|v| format!("{v:.1}% CPU")), a.rss.map(|v| format!("{} RSS", data::bytes(Some(v), 0)))];
                note(ui, load.into_iter().flatten().collect::<Vec<_>>().join(" · "), TEXT);
            });
        });
        let place = a.node.as_deref().map_or_else(|| "Unplaced".into(), |n| format!("Node {}", data::prefix(n, 8)));
        let session = a.session.as_deref().map(|s| format!("Session {s}"));
        let reason = Some(a.reason.clone()).filter(|r| !r.is_empty());
        ui.horizontal_top(|ui| {
            ui.add_space(12.0 + ui.spacing().item_spacing.x);
            ui.vertical(|ui| {
                note(ui, [Some(place), session].into_iter().flatten().collect::<Vec<_>>().join(" · "), DIM);
                if let Some(reason) = reason {
                    note(ui, reason, if lamp == Lamp::Failed { RED } else { DIM });
                }
            });
        });
    }
}

fn lamp_mark(ui: &mut Ui, lamp: Lamp) -> egui::Response {
    let (rect, response) = ui.allocate_exact_size(vec2(12.0, 15.0), egui::Sense::hover());
    beacon(ui.painter(), rect.center(), lamp);
    response
}

/// What a list holds, and the button that acts on the whole of it.
fn bar(ui: &mut Ui, text: &str, action: &str) -> bool {
    let mut clicked = false;
    ui.horizontal(|ui| {
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            clicked = ui.add(Button::new(action).size(Size::XSmall)).clicked();
            ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                ui.add(egui::Label::new(RichText::new(text).font(plain(SMALL)).color(DIM)).truncate());
            });
        });
    });
    ui.separator();
    clicked
}

/// A form row: its label in one column, centred on the first line of the field in the other.
fn row<R>(ui: &mut Ui, label: &str, field: impl FnOnce(&mut Ui) -> R) {
    row_in(ui, label, Layout::left_to_right(Align::Center), field);
}

/// Whether a window has too little room for a field beside anything but its label.
fn narrow(ui: &Ui) -> bool {
    ui.available_width() < 400.0
}

/// A row without a label: under the fields, or in a narrow window from its edge.
fn unlabelled<R>(ui: &mut Ui, field: impl FnOnce(&mut Ui) -> R) {
    if narrow(ui) {
        ui.horizontal(field);
    } else {
        row(ui, "", field);
    }
}

fn row_in<R>(ui: &mut Ui, label: &str, layout: Layout, field: impl FnOnce(&mut Ui) -> R) {
    ui.horizontal_top(|ui| {
        ui.allocate_ui_with_layout(vec2(LABEL, FIELD), Layout::left_to_right(Align::Center), |ui| {
            ui.set_min_size(vec2(LABEL, FIELD));
            note(ui, label, DIM);
        });
        let size = vec2(ui.available_width(), FIELD);
        ui.allocate_ui_with_layout(size, layout, |ui| {
            ui.set_min_height(FIELD);
            field(ui);
        });
    });
}

fn field_input(ui: &mut Ui, label: &str, value: &mut String, placeholder: &str) {
    row(ui, label, |ui| {
        Input::new(value).accessibility_label(label).placeholder(placeholder).size(Size::Small).width(ui.available_width()).show(ui);
    });
}

fn field_lines(ui: &mut Ui, label: &str, value: &mut String, placeholder: &str, rows: usize) {
    row_in(ui, label, Layout::top_down(Align::Min), |ui| {
        let field = egui::TextEdit::multiline(value)
            .font(plain(14.0))
            .hint_text(placeholder)
            .margin(Margin::symmetric(10, 8))
            .desired_rows(rows)
            .desired_width(f32::INFINITY);
        ui.add(field).widget_info(|| egui::WidgetInfo::labeled(egui::Role::TextInput, true, label));
    });
}

/// A menu over `items`. `none` names the choice of leaving the value empty.
fn menu(ui: &mut Ui, id: &str, label: &str, value: &mut String, none: Option<&str>, items: &[String]) {
    let mut picker = Picker::new(id, value);
    if let Some(none) = none {
        picker = picker.item(String::new(), none);
    }
    pick(ui, picker.items(items.iter().map(|i| (i.clone(), i.clone()))).label(label).style(&MenuField).size(Size::Small).width(ui.available_width()));
}
