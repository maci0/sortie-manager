//! Network layer for the Flight deck: HTTP API fetches, session actions, live telemetry
//! (`/ws/stats`) and terminal streams (`/ws/term`). Every response lands in an event queue and
//! wakes egui via `request_repaint`.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use serde::Deserialize;
use wasm_bindgen::JsCast as _;
use wasm_bindgen::closure::Closure;
use wasm_bindgen::prelude::JsValue;
use wasm_bindgen_futures::{JsFuture, spawn_local};
use web_sys::{AbortController, BinaryType, CloseEvent, Headers, MessageEvent, Request, RequestCredentials, RequestInit, Response, UrlSearchParams, WebSocket};

use crate::core::{Action, MAX};
use crate::data::{
    ArtifactList, ArtifactPreview, Card, Cards, DoctorReport, Gauntlet, HistoryResult, LogsResp, Meta, PaseoStatus, ProfilesResp, ProvisioningList, Sessions, Stat, TimelineEvent, TimelineResp,
};

const READ_TIMEOUT_MS: i32 = 120_000;
const ACTION_TIMEOUT_MS: i32 = 1_260_000;

/// Messages arriving from HTTP calls and WebSockets.
pub enum Event {
    Unauthorized(String),
    Meta(Result<Meta, String>),
    Sessions(Result<Sessions, String>),
    Gauntlet(Result<Gauntlet, String>),
    Probe { id: String, res: Result<Vec<Card>, String> },
    ActionDone { action: Action, id: String, name: String, res: Result<String, String> },
    Stat { seq: u32, id: String, frame: Stat },
    StatClosed { seq: u32, id: String },
    TermOpen { seq: u32 },
    TermData { seq: u32, bytes: Vec<u8> },
    TermExit { seq: u32, code: Option<i32>, note: Option<String> },
    TermError { seq: u32, message: String },
    Provisioning(Result<ProvisioningList, String>),
    LaunchSubmitted(Result<String, String>),
    ProvisionCancelled(Result<String, String>),
    PruneDone(Result<String, String>),
    RenameDone { id: String, name: String, res: Result<String, String> },
    KillDone { id: String, pid: u32, res: Result<String, String> },
    Timeline { id: String, res: Result<Vec<TimelineEvent>, String> },
    ArtifactsList { id: String, res: Result<ArtifactList, String> },
    ArtifactPreview { id: String, path: String, res: Result<ArtifactPreview, String> },
    Usage { id: String, res: Result<serde_json::Value, String> },
    Paseo { id: String, res: Result<PaseoStatus, String> },
    Doctor(Result<DoctorReport, String>),
    RecoverScan(Result<serde_json::Value, String>),
    Profiles(Result<ProfilesResp, String>),
    ProfileSaved { name: String, res: Result<String, String> },
    ProfileDeleted { name: String, res: Result<String, String> },
    Logs(Result<LogsResp, String>),
    History(Result<HistoryResult, String>),
    NomadStatus { job: String, res: Result<serde_json::Value, String> },
    NomadAction { job: String, action: String, res: Result<String, String> },
}

#[derive(Deserialize)]
#[serde(untagged)]
enum ErrField {
    Obj { message: Option<String> },
    Str(String),
}

#[derive(Deserialize)]
struct ErrBody {
    error: Option<ErrField>,
    message: Option<String>,
}

#[derive(Deserialize)]
struct TermControl {
    t: String,
    code: Option<i32>,
    message: Option<String>,
}

struct StatsSocket {
    id: String,
    ws: WebSocket,
    _on_msg: Closure<dyn FnMut(MessageEvent)>,
    _on_close: Closure<dyn FnMut(CloseEvent)>,
}

impl Drop for StatsSocket {
    fn drop(&mut self) {
        close_ws(&self.ws);
    }
}

struct TermSocket {
    ws: WebSocket,
    _on_open: Closure<dyn FnMut()>,
    _on_msg: Closure<dyn FnMut(MessageEvent)>,
    _on_close: Closure<dyn FnMut(CloseEvent)>,
}

impl Drop for TermSocket {
    fn drop(&mut self) {
        close_ws(&self.ws);
    }
}

enum FetchErr {
    Unauthorized(String),
    Other(String),
}

