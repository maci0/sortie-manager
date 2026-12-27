//! Terminal screen model (`vt100`) and egui renderer for the Flight deck's bottom dock.
//!
//! Pure Rust with no browser types, so its ANSI parsing, sizing and key encoding run under
//! `cargo test` natively as well as in WebAssembly.

use std::num::NonZeroU16;

use egui::text::{LayoutJob, TextFormat};
use egui::{Color32, Event, EventFilter, Key, Modifiers, Rect, Sense, Stroke, Ui, pos2, vec2};
use vt100::{Color, CursorStyle, Parser};

use crate::core::{Core, Op};
use crate::theme::{AMBER, CYAN, DIM, GREEN, NIGHT, PANEL, RED, ROUTE, SEAM, TEXT, mono};

const SCROLLBACK: usize = 2000;
const FONT_SIZE: f32 = 13.0;
const MIN_COLS: u16 = 20;
const MIN_ROWS: u16 = 4;
const MAX_COLS: u16 = 300;
const MAX_ROWS: u16 = 120;

/// Terminal tabs offered in the dock, matching `termArgv` in `src/termargv.ts`.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum TermKind {
    Attach,
    Shell,
    SessionShell,
    Logs,
    Dmesg,
}

impl TermKind {
    pub const ALL: [Self; 5] = [Self::Attach, Self::Shell, Self::SessionShell, Self::Logs, Self::Dmesg];

    pub fn label(self) -> &'static str {
        match self {
            Self::Attach => "Attach",
            Self::Shell => "Shell",
            Self::SessionShell => "Session shell",
            Self::Logs => "Logs",
            Self::Dmesg => "Kernel log",
        }
    }

    pub fn wire(self) -> &'static str {
        match self {
            Self::Attach => "attach",
            Self::Shell => "shell",
            Self::SessionShell => "session-shell",
            Self::Logs => "logs",
            Self::Dmesg => "dmesg",
        }
    }
}

#[derive(Clone, PartialEq, Eq, Debug, Default)]
pub enum TermStatus {
    #[default]
    Idle,
    Connecting,
    Open,
    Closed(Option<i32>, Option<String>),
    Error(String),
}

impl TermStatus {
    pub fn label(&self) -> String {
        match self {
            Self::Idle => "Idle".into(),
            Self::Connecting => "Connecting…".into(),
            Self::Open => "Connected".into(),
            Self::Closed(Some(code), _) => format!("Exited ({code})"),
            Self::Closed(None, Some(note)) => format!("Closed: {note}"),
            Self::Closed(None, None) => "Disconnected".into(),
            Self::Error(msg) => format!("Refused: {msg}"),
        }
    }
}

pub struct Term {
    parser: Parser,
    pub cols: u16,
    pub rows: u16,
    pub status: TermStatus,
    pub seq: u32,
    scroll_accum: f32,
    pub focused: bool,
}

impl Default for Term {
    fn default() -> Self {
        Self::new(80, 24)
    }
}

fn nz(v: u16) -> NonZeroU16 {
    NonZeroU16::new(v.max(1)).unwrap_or(NonZeroU16::MIN)
}

impl Term {
    pub fn new(cols: u16, rows: u16) -> Self {
        let cols = cols.clamp(MIN_COLS, MAX_COLS);
        let rows = rows.clamp(MIN_ROWS, MAX_ROWS);
        Self { parser: Parser::new(nz(rows), nz(cols), SCROLLBACK), cols, rows, status: TermStatus::Idle, seq: 0, scroll_accum: 0.0, focused: false }
    }

    pub fn reset(&mut self, cols: u16, rows: u16) {
        self.cols = cols.clamp(MIN_COLS, MAX_COLS);
        self.rows = rows.clamp(MIN_ROWS, MAX_ROWS);
        self.parser = Parser::new(nz(self.rows), nz(self.cols), SCROLLBACK);
        self.status = TermStatus::Idle;
        self.scroll_accum = 0.0;
    }

