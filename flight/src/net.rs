//! Network layer for the Flight deck: HTTP API fetches, session actions, live telemetry
//! (`/ws/stats`) and terminal streams (`/ws/term`). Every response lands in an event queue and
//! wakes egui via `request_repaint`.

use std::cell::RefCell;
use std::rc::Rc;

use serde::Deserialize;
use wasm_bindgen::JsCast as _;
use wasm_bindgen::closure::Closure;
use wasm_bindgen::prelude::JsValue;
use wasm_bindgen_futures::{JsFuture, spawn_local};
use web_sys::{BinaryType, CloseEvent, Headers, MessageEvent, Request, RequestInit, Response, UrlSearchParams, WebSocket};

use crate::core::Action;
use crate::data::{Card, Cards, Gauntlet, Meta, Sessions, Stat};

/// Messages arriving from HTTP calls and WebSockets.
pub enum Event {
    Meta(Result<Meta, String>),
    Sessions(Result<Sessions, String>),
    Gauntlet(Result<Gauntlet, String>),
    Probe { id: String, res: Result<Vec<Card>, String> },
    ActionDone { action: Action, id: String, name: String, res: Result<String, String> },
    Stat { id: String, frame: Stat },
    StatClosed { id: String },
    TermOpen { seq: u32 },
    TermData { seq: u32, bytes: Vec<u8> },
    TermExit { seq: u32, code: Option<i32>, note: Option<String> },
    TermError { seq: u32, message: String },
}

#[derive(Deserialize)]
struct ErrBody {
    error: Option<String>,
    message: Option<String>,
}

#[derive(Deserialize)]
struct TermControl {
    t: String,
    code: Option<i32>,
    message: Option<String>,
}

/// Active sockets and the shared inbox for async results.
pub struct Net {
    ctx: egui::Context,
    inbox: Rc<RefCell<Vec<Event>>>,
    stats: Option<(String, WebSocket)>,
    term: Option<(u32, WebSocket)>,
    term_seq: u32,
}

impl Net {
    pub fn new(ctx: egui::Context) -> Self {
        Self { ctx, inbox: Rc::new(RefCell::new(Vec::new())), stats: None, term: None, term_seq: 0 }
    }

    pub fn drain(&self) -> Vec<Event> {
        let mut q = self.inbox.borrow_mut();
        std::mem::take(&mut *q)
    }

    fn push(&self, event: Event) {
        self.inbox.borrow_mut().push(event);
        self.ctx.request_repaint();
    }

    pub fn fetch_meta(&self) {
        self.get_json::<Meta>("/api/meta", Event::Meta);
    }

    pub fn fetch_sessions(&self) {
        self.get_json::<Sessions>("/api/sessions", Event::Sessions);
    }

    pub fn fetch_gauntlet(&self, ids: &[String]) {
        if ids.is_empty() {
            return;
        }
        let url = format!("/api/gauntlet?ids={}", ids.join(","));
        self.get_json::<Gauntlet>(&url, Event::Gauntlet);
    }

    pub fn fetch_probe(&self, id: String) {
        let url = format!("/api/sessions/{id}/probe");
        self.get_json::<Cards>(&url, move |res| Event::Probe { id, res: res.map(|c| c.cards) });
    }