/// Active sockets, in-flight GET abort controllers, and the shared inbox for async results.
pub struct Net {
    ctx: egui::Context,
    inbox: Rc<RefCell<Vec<Event>>>,
    stats: Option<StatsSocket>,
    stats_seq: u32,
    term: Option<TermSocket>,
    term_seq: u32,
    utf8_carry: [u8; 4],
    utf8_carry_len: usize,
    sessions_gen: Rc<Cell<u32>>,
    sessions_abort: Option<AbortController>,
    gauntlet_gen: Rc<Cell<u32>>,
    gauntlet_abort: Option<AbortController>,
    probe_gen: Rc<Cell<u32>>,
    probe_abort: Option<AbortController>,
}

impl Net {
    pub fn new(ctx: egui::Context) -> Self {
        Self {
            ctx,
            inbox: Rc::new(RefCell::new(Vec::new())),
            stats: None,
            stats_seq: 0,
            term: None,
            term_seq: 0,
            utf8_carry: [0; 4],
            utf8_carry_len: 0,
            sessions_gen: Rc::new(Cell::new(0)),
            sessions_abort: None,
            gauntlet_gen: Rc::new(Cell::new(0)),
            gauntlet_abort: None,
            probe_gen: Rc::new(Cell::new(0)),
            probe_abort: None,
        }
    }

    pub fn drain(&self) -> Vec<Event> {
        let mut q = self.inbox.borrow_mut();
        std::mem::take(&mut *q)
    }

    pub fn current_stats_seq(&self) -> u32 {
        self.stats_seq
    }

    fn push(&self, event: Event) {
        self.inbox.borrow_mut().push(event);
        self.ctx.request_repaint();
    }

    pub fn fetch_meta(&self) {
        let inbox = Rc::clone(&self.inbox);
        let ctx = self.ctx.clone();
        spawn_local(async move {
            let ev = match fetch_text("GET", "/api/meta", None, READ_TIMEOUT_MS, None).await {
                Ok(text) => Event::Meta(serde_json::from_str::<Meta>(&text).map_err(|e| format!("bad JSON: {e}"))),
                Err(FetchErr::Unauthorized(msg)) => Event::Unauthorized(msg),
                Err(FetchErr::Other(e)) => Event::Meta(Err(e)),
            };
            inbox.borrow_mut().push(ev);
            ctx.request_repaint();
        });
    }

    pub fn fetch_sessions(&mut self) {
        if let Some(prev) = self.sessions_abort.take() {
            prev.abort();
        }
        let req_gen = self.sessions_gen.get().wrapping_add(1);
        self.sessions_gen.set(req_gen);
        let ctrl = AbortController::new().ok();
        let signal = ctrl.as_ref().map(AbortController::signal);
        self.sessions_abort = ctrl;
        let gen_cell = Rc::clone(&self.sessions_gen);
        let inbox = Rc::clone(&self.inbox);
        let ctx = self.ctx.clone();
        spawn_local(async move {
            let res = fetch_text("GET", "/api/sessions", None, READ_TIMEOUT_MS, signal).await;
            if gen_cell.get() != req_gen {
                return;
            }
            let ev = match res {
                Ok(text) => Event::Sessions(serde_json::from_str::<Sessions>(&text).map_err(|e| format!("bad JSON: {e}"))),
                Err(FetchErr::Unauthorized(msg)) => Event::Unauthorized(msg),
                Err(FetchErr::Other(e)) => Event::Sessions(Err(e)),
            };
            inbox.borrow_mut().push(ev);
            ctx.request_repaint();
        });
    }

    pub fn fetch_gauntlet(&mut self, ids: &[String]) {
        if let Some(prev) = self.gauntlet_abort.take() {
            prev.abort();
        }
        let req_gen = self.gauntlet_gen.get().wrapping_add(1);
        self.gauntlet_gen.set(req_gen);
        if ids.is_empty() {
            return;
        }
        let capped: Vec<&str> = ids.iter().take(MAX).map(String::as_str).collect();
        let Ok(qs) = UrlSearchParams::new() else { return };
        qs.append("ids", &capped.join(","));
        let url = format!("/api/gauntlet?{}", qs.to_string().as_string().unwrap_or_default());
        let ctrl = AbortController::new().ok();
        let signal = ctrl.as_ref().map(AbortController::signal);
        self.gauntlet_abort = ctrl;
        let gen_cell = Rc::clone(&self.gauntlet_gen);
        let inbox = Rc::clone(&self.inbox);
        let ctx = self.ctx.clone();
        spawn_local(async move {
            let res = fetch_text("GET", &url, None, READ_TIMEOUT_MS, signal).await;
            if gen_cell.get() != req_gen {
                return;
            }
            let ev = match res {
                Ok(text) => Event::Gauntlet(serde_json::from_str::<Gauntlet>(&text).map_err(|e| format!("bad JSON: {e}"))),
                Err(FetchErr::Unauthorized(msg)) => Event::Unauthorized(msg),
                Err(FetchErr::Other(e)) => Event::Gauntlet(Err(e)),
            };
            inbox.borrow_mut().push(ev);
            ctx.request_repaint();
        });
    }