    pub fn feed(&mut self, bytes: &[u8]) {
        self.parser.process(bytes);
    }

    /// Resizes the screen; returns `true` when dimensions changed so the caller can notify `/ws/term`.
    pub fn resize(&mut self, cols: u16, rows: u16) -> bool {
        let cols = cols.clamp(MIN_COLS, MAX_COLS);
        let rows = rows.clamp(MIN_ROWS, MAX_ROWS);
        if cols == self.cols && rows == self.rows {
            return false;
        }
        self.cols = cols;
        self.rows = rows;
        self.parser.set_size(nz(rows), nz(cols));
        true
    }

    pub fn scroll_by(&mut self, lines: i32) {
        let cur = self.parser.screen().scrollback();
        let next = if lines > 0 { cur.saturating_add(lines as usize) } else { cur.saturating_sub(lines.unsigned_abs() as usize) };
        let max = self.parser.screen().scrollback_len();
        self.parser.screen_mut().set_scrollback(next.min(max));
    }

    /// Draws the terminal grid, collects keyboard input into `core` (`Op::Key`) and returns
    /// `(resized, extra_paste_bytes)` where `extra_paste_bytes` carries large pastes past the
    /// 1 KB `Core::keys` buffer.
    pub fn paint(&mut self, ui: &mut Ui, core: &mut Core, interactive: bool) -> (Option<(u16, u16)>, Vec<u8>) {
        let font = mono(FONT_SIZE);
        let cell_w = ui.fonts_mut(|f| f.glyph_width(&font, 'M')).max(6.0);
        let cell_h = ui.fonts_mut(|f| f.row_height(&font)).max(14.0);

        let avail = ui.available_size();
        let (rect, response) = ui.allocate_exact_size(vec2(avail.x.max(120.0), avail.y.max(80.0)), Sense::click());
        let pad = 6.0;
        let inner = rect.shrink(pad);
        let cols = ((inner.width() / cell_w).floor() as u16).clamp(MIN_COLS, MAX_COLS);
        let rows = ((inner.height() / cell_h).floor() as u16).clamp(MIN_ROWS, MAX_ROWS);
        let resized = self.resize(cols, rows).then_some((self.cols, self.rows));

        if response.clicked() {
            response.request_focus();
        }
        let focused = response.has_focus();
        self.focused = focused;

        // Lock Escape, Tab, and Arrow keys so egui focus navigation never steals terminal keys.
        if focused {
            ui.memory_mut(|m| {
                m.set_focus_lock_filter(
                    response.id,
                    EventFilter { tab: true, horizontal_arrows: true, vertical_arrows: true, escape: true },
                );
            });
        }

        // Smooth scrollback wheel when hovering the terminal.
        if response.hovered() {
            let dy = ui.input(|i| i.smooth_scroll_delta.y);
            if dy != 0.0 {
                self.scroll_accum += dy;
                let lines = (self.scroll_accum / cell_h).trunc() as i32;
                if lines != 0 {
                    self.scroll_accum -= lines as f32 * cell_h;
                    self.scroll_by(lines);
                }
            }
        }

        let mut paste_out = Vec::new();
        // Capture keyboard input when focused and connected.
        if focused && interactive {
            let app_cursor = self.parser.screen().application_cursor();
            let bracketed_paste = self.parser.screen().bracketed_paste();
            let alt_screen = self.parser.screen().alternate_screen();
            let page_lines = i32::from(self.rows.saturating_sub(1).max(1));
            let mut keys: Vec<([u8; 8], u8)> = Vec::new();
            let mut local_scroll: i32 = 0;

            ui.input(|input| {
                for ev in &input.events {
                    match ev {
                        Event::Text(text) => {
                            if !input.modifiers.ctrl && !input.modifiers.alt && !input.modifiers.mac_cmd {
                                push_utf8(&mut keys, text);
                            }
                        }
                        Event::Paste(text) => {
                            let normalized = text.replace("\r\n", "\r").replace('\n', "\r");
                            if bracketed_paste {
                                paste_out.extend_from_slice(b"\x1b[200~");
                                paste_out.extend_from_slice(normalized.replace("\x1b[201~", "").as_bytes());
                                paste_out.extend_from_slice(b"\x1b[201~");
                            } else {
                                paste_out.extend_from_slice(normalized.as_bytes());
                            }
                        }
                        Event::Key { key, pressed: true, modifiers, .. } => {
                            if !alt_screen && modifiers.shift && !modifiers.ctrl && !modifiers.alt && !modifiers.mac_cmd {
                                if *key == Key::PageUp {
                                    local_scroll += page_lines;
                                    continue;
                                } else if *key == Key::PageDown {
                                    local_scroll -= page_lines;
                                    continue;
                                }
                            }
                            if let Some(seq) = encode_key(*key, *modifiers, app_cursor) {
                                keys.push(seq);
                            }
                        }
                        _ => {}
                    }
                }
            });
            if local_scroll != 0 {
                self.scroll_by(local_scroll);
            }
            if !keys.is_empty() || !paste_out.is_empty() {
                // Typing snaps back to the live bottom of scrollback.
                if self.parser.screen().scrollback() > 0 {
                    self.parser.screen_mut().set_scrollback(0);
                    self.scroll_accum = 0.0;
                }
                for (buf, len) in keys {
                    core.apply(Op::Key(buf, len));
                }
            }
        }

        let outer = ui.painter_at(rect);
        outer.rect_filled(rect, 4.0, NIGHT);
        outer.rect_stroke(rect, 4.0, Stroke::new(1.0, if focused { ROUTE } else { SEAM }), egui::StrokeKind::Inside);

        let painter = ui.painter_at(inner);
        let screen = self.parser.screen();
        let (cur_row, cur_col) = screen.cursor_position();
        let show_cursor = !screen.hide_cursor() && screen.scrollback() == 0;
        let cursor_style = screen.cursor_style();
        let block_cursor = show_cursor && focused && matches!(cursor_style, CursorStyle::Default | CursorStyle::BlinkBlock | CursorStyle::SteadyBlock);

        for row in 0..self.rows {
            let y = inner.top() + f32::from(row) * cell_h;
            if y + cell_h > inner.bottom() + 0.5 {
                break;
            }
            // Pass 1: batched background runs and underline runs per row.
            let mut bg_run: Option<(u16, u16, Color32)> = None;
            let mut ul_run: Option<(u16, u16, Color32)> = None;
            let flush_bg = |run: &mut Option<(u16, u16, Color32)>| {
                if let Some((start, end, color)) = run.take() {
                    let x0 = inner.left() + f32::from(start) * cell_w;
                    painter.rect_filled(Rect::from_min_size(pos2(x0, y), vec2(f32::from(end - start) * cell_w, cell_h)), 0.0, color);
                }
            };
            let flush_ul = |run: &mut Option<(u16, u16, Color32)>| {
                if let Some((start, end, color)) = run.take() {
                    let x0 = inner.left() + f32::from(start) * cell_w;
                    let x1 = inner.left() + f32::from(end) * cell_w;
                    let uy = y + cell_h - 1.5;
                    painter.line_segment([pos2(x0, uy), pos2(x1, uy)], Stroke::new(1.0, color));
                }
            };

            // Pass 2: batched single-cell ASCII text runs using LayoutJob; wide/non-ASCII placed individually.
            let mut job = LayoutJob::default();
            let mut run_start_col: Option<u16> = None;
            let mut run_buf = String::new();
            let mut run_style: Option<(Color32, bool)> = None;
            let flush_text_run = |job: &mut LayoutJob, buf: &mut String, style: &mut Option<(Color32, bool)>| {
                if !buf.is_empty()
                    && let Some((fg, italic)) = *style
                {
                    job.append(buf, 0.0, TextFormat { font_id: font.clone(), color: fg, italics: italic, ..Default::default() });
                    buf.clear();
                }
            };
            let flush_job = |job: &mut LayoutJob, start: &mut Option<u16>, buf: &mut String, style: &mut Option<(Color32, bool)>| {
                flush_text_run(job, buf, style);
                if let Some(sc) = start.take()
                    && !job.is_empty()
                {
                    let galley = painter.layout_job(std::mem::take(job));
                    painter.galley(pos2(inner.left() + f32::from(sc) * cell_w, y), galley, TEXT);
                }
                *style = None;
            };

            let mut col = 0u16;
            while col < self.cols {
                let Some(cell) = screen.cell(row, col) else {
                    flush_bg(&mut bg_run);
                    flush_ul(&mut ul_run);
                    flush_job(&mut job, &mut run_start_col, &mut run_buf, &mut run_style);
                    col += 1;
                    continue;
                };
                if cell.is_wide_continuation() {
                    col += 1;
                    continue;
                }
                let span = if cell.is_wide() { 2 } else { 1 };
                let (mut fg, mut bg) = (resolve_color(cell.fgcolor(), true, cell.bold()), resolve_color(cell.bgcolor(), false, false));
                if cell.dim() {
                    fg = fg.gamma_multiply(0.65);
                }
                if cell.inverse() {
                    std::mem::swap(&mut fg, &mut bg);
                }
                if block_cursor && row == cur_row && col == cur_col {
                    bg = ROUTE;
                    fg = NIGHT;
                }

                if bg != NIGHT {
                    match &mut bg_run {
                        Some((_, end, c)) if *end == col && *c == bg => *end = col + span,
                        _ => {
                            flush_bg(&mut bg_run);
                            bg_run = Some((col, col + span, bg));
                        }
                    }
                } else {
                    flush_bg(&mut bg_run);
                }

                if cell.underline() {
                    match &mut ul_run {
                        Some((_, end, c)) if *end == col && *c == fg => *end = col + span,
                        _ => {
                            flush_ul(&mut ul_run);
                            ul_run = Some((col, col + span, fg));
                        }
                    }
                } else {
                    flush_ul(&mut ul_run);
                }

                let text = if cell.has_contents() { cell.contents() } else { " " };
                let is_simple_ascii = span == 1 && text.len() == 1 && text.as_bytes()[0].is_ascii();
                if is_simple_ascii {
                    if run_start_col.is_none() {
                        run_start_col = Some(col);
                    }
                    let st = (fg, cell.italic());
                    if run_style != Some(st) {
                        flush_text_run(&mut job, &mut run_buf, &mut run_style);
                        run_style = Some(st);
                    }
                    run_buf.push_str(text);
                } else {
                    flush_job(&mut job, &mut run_start_col, &mut run_buf, &mut run_style);
                    if cell.has_contents() && text != " " {
                        let x = inner.left() + f32::from(col) * cell_w;
                        painter.text(pos2(x, y), egui::Align2::LEFT_TOP, text, font.clone(), fg);
                    }
                }

                col += span;
            }
            flush_bg(&mut bg_run);
            flush_ul(&mut ul_run);
            flush_job(&mut job, &mut run_start_col, &mut run_buf, &mut run_style);
        }

        // Draw non-block or unfocused cursor overlay.
        if show_cursor && cur_row < self.rows && cur_col < self.cols && !block_cursor {
            let is_wide = screen.cell(cur_row, cur_col).is_some_and(vt100::Cell::is_wide);
            let cw = cell_w * if is_wide { 2.0 } else { 1.0 };
            let cx = inner.left() + f32::from(cur_col) * cell_w;
            let cy = inner.top() + f32::from(cur_row) * cell_h;
            let crect = Rect::from_min_size(pos2(cx, cy), vec2(cw, cell_h));
            if !focused {
                painter.rect_stroke(crect, 1.0, Stroke::new(1.0, DIM), egui::StrokeKind::Inside);
            } else {
                match cursor_style {
                    CursorStyle::BlinkUnderline | CursorStyle::SteadyUnderline => {
                        painter.rect_filled(Rect::from_min_size(pos2(cx, cy + cell_h - 2.0), vec2(cw, 2.0)), 0.0, ROUTE);
                    }
                    CursorStyle::BlinkVerticalBar | CursorStyle::SteadyVerticalBar => {
                        painter.rect_filled(Rect::from_min_size(pos2(cx, cy), vec2(2.0, cell_h)), 0.0, ROUTE);
                    }
                    _ => {}
                }
            }
        }

        if screen.scrollback() > 0 {
            let badge = format!("↑ {} lines", screen.scrollback());
            let pos = pos2(rect.right() - 8.0, rect.top() + 8.0);
            let galley = outer.layout_no_wrap(badge, mono(11.0), TEXT);
            let brect = Rect::from_min_size(pos2(pos.x - galley.size().x - 10.0, pos.y), galley.size() + vec2(10.0, 4.0));
            outer.rect_filled(brect, 4.0, PANEL);
            outer.rect_stroke(brect, 4.0, Stroke::new(1.0, SEAM), egui::StrokeKind::Inside);
            outer.galley(brect.min + vec2(5.0, 2.0), galley, TEXT);
        }

        (resized, paste_out)
    }
}