    pub fn send_action(&self, action: Action, id: String, name: String) {
        let (path, body) = match action {
            Action::Pull => (format!("/api/sessions/{id}/pull"), "{}".to_owned()),
            Action::Check => (format!("/api/sessions/{id}/components"), r#"{"mode":"check"}"#.to_owned()),
            Action::Update => (format!("/api/sessions/{id}/components"), r#"{"mode":"update"}"#.to_owned()),
            Action::Pause => (format!("/api/sessions/{id}/pause"), "{}".to_owned()),
            Action::Resume => (format!("/api/sessions/{id}/resume"), "{}".to_owned()),
            Action::Recover => (format!("/api/sessions/{id}/recover"), "{}".to_owned()),
            Action::Release => (format!("/api/sessions/{id}/release"), "{}".to_owned()),
        };
        let inbox = Rc::clone(&self.inbox);
        let ctx = self.ctx.clone();
        spawn_local(async move {
            let res = post_json(&path, &body).await;
            inbox.borrow_mut().push(Event::ActionDone { action, id, name, res });
            ctx.request_repaint();
        });
    }

    fn get_json<T: for<'de> Deserialize<'de> + 'static>(&self, url: &str, wrap: impl FnOnce(Result<T, String>) -> Event + 'static) {
        let url = url.to_owned();
        let inbox = Rc::clone(&self.inbox);
        let ctx = self.ctx.clone();
        spawn_local(async move {
            let res = fetch_text("GET", &url, None).await.and_then(|text| serde_json::from_str::<T>(&text).map_err(|e| format!("bad JSON: {e}")));
            inbox.borrow_mut().push(wrap(res));
            ctx.request_repaint();
        });
    }

    /// Subscribes to `/ws/stats` for `id`, closing any previous stream.
    pub fn watch_stats(&mut self, id: Option<&str>) {
        if self.stats.as_ref().map(|(cur, _)| cur.as_str()) == id {
            return;
        }
        if let Some((_, ws)) = self.stats.take() {
            close_ws(&ws);
        }
        let Some(id) = id else { return };
        let Some(url) = ws_url("/ws/stats", &[("id", id)]) else { return };
        let Ok(ws) = WebSocket::new(&url) else {
            self.push(Event::StatClosed { id: id.to_owned() });
            return;
        };
        let id_owned = id.to_owned();
        {
            let inbox = Rc::clone(&self.inbox);
            let ctx = self.ctx.clone();
            let id_msg = id_owned.clone();
            let on_msg = Closure::<dyn FnMut(MessageEvent)>::new(move |e: MessageEvent| {
                if let Some(text) = e.data().as_string()
                    && let Ok(frame) = serde_json::from_str::<Stat>(&text)
                {
                    inbox.borrow_mut().push(Event::Stat { id: id_msg.clone(), frame });
                    ctx.request_repaint();
                }
            });
            ws.set_onmessage(Some(on_msg.as_ref().unchecked_ref()));
            on_msg.forget();
        }
        {
            let inbox = Rc::clone(&self.inbox);
            let ctx = self.ctx.clone();
            let id_close = id_owned.clone();
            let on_close = Closure::<dyn FnMut(CloseEvent)>::new(move |_: CloseEvent| {
                inbox.borrow_mut().push(Event::StatClosed { id: id_close.clone() });
                ctx.request_repaint();
            });
            ws.set_onclose(Some(on_close.as_ref().unchecked_ref()));
            on_close.forget();
        }
        self.stats = Some((id_owned, ws));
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
        {
            let inbox = Rc::clone(&self.inbox);
            let ctx = self.ctx.clone();
            let on_open = Closure::<dyn FnMut()>::new(move || {
                inbox.borrow_mut().push(Event::TermOpen { seq });
                ctx.request_repaint();
            });
            ws.set_onopen(Some(on_open.as_ref().unchecked_ref()));
            on_open.forget();
        }
        {
            let inbox = Rc::clone(&self.inbox);
            let ctx = self.ctx.clone();
            let on_msg = Closure::<dyn FnMut(MessageEvent)>::new(move |e: MessageEvent| {
                let data = e.data();
                if let Some(text) = data.as_string() {
                    if let Ok(ctrl) = serde_json::from_str::<TermControl>(&text) {
                        match ctrl.t.as_str() {
                            "exit" => inbox.borrow_mut().push(Event::TermExit { seq, code: ctrl.code, note: ctrl.message }),
                            "refused" | "error" => inbox.borrow_mut().push(Event::TermError { seq, message: ctrl.message.unwrap_or_else(|| "terminal refused".into()) }),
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
            });
            ws.set_onmessage(Some(on_msg.as_ref().unchecked_ref()));
            on_msg.forget();
        }
        {
            let inbox = Rc::clone(&self.inbox);
            let ctx = self.ctx.clone();
            let on_close = Closure::<dyn FnMut(CloseEvent)>::new(move |e: CloseEvent| {
                let reason = e.reason();
                let note = (!reason.is_empty()).then_some(reason);
                inbox.borrow_mut().push(Event::TermExit { seq, code: None, note });
                ctx.request_repaint();
            });
            ws.set_onclose(Some(on_close.as_ref().unchecked_ref()));
            on_close.forget();
        }
        self.term = Some((seq, ws));
        seq
    }

    pub fn send_term_keys(&self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        if let Some((_, ws)) = &self.term
            && ws.ready_state() == WebSocket::OPEN
        {
            let text = String::from_utf8_lossy(bytes);
            if let Ok(frame) = serde_json::to_string(&serde_json::json!({ "t": "i", "d": text })) {
                let _ = ws.send_with_str(&frame);
            }
        }
    }

    pub fn send_term_resize(&self, cols: u16, rows: u16) {
        if let Some((_, ws)) = &self.term
            && ws.ready_state() == WebSocket::OPEN
        {
            let frame = format!(r#"{{"t":"r","c":{cols},"r":{rows}}}"#);
            let _ = ws.send_with_str(&frame);
        }
    }

    pub fn close_term(&mut self) {
        if let Some((_, ws)) = self.term.take() {
            close_ws(&ws);
        }
    }
}

impl Drop for Net {
    fn drop(&mut self) {
        if let Some((_, ws)) = self.stats.take() {
            close_ws(&ws);
        }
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

fn ws_url(path: &str, params: &[(&str, &str)]) -> Option<String> {
    let loc = web_sys::window()?.location();
    let proto = if loc.protocol().ok().as_deref() == Some("https:") { "wss:" } else { "ws:" };
    let host = loc.host().ok()?;
    let qs = UrlSearchParams::new().ok()?;
    for (k, v) in params {
        qs.append(k, v);
    }
    Some(format!("{proto}//{host}{path}?{}", qs.to_string().as_string().unwrap_or_default()))
}

async fn post_json(url: &str, body: &str) -> Result<String, String> {
    fetch_text("POST", url, Some(body)).await
}

async fn fetch_text(method: &str, url: &str, body: Option<&str>) -> Result<String, String> {
    let window = web_sys::window().ok_or_else(|| "no window".to_owned())?;
    let init = RequestInit::new();
    init.set_method(method);
    if let Some(b) = body {
        let headers = Headers::new().map_err(js_err)?;
        headers.set("content-type", "application/json").map_err(js_err)?;
        init.set_headers(&headers);
        init.set_body(&JsValue::from_str(b));
    }
    let req = Request::new_with_str_and_init(url, &init).map_err(js_err)?;
    let resp_val = JsFuture::from(window.fetch_with_request(&req)).await.map_err(js_err)?;
    let resp: Response = resp_val.dyn_into().map_err(js_err)?;
    let text_val = JsFuture::from(resp.text().map_err(js_err)?).await.map_err(js_err)?;
    let text = text_val.as_string().unwrap_or_default();
    if resp.ok() {
        Ok(text)
    } else {
        let parsed = serde_json::from_str::<ErrBody>(&text).ok();
        let msg = parsed
            .and_then(|e| e.error.or(e.message))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("HTTP {}", resp.status()));
        Err(msg)
    }
}

fn js_err(v: JsValue) -> String {
    v.as_string().or_else(|| js_sys::JSON::stringify(&v).ok().and_then(|s| s.as_string())).unwrap_or_else(|| "request failed".to_owned())
}

/// Reads `?id=` or `#<id>` from the browser URL for deep-linking.
pub fn initial_session_id() -> Option<String> {
    let loc = web_sys::window()?.location();
    if let Ok(search) = loc.search()
        && let Ok(params) = UrlSearchParams::new_with_str(&search)
        && let Some(id) = params.get("id").filter(|s| !s.is_empty())
    {
        return Some(id);
    }
    let hash = loc.hash().ok()?;
    let trimmed = hash.trim_start_matches('#');
    let id = trimmed.strip_prefix("session=").unwrap_or(trimmed);
    (!id.is_empty()).then(|| id.to_owned())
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