    pub fn fetch_probe(&mut self, id: String, profile: &str) {
        if let Some(prev) = self.probe_abort.take() {
            prev.abort();
        }
        let req_gen = self.probe_gen.get().wrapping_add(1);
        self.probe_gen.set(req_gen);
        let enc_id = encode_segment(&id);
        let qs = UrlSearchParams::new().ok().map(|p| {
            p.append("profile", profile);
            p.to_string().as_string().unwrap_or_default()
        });
        let url = match qs {
            Some(q) if !q.is_empty() => format!("/api/sessions/{enc_id}/probe?{q}"),
            _ => format!("/api/sessions/{enc_id}/probe"),
        };
        let ctrl = AbortController::new().ok();
        let signal = ctrl.as_ref().map(AbortController::signal);
        self.probe_abort = ctrl;
        let gen_cell = Rc::clone(&self.probe_gen);
        let inbox = Rc::clone(&self.inbox);
        let ctx = self.ctx.clone();
        spawn_local(async move {
            let res = fetch_text("GET", &url, None, READ_TIMEOUT_MS, signal).await;
            if gen_cell.get() != req_gen {
                return;
            }
            let ev = match res {
                Ok(text) => Event::Probe { id, res: serde_json::from_str::<Cards>(&text).map(|c| c.cards).map_err(|e| format!("bad JSON: {e}")) },
                Err(FetchErr::Unauthorized(msg)) => Event::Unauthorized(msg),
                Err(FetchErr::Other(e)) => Event::Probe { id, res: Err(e) },
            };
            inbox.borrow_mut().push(ev);
            ctx.request_repaint();
        });
    }

    pub fn send_action(&self, action: Action, id: String, name: String) {
        self.send_action_with_force(action, id, name, false);
    }