/// Splits UTF-8 text into ≤8-byte chunks on `char` boundaries so no `Op::Key` splits a codepoint.
pub fn push_utf8(out: &mut Vec<([u8; 8], u8)>, text: &str) {
    let mut buf = [0u8; 8];
    let mut len = 0usize;
    let mut tmp = [0u8; 4];
    for ch in text.chars() {
        let s = ch.encode_utf8(&mut tmp).as_bytes();
        if len + s.len() > 8 {
            out.push((buf, len as u8));
            buf = [0u8; 8];
            len = 0;
        }
        buf[len..len + s.len()].copy_from_slice(s);
        len += s.len();
    }
    if len > 0 {
        out.push((buf, len as u8));
    }
}

fn seq(bytes: &[u8]) -> ([u8; 8], u8) {
    let mut buf = [0u8; 8];
    let n = bytes.len().min(8);
    buf[..n].copy_from_slice(&bytes[..n]);
    (buf, n as u8)
}

fn csi_mod(code: u8, mods: Modifiers, app_cursor: bool) -> ([u8; 8], u8) {
    let m = 1 + u8::from(mods.shift) + 2 * u8::from(mods.alt) + 4 * u8::from(mods.ctrl);
    if m == 1 {
        if app_cursor { seq(&[0x1b, b'O', code]) } else { seq(&[0x1b, b'[', code]) }
    } else {
        seq(&[0x1b, b'[', b'1', b';', b'0' + m, code])
    }
}

fn csi_tilde(num: &[u8], mods: Modifiers) -> ([u8; 8], u8) {
    let m = 1 + u8::from(mods.shift) + 2 * u8::from(mods.alt) + 4 * u8::from(mods.ctrl);
    let mut out = [0u8; 8];
    let mut i = 0;
    out[i] = 0x1b;
    i += 1;
    out[i] = b'[';
    i += 1;
    for &b in num {
        out[i] = b;
        i += 1;
    }
    if m > 1 {
        out[i] = b';';
        i += 1;
        out[i] = b'0' + m;
        i += 1;
    }
    out[i] = b'~';
    i += 1;
    (out, i as u8)
}

fn letter_ascii(key: Key) -> Option<u8> {
    Some(match key {
        Key::A => b'a',
        Key::B => b'b',
        Key::C => b'c',
        Key::D => b'd',
        Key::E => b'e',
        Key::F => b'f',
        Key::G => b'g',
        Key::H => b'h',
        Key::I => b'i',
        Key::J => b'j',
        Key::K => b'k',
        Key::L => b'l',
        Key::M => b'm',
        Key::N => b'n',
        Key::O => b'o',
        Key::P => b'p',
        Key::Q => b'q',
        Key::R => b'r',
        Key::S => b's',
        Key::T => b't',
        Key::U => b'u',
        Key::V => b'v',
        Key::W => b'w',
        Key::X => b'x',
        Key::Y => b'y',
        Key::Z => b'z',
        _ => return None,
    })
}