    pub fn send_action_with_force(&self, action: Action, id: String, name: String, force: bool) {
        let enc_id = encode_segment(&id);
        let (path, body) = match action {
            Action::Pull => (format!("/api/sessions/{enc_id}/pull"), "{}".to_owned()),
            Action::Check => (format!("/api/sessions/{enc_id}/components"), r#"{"mode":"check"}"#.to_owned()),
            Action::Update => (format!("/api/sessions/{enc_id}/components"), r#"{"mode":"update"}"#.to_owned()),
            Action::Pause => (format!("/api/sessions/{enc_id}/pause"), "{}".to_owned()),
            Action::Resume => (format!("/api/sessions/{enc_id}/resume"), "{}".to_owned()),
            Action::Recover => (format!("/api/sessions/{enc_id}/recover"), "{}".to_owned()),
            Action::Release => (format!("/api/sessions/{enc_id}/release"), if force { r#"{"force":true}"#.to_owned() } else { "{}".to_owned() }),
        };
        let inbox = Rc::clone(&self.inbox);
        let ctx = self.ctx.clone();
        spawn_local(async move {
            let ev = match fetch_text("POST", &path, Some(&body), ACTION_TIMEOUT_MS, None).await {
                Ok(text) => Event::ActionDone { action, id, name, res: Ok(text) },
                Err(FetchErr::Unauthorized(msg)) => Event::Unauthorized(msg),
                Err(FetchErr::Other(e)) => Event::ActionDone { action, id, name, res: Err(e) },
            };
            inbox.borrow_mut().push(ev);
            ctx.request_repaint();
        });
    }

    fn spawn_json<T: for<'de> Deserialize<'de> + 'static>(&self, method: &'static str, url: String, body: Option<String>, timeout_ms: i32, wrap: impl FnOnce(Result<T, String>) -> Event + 'static) {
        let inbox = Rc::clone(&self.inbox);
        let ctx = self.ctx.clone();
        spawn_local(async move {
            let ev = match fetch_text(method, &url, body.as_deref(), timeout_ms, None).await {
                Ok(text) => wrap(serde_json::from_str::<T>(&text).map_err(|e| format!("bad JSON: {e}"))),
                Err(FetchErr::Unauthorized(msg)) => Event::Unauthorized(msg),
                Err(FetchErr::Other(e)) => wrap(Err(e)),
            };
            inbox.borrow_mut().push(ev);
            ctx.request_repaint();
        });
    }

    fn spawn_text(&self, method: &'static str, url: String, body: Option<String>, timeout_ms: i32, wrap: impl FnOnce(Result<String, String>) -> Event + 'static) {
        let inbox = Rc::clone(&self.inbox);
        let ctx = self.ctx.clone();
        spawn_local(async move {
            let ev = match fetch_text(method, &url, body.as_deref(), timeout_ms, None).await {
                Ok(text) => wrap(Ok(text)),
                Err(FetchErr::Unauthorized(msg)) => Event::Unauthorized(msg),
                Err(FetchErr::Other(e)) => wrap(Err(e)),
            };
            inbox.borrow_mut().push(ev);
            ctx.request_repaint();
        });
    }

    pub fn fetch_provisioning(&self) {
        self.spawn_json::<ProvisioningList>("GET", "/api/provisioning".into(), None, READ_TIMEOUT_MS, Event::Provisioning);
    }

    pub fn submit_launch(&self, spec: serde_json::Value, count: u32) {
        let body = serde_json::json!({ "spec": spec, "count": count }).to_string();
        self.spawn_text("POST", "/api/provisioning".into(), Some(body), ACTION_TIMEOUT_MS, Event::LaunchSubmitted);
    }

    pub fn cancel_provisioning(&self, job_id: &str) {
        let url = format!("/api/provisioning/{}", encode_segment(job_id));
        self.spawn_text("DELETE", url, None, READ_TIMEOUT_MS, Event::ProvisionCancelled);
    }

    pub fn prune_sessions(&self) {
        self.spawn_text("POST", "/api/prune".into(), Some("{}".into()), ACTION_TIMEOUT_MS, Event::PruneDone);
    }

    pub fn rename_session(&self, id: String, name: String) {
        let url = format!("/api/sessions/{}/rename", encode_segment(&id));
        let body = serde_json::json!({ "name": name }).to_string();
        self.spawn_text("POST", url, Some(body), READ_TIMEOUT_MS, move |res| Event::RenameDone { id, name, res });
    }

    pub fn kill_process(&self, id: String, pid: u32, started: Option<u64>) {
        let url = format!("/api/sessions/{}/kill", encode_segment(&id));
        let body = match started {
            Some(s) => serde_json::json!({ "pid": pid, "started": s }).to_string(),
            None => serde_json::json!({ "pid": pid }).to_string(),
        };
        self.spawn_text("POST", url, Some(body), READ_TIMEOUT_MS, move |res| Event::KillDone { id, pid, res });
    }

    pub fn fetch_timeline(&self, id: String) {
        let url = format!("/api/sessions/{}/timeline", encode_segment(&id));
        self.spawn_json::<TimelineResp>("GET", url, None, READ_TIMEOUT_MS, move |res| Event::Timeline { id, res: res.map(|r| r.items) });
    }

    pub fn fetch_artifacts_list(&self, id: String) {
        let url = format!("/api/sessions/{}/artifacts", encode_segment(&id));
        self.spawn_json::<ArtifactList>("GET", url, None, READ_TIMEOUT_MS, move |res| Event::ArtifactsList { id, res });
    }

    pub fn fetch_artifact_preview(&self, id: String, path: String) {
        let Ok(qs) = UrlSearchParams::new() else { return };
        qs.append("path", &path);
        let url = format!("/api/sessions/{}/artifacts?{}", encode_segment(&id), qs.to_string().as_string().unwrap_or_default());
        self.spawn_json::<ArtifactPreview>("GET", url, None, READ_TIMEOUT_MS, move |res| Event::ArtifactPreview { id, path, res });
    }

    pub fn download_artifact(&self, id: &str, path: &str) {
        let Ok(qs) = UrlSearchParams::new() else { return };
        qs.append("path", path);
        qs.append("download", "1");
        let url = format!("/api/sessions/{}/artifacts?{}", encode_segment(id), qs.to_string().as_string().unwrap_or_default());
        if let Some(w) = web_sys::window() {
            let _ = w.open_with_url_and_target(&url, "_blank");
        }
    }

    pub fn fetch_usage(&self, id: String) {
        let url = format!("/api/sessions/{}/usage", encode_segment(&id));
        self.spawn_json::<serde_json::Value>("GET", url, None, READ_TIMEOUT_MS, move |res| Event::Usage { id, res });
    }

    pub fn fetch_paseo(&self, id: String) {
        let url = format!("/api/sessions/{}/paseo", encode_segment(&id));
        self.spawn_json::<PaseoStatus>("GET", url, None, READ_TIMEOUT_MS, move |res| Event::Paseo { id, res });
    }

    pub fn start_paseo(&self, id: String) {
        let url = format!("/api/sessions/{}/paseo", encode_segment(&id));
        self.spawn_json::<PaseoStatus>("POST", url, Some("{}".into()), READ_TIMEOUT_MS, move |res| Event::Paseo { id, res });
    }

    pub fn stop_paseo(&self, id: String) {
        let url = format!("/api/sessions/{}/paseo", encode_segment(&id));
        self.spawn_json::<PaseoStatus>("DELETE", url, None, READ_TIMEOUT_MS, move |res| Event::Paseo { id, res });
    }

    pub fn fetch_doctor(&self, backend: &str, profile: &str, host: &str, provider: &str, dir: &str, all: bool) {
        let Ok(qs) = UrlSearchParams::new() else { return };
        if !backend.is_empty() { qs.append("backend", backend); }
        if !profile.is_empty() { qs.append("profile", profile); }
        if !host.is_empty() { qs.append("host", host); }
        if !provider.is_empty() { qs.append("provider", provider); }
        if !dir.is_empty() { qs.append("dir", dir); }
        if all { qs.append("all", "1"); }
        let q = qs.to_string().as_string().unwrap_or_default();
        let url = if q.is_empty() { "/api/doctor".into() } else { format!("/api/doctor?{q}") };
        self.spawn_json::<DoctorReport>("GET", url, None, READ_TIMEOUT_MS, Event::Doctor);
    }

    pub fn fetch_recover(&self) {
        self.spawn_json::<serde_json::Value>("GET", "/api/recover".into(), None, READ_TIMEOUT_MS, Event::RecoverScan);
    }

    pub fn fetch_profiles(&self) {
        self.spawn_json::<ProfilesResp>("GET", "/api/profiles".into(), None, READ_TIMEOUT_MS, Event::Profiles);
    }

    pub fn save_profile(&self, name: String, script: String) {
        let url = format!("/api/profiles/{}", encode_segment(&name));
        let body = serde_json::json!({ "script": script }).to_string();
        self.spawn_text("PUT", url, Some(body), READ_TIMEOUT_MS, move |res| Event::ProfileSaved { name, res });
    }

    pub fn delete_profile(&self, name: String) {
        let url = format!("/api/profiles/{}", encode_segment(&name));
        self.spawn_text("DELETE", url, None, READ_TIMEOUT_MS, move |res| Event::ProfileDeleted { name, res });
    }

    pub fn fetch_logs(&self, q: &str, level: &str) {
        let Ok(qs) = UrlSearchParams::new() else { return };
        if !q.trim().is_empty() { qs.append("q", q.trim()); }
        if !level.is_empty() { qs.append("level", level); }
        let query = qs.to_string().as_string().unwrap_or_default();
        let url = if query.is_empty() { "/api/logs".into() } else { format!("/api/logs?{query}") };
        self.spawn_json::<LogsResp>("GET", url, None, READ_TIMEOUT_MS, Event::Logs);
    }

    pub fn fetch_history(&self, range: &str, metric: &str, ids: &[String]) {
        let Ok(qs) = UrlSearchParams::new() else { return };
        qs.append("range", range);
        qs.append("metric", metric);
        qs.append("alerts", "1");
        if !ids.is_empty() {
            let slice: Vec<&str> = ids.iter().take(8).map(String::as_str).collect();
            qs.append("ids", &slice.join(","));
        }
        let url = format!("/api/history?{}", qs.to_string().as_string().unwrap_or_default());
        self.spawn_json::<HistoryResult>("GET", url, None, READ_TIMEOUT_MS, Event::History);
    }

    pub fn fetch_nomad_status(&self, job: String) {
        let Ok(qs) = UrlSearchParams::new() else { return };
        qs.append("job", &job);
        let url = format!("/api/nomad?{}", qs.to_string().as_string().unwrap_or_default());
        self.spawn_json::<serde_json::Value>("GET", url, None, READ_TIMEOUT_MS, move |res| Event::NomadStatus { job, res });
    }

    pub fn nomad_action(&self, job: String, action: String) {
        let body = serde_json::json!({ "job": job, "action": action }).to_string();
        self.spawn_text("POST", "/api/nomad".into(), Some(body), ACTION_TIMEOUT_MS, move |res| Event::NomadAction { job, action, res });
    }

    /// Subscribes to `/ws/stats` for `id`, closing any previous stream.
    pub fn watch_stats(&mut self, id: Option<&str>) {
        if let Some(cur) = &self.stats
            && Some(cur.id.as_str()) == id
            && matches!(cur.ws.ready_state(), WebSocket::OPEN | WebSocket::CONNECTING)
        {
            return;
        }
        self.stats = None;
        let Some(id) = id else { return };
        self.stats_seq = self.stats_seq.wrapping_add(1).max(1);
        let seq = self.stats_seq;
        let Some(url) = ws_url("/ws/stats", &[("id", id)]) else { return };
        let Ok(ws) = WebSocket::new(&url) else {
            self.push(Event::StatClosed { seq, id: id.to_owned() });
            return;
        };
        let id_owned = id.to_owned();
        let on_msg = {
            let inbox = Rc::clone(&self.inbox);
            let ctx = self.ctx.clone();
            let id_msg = id_owned.clone();
            Closure::<dyn FnMut(MessageEvent)>::new(move |e: MessageEvent| {
                if let Some(text) = e.data().as_string()
                    && let Ok(frame) = serde_json::from_str::<Stat>(&text)
                {
                    inbox.borrow_mut().push(Event::Stat { seq, id: id_msg.clone(), frame });
                    ctx.request_repaint();
                }
            })
        };
        ws.set_onmessage(Some(on_msg.as_ref().unchecked_ref()));

        let on_close = {
            let inbox = Rc::clone(&self.inbox);
            let ctx = self.ctx.clone();
            let id_close = id_owned.clone();
            Closure::<dyn FnMut(CloseEvent)>::new(move |_: CloseEvent| {
                inbox.borrow_mut().push(Event::StatClosed { seq, id: id_close.clone() });
                ctx.request_repaint();
            })
        };
        ws.set_onclose(Some(on_close.as_ref().unchecked_ref()));

        self.stats = Some(StatsSocket { id: id_owned, ws, _on_msg: on_msg, _on_close: on_close });
    }

    /// Opens `/ws/term` for `id` and `kind` (`attach`, `shell`, `logs`, etc.), closing any previous socket.
    pub fn open_term(&mut self, id: &str, kind: &str, cols: u16, rows: u16) -> u32 {
        self.close_term();
        self.term_seq = self.term_seq.wrapping_add(1).max(1);
        let seq = self.term_seq;
        let c = cols.to_string();
        let r = rows.to_string();
        let Some(url) = ws_url("/ws/term", &[("id", id), ("kind", kind), ("cols", &c), ("rows", &r)]) else {
            self.push(Event::TermError { seq, message: "cannot build terminal URL".into() });
            return seq;
        };
        let Ok(ws) = WebSocket::new(&url) else {
            self.push(Event::TermError { seq, message: "cannot open terminal socket".into() });
            return seq;
        };
        ws.set_binary_type(BinaryType::Arraybuffer);
        let ended = Rc::new(Cell::new(false));

        let on_open = {
            let inbox = Rc::clone(&self.inbox);
            let ctx = self.ctx.clone();
            Closure::<dyn FnMut()>::new(move || {
                inbox.borrow_mut().push(Event::TermOpen { seq });
                ctx.request_repaint();
            })
        };
        ws.set_onopen(Some(on_open.as_ref().unchecked_ref()));

        let on_msg = {
            let inbox = Rc::clone(&self.inbox);
            let ctx = self.ctx.clone();
            let ended_msg = Rc::clone(&ended);
            Closure::<dyn FnMut(MessageEvent)>::new(move |e: MessageEvent| {
                let data = e.data();
                if let Some(text) = data.as_string() {
                    if let Ok(ctrl) = serde_json::from_str::<TermControl>(&text) {
                        match ctrl.t.as_str() {
                            "exit" => {
                                ended_msg.set(true);
                                inbox.borrow_mut().push(Event::TermExit { seq, code: ctrl.code, note: ctrl.message });
                            }
                            "refused" | "error" => {
                                ended_msg.set(true);
                                inbox.borrow_mut().push(Event::TermError { seq, message: ctrl.message.unwrap_or_else(|| "terminal refused".into()) });
                            }
                            _ => {}
                        }
                        ctx.request_repaint();
                    }
                } else if let Ok(buf) = data.dyn_into::<js_sys::ArrayBuffer>() {
                    let bytes = js_sys::Uint8Array::new(&buf).to_vec();
                    if !bytes.is_empty() {
                        inbox.borrow_mut().push(Event::TermData { seq, bytes });
                        ctx.request_repaint();
                    }
                }
            })
        };
        ws.set_onmessage(Some(on_msg.as_ref().unchecked_ref()));

        let on_close = {
            let inbox = Rc::clone(&self.inbox);
            let ctx = self.ctx.clone();
            Closure::<dyn FnMut(CloseEvent)>::new(move |e: CloseEvent| {
                if ended.get() {
                    return;
                }
                let reason = e.reason();
                let note = (!reason.is_empty()).then_some(reason);
                inbox.borrow_mut().push(Event::TermExit { seq, code: None, note });
                ctx.request_repaint();
            })
        };
        ws.set_onclose(Some(on_close.as_ref().unchecked_ref()));

        self.term = Some(TermSocket { ws, _on_open: on_open, _on_msg: on_msg, _on_close: on_close });
        seq
    }

    pub fn send_term_keys(&mut self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        let Some(sock) = &self.term else { return };
        if sock.ws.ready_state() != WebSocket::OPEN {
            return;
        }
        let mut combined = Vec::with_capacity(self.utf8_carry_len + bytes.len());
        combined.extend_from_slice(&self.utf8_carry[..self.utf8_carry_len]);
        combined.extend_from_slice(bytes);
        self.utf8_carry_len = 0;

        let mut text = String::new();
        let mut rest = combined.as_slice();
        while !rest.is_empty() {
            match std::str::from_utf8(rest) {
                Ok(valid) => {
                    text.push_str(valid);
                    break;
                }
                Err(e) => {
                    let (valid, after) = rest.split_at(e.valid_up_to());
                    if let Ok(s) = std::str::from_utf8(valid) {
                        text.push_str(s);
                    }
                    if let Some(bad_len) = e.error_len() {
                        text.push('\u{FFFD}');
                        rest = &after[bad_len..];
                    } else {
                        // Incomplete trailing UTF-8 sequence: carry into next call.
                        let n = after.len().min(4);
                        self.utf8_carry[..n].copy_from_slice(&after[..n]);
                        self.utf8_carry_len = n;
                        break;
                    }
                }
            }
        }
        if !text.is_empty()
            && let Ok(frame) = serde_json::to_string(&serde_json::json!({ "t": "i", "d": text }))
        {
            let _ = sock.ws.send_with_str(&frame);
        }
    }

    pub fn send_term_resize(&self, cols: u16, rows: u16) {
        if let Some(sock) = &self.term
            && sock.ws.ready_state() == WebSocket::OPEN
        {
            let frame = format!(r#"{{"t":"r","c":{cols},"r":{rows}}}"#);
            let _ = sock.ws.send_with_str(&frame);
        }
    }

    pub fn close_term(&mut self) {
        self.term = None;
        self.utf8_carry_len = 0;
    }
}

impl Drop for Net {
    fn drop(&mut self) {
        if let Some(c) = self.sessions_abort.take() {
            c.abort();
        }
        if let Some(c) = self.gauntlet_abort.take() {
            c.abort();
        }
        if let Some(c) = self.probe_abort.take() {
            c.abort();
        }
        self.stats = None;
        self.close_term();
    }
}

fn close_ws(ws: &WebSocket) {
    ws.set_onopen(None);
    ws.set_onmessage(None);
    ws.set_onclose(None);
    ws.set_onerror(None);
    let _ = ws.close();
}

fn encode_segment(s: &str) -> String {
    js_sys::encode_uri_component(s).as_string().unwrap_or_else(|| s.to_owned())
}

fn ws_url(path: &str, params: &[(&str, &str)]) -> Option<String> {
    let loc = web_sys::window()?.location();
    let proto = if loc.protocol().ok().as_deref() == Some("https:") { "wss:" } else { "ws:" };
    let host = loc.host().ok().filter(|h| !h.is_empty())?;
    if params.is_empty() {
        return Some(format!("{proto}//{host}{path}"));
    }
    let qs = UrlSearchParams::new().ok()?;
    for (k, v) in params {
        qs.append(k, v);
    }
    Some(format!("{proto}//{host}{path}?{}", qs.to_string().as_string().unwrap_or_default()))
}

async fn fetch_text(method: &str, url: &str, body: Option<&str>, timeout_ms: i32, external: Option<web_sys::AbortSignal>) -> Result<String, FetchErr> {
    let window = web_sys::window().ok_or_else(|| FetchErr::Other("no window".to_owned()))?;
    let init = RequestInit::new();
    init.set_method(method);
    init.set_credentials(RequestCredentials::SameOrigin);
    if let Some(b) = body {
        let headers = Headers::new().map_err(|e| FetchErr::Other(js_err(e)))?;
        headers.set("content-type", "application/json").map_err(|e| FetchErr::Other(js_err(e)))?;
        init.set_headers(&headers);
        init.set_body(&JsValue::from_str(b));
    }

    let timeout_ctrl = AbortController::new().ok();
    let mut timer_handle: Option<(i32, Closure<dyn FnMut()>)> = None;
    if let Some(sig) = external {
        init.set_signal(Some(&sig));
    } else if let Some(ctrl) = &timeout_ctrl {
        init.set_signal(Some(&ctrl.signal()));
        let ctrl_clone = ctrl.clone();
        let cb = Closure::<dyn FnMut()>::new(move || ctrl_clone.abort());
        if let Ok(id) = window.set_timeout_with_callback_and_timeout_and_arguments_0(cb.as_ref().unchecked_ref(), timeout_ms) {
            timer_handle = Some((id, cb));
        }
    }

    let req = Request::new_with_str_and_init(url, &init).map_err(|e| FetchErr::Other(js_err(e)))?;
    let fetched = JsFuture::from(window.fetch_with_request(&req)).await;
    if let Some((id, _cb)) = timer_handle {
        window.clear_timeout_with_handle(id);
    }
    let resp_val = fetched.map_err(|e| FetchErr::Other(js_err(e)))?;
    let resp: Response = resp_val.dyn_into().map_err(|e| FetchErr::Other(js_err(e)))?;
    let text_val = JsFuture::from(resp.text().map_err(|e| FetchErr::Other(js_err(e)))?).await.map_err(|e| FetchErr::Other(js_err(e)))?;
    let text = text_val.as_string().unwrap_or_default();
    if resp.ok() {
        Ok(text)
    } else {
        let parsed = serde_json::from_str::<ErrBody>(&text).ok();
        let msg = parsed
            .and_then(|e| {
                e.error
                    .and_then(|f| match f {
                        ErrField::Obj { message } => message,
                        ErrField::Str(s) => Some(s),
                    })
                    .or(e.message)
            })
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("HTTP {}", resp.status()));
        if resp.status() == 401 {
            Err(FetchErr::Unauthorized(msg))
        } else {
            Err(FetchErr::Other(msg))
        }
    }
}

fn js_err(v: JsValue) -> String {
    v.as_string()
        .or_else(|| v.dyn_ref::<js_sys::Error>().map(|e| String::from(e.to_string())))
        .or_else(|| js_sys::JSON::stringify(&v).ok().and_then(|s| s.as_string()).filter(|s| s != "{}"))
        .unwrap_or_else(|| "request failed".to_owned())
}

fn is_session_id(s: &str) -> bool {
    let Some((a, b)) = s.split_once('-') else { return false };
    (a.len() == 8 || a.len() == 4) && b.len() == 6 && a.bytes().all(|c| c.is_ascii_digit()) && b.bytes().all(|c| c.is_ascii_digit())
}

/// Reads `?id=` or `#<id>` / `#session=<id>` from the browser URL for deep-linking.
pub fn initial_session_id() -> Option<String> {
    let loc = web_sys::window()?.location();
    if let Ok(search) = loc.search()
        && let Ok(params) = UrlSearchParams::new_with_str(&search)
        && let Some(id) = params.get("id")
    {
        let trimmed = id.trim();
        if is_session_id(trimmed) {
            return Some(trimmed.to_owned());
        }
    }
    let hash = loc.hash().ok()?;
    let raw = hash.strip_prefix('#')?;
    let part = raw.strip_prefix("session=").map_or(raw, |rest| rest.split('&').next().unwrap_or(""));
    let decoded = js_sys::decode_uri_component(part).ok().and_then(|s| s.as_string()).unwrap_or_else(|| part.to_owned());
    let trimmed = decoded.trim();
    is_session_id(trimmed).then(|| trimmed.to_owned())
}

/// Checks `prefers-reduced-motion: reduce`.
pub fn prefers_reduced_motion() -> bool {
    web_sys::window()
        .and_then(|w| w.match_media("(prefers-reduced-motion: reduce)").ok().flatten())
        .is_some_and(|m| m.matches())
}

/// `performance.now()` in milliseconds, for the Speed panel.
pub fn now_ms() -> f64 {
    web_sys::window().and_then(|w| w.performance()).map_or(0.0, |p| p.now())
}

/// Syncs the selected session ID into `location.hash` without adding history entries.
pub fn sync_url_hash(id: Option<&str>) {
    let Some(w) = web_sys::window() else { return };
    let loc = w.location();
    let target = id.map_or_else(String::new, |s| format!("#{s}"));
    if loc.hash().ok().as_deref() != Some(target.as_str()) {
        let _ = loc.set_hash(&target);
    }
}