/// Translates an egui key press into VT100/xterm bytes.
pub fn encode_key(key: Key, mods: Modifiers, app_cursor: bool) -> Option<([u8; 8], u8)> {
    // On Linux/Windows egui sets `mods.command == mods.ctrl`, so check `!mods.mac_cmd` instead.
    if mods.ctrl && !mods.alt && !mods.mac_cmd && !mods.shift {
        let ctrl_byte = match key {
            Key::Space | Key::Num2 => Some(0x00),
            Key::OpenBracket => Some(0x1b),
            Key::Backslash => Some(0x1c),
            Key::CloseBracket => Some(0x1d),
            Key::Num6 => Some(0x1e),
            Key::Minus => Some(0x1f),
            Key::Backspace => Some(0x08),
            other => letter_ascii(other).map(|c| c - b'a' + 1),
        };
        if let Some(b) = ctrl_byte {
            return Some(seq(&[b]));
        }
    }
    if mods.alt && !mods.ctrl && !mods.mac_cmd {
        if key == Key::Backspace {
            return Some(seq(&[0x1b, 0x7f]));
        }
        if key == Key::Enter {
            return Some(seq(&[0x1b, b'\r']));
        }
        if key == Key::Period {
            return Some(seq(&[0x1b, b'.']));
        }
        if let Some(c) = letter_ascii(key) {
            let b = if mods.shift { c.to_ascii_uppercase() } else { c };
            return Some(seq(&[0x1b, b]));
        }
    }
    match key {
        Key::Enter => Some(seq(b"\r")),
        Key::Backspace => Some(seq(&[0x7f])),
        Key::Tab => Some(if mods.shift { seq(b"\x1b[Z") } else { seq(b"\t") }),
        Key::Escape => Some(seq(&[0x1b])),
        Key::ArrowUp => Some(csi_mod(b'A', mods, app_cursor)),
        Key::ArrowDown => Some(csi_mod(b'B', mods, app_cursor)),
        Key::ArrowRight => Some(csi_mod(b'C', mods, app_cursor)),
        Key::ArrowLeft => Some(csi_mod(b'D', mods, app_cursor)),
        Key::Home => Some(csi_mod(b'H', mods, app_cursor)),
        Key::End => Some(csi_mod(b'F', mods, app_cursor)),
        Key::Insert => Some(csi_tilde(b"2", mods)),
        Key::Delete => Some(csi_tilde(b"3", mods)),
        Key::PageUp => Some(csi_tilde(b"5", mods)),
        Key::PageDown => Some(csi_tilde(b"6", mods)),
        Key::F1 => Some(csi_mod(b'P', mods, true)),
        Key::F2 => Some(csi_mod(b'Q', mods, true)),
        Key::F3 => Some(csi_mod(b'R', mods, true)),
        Key::F4 => Some(csi_mod(b'S', mods, true)),
        Key::F5 => Some(csi_tilde(b"15", mods)),
        Key::F6 => Some(csi_tilde(b"17", mods)),
        Key::F7 => Some(csi_tilde(b"18", mods)),
        Key::F8 => Some(csi_tilde(b"19", mods)),
        Key::F9 => Some(csi_tilde(b"20", mods)),
        Key::F10 => Some(csi_tilde(b"21", mods)),
        Key::F11 => Some(csi_tilde(b"23", mods)),
        Key::F12 => Some(csi_tilde(b"24", mods)),
        _ => None,
    }
}

fn resolve_color(color: Color, is_fg: bool, bold: bool) -> Color32 {
    match color {
        Color::Default => if is_fg { TEXT } else { NIGHT },
        Color::Rgb(r, g, b) => Color32::from_rgb(r, g, b),
        Color::Idx(i) => {
            let idx = if is_fg && bold && i < 8 { i + 8 } else { i };
            ansi_color(idx)
        }
    }
}

fn ansi_color(idx: u8) -> Color32 {
    const ANSI16: [Color32; 16] = [
        Color32::from_rgb(0x15, 0x19, 0x26),
        RED,
        GREEN,
        AMBER,
        ROUTE,
        Color32::from_rgb(0xc6, 0x99, 0xff),
        CYAN,
        Color32::from_rgb(0xd4, 0xdc, 0xf0),
        Color32::from_rgb(0x52, 0x5c, 0x74),
        Color32::from_rgb(0xff, 0xa3, 0xae),
        Color32::from_rgb(0x6e, 0xee, 0xc2),
        Color32::from_rgb(0xfc, 0xd7, 0x8e),
        Color32::from_rgb(0xb8, 0xc3, 0xff),
        Color32::from_rgb(0xd8, 0xb8, 0xff),
        Color32::from_rgb(0x9a, 0xdd, 0xff),
        TEXT,
    ];
    match idx {
        0..=15 => ANSI16[idx as usize],
        16..=231 => {
            let c = idx - 16;
            let (r, g, b) = (c / 36, (c / 6) % 6, c % 6);
            let step = |v: u8| if v == 0 { 0 } else { 55 + v * 40 };
            Color32::from_rgb(step(r), step(g), step(b))
        }
        232..=255 => {
            let v = 8 + (idx - 232) * 10;
            Color32::from_rgb(v, v, v)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ansi_and_tracks_cursor() {
        let mut t = Term::new(40, 10);
        t.feed(b"\x1b[32mhello\x1b[0m world");
        assert_eq!(t.parser.screen().contents().trim(), "hello world");
        assert_eq!(t.parser.screen().cursor_position(), (0, 11));
        assert_eq!(t.parser.screen().cell(0, 0).map(|c| c.fgcolor()), Some(Color::Idx(2)));
    }

    #[test]
    fn encodes_control_alt_function_and_navigation_keys() {
        // Linux/Windows egui sets `command: true` alongside `ctrl: true`.
        let ctrl_linux = Modifiers { ctrl: true, command: true, ..Modifiers::NONE };
        assert_eq!(encode_key(Key::C, ctrl_linux, false), Some(seq(&[0x03])));
        let ctrl_shift = Modifiers { ctrl: true, command: true, shift: true, ..Modifiers::NONE };
        assert_eq!(encode_key(Key::C, ctrl_shift, false), None);
        let alt = Modifiers { alt: true, ..Modifiers::NONE };
        assert_eq!(encode_key(Key::B, alt, false), Some(seq(b"\x1bb")));
        assert_eq!(encode_key(Key::ArrowUp, Modifiers::NONE, false), Some(seq(b"\x1b[A")));
        assert_eq!(encode_key(Key::ArrowUp, Modifiers::NONE, true), Some(seq(b"\x1bOA")));
        assert_eq!(encode_key(Key::ArrowLeft, ctrl_linux, false), Some(seq(b"\x1b[1;5D")));
        assert_eq!(encode_key(Key::F5, Modifiers::NONE, false), Some(seq(b"\x1b[15~")));
        assert_eq!(encode_key(Key::Enter, Modifiers::NONE, false), Some(seq(b"\r")));
    }

    #[test]
    fn push_utf8_never_splits_multibyte_codepoints() {
        let mut chunks = Vec::new();
        push_utf8(&mut chunks, "aaaaééé😀");
        for (buf, len) in chunks {
            assert!(std::str::from_utf8(&buf[..len as usize]).is_ok());
        }
    }

    #[test]
    fn resize_clamps_and_reports_change() {
        let mut t = Term::new(80, 24);
        assert!(!t.resize(80, 24));
        assert!(t.resize(100, 30));
        assert_eq!((t.cols, t.rows), (100, 30));
        assert!(t.resize(1, 1));
        assert_eq!((t.cols, t.rows), (MIN_COLS, MIN_ROWS));
    }
}
