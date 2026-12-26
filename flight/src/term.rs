//! Terminal screen model (`vt100`) and egui renderer for the Flight deck's bottom dock.
//!
//! Pure Rust with no browser types, so its ANSI parsing, sizing and key encoding run under
//! `cargo test` natively as well as in WebAssembly.

use std::num::NonZeroU16;

use egui::{Color32, Event, Key, Modifiers, Rect, Sense, Stroke, Ui, pos2, vec2};
use vt100::{Color, Parser};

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
}

impl TermKind {
    pub const ALL: [Self; 4] = [Self::Attach, Self::Shell, Self::SessionShell, Self::Logs];

    pub fn label(self) -> &'static str {
        match self {
            Self::Attach => "Attach",
            Self::Shell => "Shell",
            Self::SessionShell => "Session shell",
            Self::Logs => "Logs",
        }
    }

    pub fn wire(self) -> &'static str {
        match self {
            Self::Attach => "attach",
            Self::Shell => "shell",
            Self::SessionShell => "session-shell",
            Self::Logs => "logs",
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
        Self { parser: Parser::new(nz(rows), nz(cols), SCROLLBACK), cols, rows, status: TermStatus::Idle, seq: 0 }
    }

    pub fn reset(&mut self, cols: u16, rows: u16) {
        self.cols = cols.clamp(MIN_COLS, MAX_COLS);
        self.rows = rows.clamp(MIN_ROWS, MAX_ROWS);
        self.parser = Parser::new(nz(self.rows), nz(self.cols), SCROLLBACK);
        self.status = TermStatus::Idle;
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

    /// Draws the terminal grid and collects keyboard input into `core` (`Op::Key`).
    /// Returns `Some((cols, rows))` if the available size changed.
    pub fn paint(&mut self, ui: &mut Ui, core: &mut Core, interactive: bool) -> Option<(u16, u16)> {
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

        // Scrollback wheel when hovering the terminal.
        if response.hovered() {
            let dy = ui.input(|i| i.smooth_scroll_delta.y);
            if dy.abs() > 1.0 {
                self.scroll_by((dy / cell_h).round() as i32);
            }
        }

        // Capture keyboard input when focused and connected.
        if focused && interactive {
            let app_cursor = self.parser.screen().application_cursor();
            let mut keys: Vec<([u8; 8], u8)> = Vec::new();
            ui.input(|input| {
                for ev in &input.events {
                    match ev {
                        Event::Text(text) => {
                            if !input.modifiers.ctrl && !input.modifiers.command {
                                push_utf8(&mut keys, text.as_bytes());
                            }
                        }
                        Event::Paste(text) => {
                            push_utf8(&mut keys, text.as_bytes());
                        }
                        Event::Key { key, pressed: true, modifiers, .. } => {
                            if let Some(seq) = encode_key(*key, *modifiers, app_cursor) {
                                keys.push(seq);
                            }
                        }
                        _ => {}
                    }
                }
            });
            if !keys.is_empty() {
                // Typing snaps back to the live bottom of scrollback.
                if self.parser.screen().scrollback() > 0 {
                    self.parser.screen_mut().set_scrollback(0);
                }
                for (buf, len) in keys {
                    core.apply(Op::Key(buf, len));
                }
            }
        }

        let painter = ui.painter_at(rect);
        painter.rect_filled(rect, 4.0, NIGHT);
        painter.rect_stroke(rect, 4.0, Stroke::new(1.0, if focused { ROUTE } else { SEAM }), egui::StrokeKind::Inside);

        let screen = self.parser.screen();
        let (cur_row, cur_col) = screen.cursor_position();
        let show_cursor = !screen.hide_cursor() && screen.scrollback() == 0;

        for row in 0..self.rows {
            let y = inner.top() + f32::from(row) * cell_h;
            if y > inner.bottom() {
                break;
            }
            // Batch runs of identical foreground style per row to keep draw calls small.
            let mut col = 0u16;
            while col < self.cols {
                let Some(cell) = screen.cell(row, col) else {
                    col += 1;
                    continue;
                };
                if cell.is_wide_continuation() {
                    col += 1;
                    continue;
                }
                let (mut fg, mut bg) = (resolve_color(cell.fgcolor(), true), resolve_color(cell.bgcolor(), false));
                if cell.inverse() {
                    std::mem::swap(&mut fg, &mut bg);
                }
                if cell.dim() {
                    fg = fg.gamma_multiply(0.65);
                }
                let x = inner.left() + f32::from(col) * cell_w;
                let span = if cell.is_wide() { 2 } else { 1 };
                if bg != NIGHT {
                    painter.rect_filled(Rect::from_min_size(pos2(x, y), vec2(cell_w * f32::from(span), cell_h)), 0.0, bg);
                }
                if cell.has_contents() {
                    let text = cell.contents();
                    if text != " " {
                        painter.text(pos2(x, y), egui::Align2::LEFT_TOP, text, font.clone(), fg);
                    }
                }
                if cell.underline() {
                    let uy = y + cell_h - 1.5;
                    painter.line_segment([pos2(x, uy), pos2(x + cell_w * f32::from(span), uy)], Stroke::new(1.0, fg));
                }
                col += span;
            }
        }

        if show_cursor && cur_row < self.rows && cur_col < self.cols {
            let cx = inner.left() + f32::from(cur_col) * cell_w;
            let cy = inner.top() + f32::from(cur_row) * cell_h;
            let crect = Rect::from_min_size(pos2(cx, cy), vec2(cell_w, cell_h));
            if focused {
                painter.rect_filled(crect, 1.0, ROUTE.gamma_multiply(0.75));
            } else {
                painter.rect_stroke(crect, 1.0, Stroke::new(1.0, DIM), egui::StrokeKind::Inside);
            }
        }

        if screen.scrollback() > 0 {
            let badge = format!("↑ {} lines", screen.scrollback());
            let pos = pos2(rect.right() - 8.0, rect.top() + 8.0);
            let galley = painter.layout_no_wrap(badge, mono(11.0), TEXT);
            let brect = Rect::from_min_size(pos2(pos.x - galley.size().x - 10.0, pos.y), galley.size() + vec2(10.0, 4.0));
            painter.rect_filled(brect, 4.0, PANEL);
            painter.rect_stroke(brect, 4.0, Stroke::new(1.0, SEAM), egui::StrokeKind::Inside);
            painter.galley(brect.min + vec2(5.0, 2.0), galley, TEXT);
        }

        resized
    }
}

fn push_utf8(out: &mut Vec<([u8; 8], u8)>, bytes: &[u8]) {
    for chunk in bytes.chunks(8) {
        let mut buf = [0u8; 8];
        buf[..chunk.len()].copy_from_slice(chunk);
        out.push((buf, chunk.len() as u8));
    }
}

fn seq(bytes: &[u8]) -> ([u8; 8], u8) {
    let mut buf = [0u8; 8];
    let n = bytes.len().min(8);
    buf[..n].copy_from_slice(&bytes[..n]);
    (buf, n as u8)
}

/// Translates an egui key press into VT100/xterm bytes.
pub fn encode_key(key: Key, mods: Modifiers, app_cursor: bool) -> Option<([u8; 8], u8)> {
    if mods.ctrl && !mods.alt && !mods.command {
        let ctrl_byte = match key {
            Key::A => Some(0x01),
            Key::B => Some(0x02),
            Key::C => Some(0x03),
            Key::D => Some(0x04),
            Key::E => Some(0x05),
            Key::F => Some(0x06),
            Key::G => Some(0x07),
            Key::H => Some(0x08),
            Key::I => Some(0x09),
            Key::J => Some(0x0a),
            Key::K => Some(0x0b),
            Key::L => Some(0x0c),
            Key::M => Some(0x0d),
            Key::N => Some(0x0e),
            Key::O => Some(0x0f),
            Key::P => Some(0x10),
            Key::Q => Some(0x11),
            Key::R => Some(0x12),
            Key::S => Some(0x13),
            Key::T => Some(0x14),
            Key::U => Some(0x15),
            Key::V => Some(0x16),
            Key::W => Some(0x17),
            Key::X => Some(0x18),
            Key::Y => Some(0x19),
            Key::Z => Some(0x1a),
            Key::OpenBracket => Some(0x1b),
            Key::Backslash => Some(0x1c),
            Key::CloseBracket => Some(0x1d),
            _ => None,
        };
        if let Some(b) = ctrl_byte {
            return Some(seq(&[b]));
        }
    }
    let arrow = |ch: u8| if app_cursor { seq(&[0x1b, b'O', ch]) } else { seq(&[0x1b, b'[', ch]) };
    match key {
        Key::Enter => Some(seq(b"\r")),
        Key::Backspace => Some(seq(&[0x7f])),
        Key::Tab => Some(if mods.shift { seq(b"\x1b[Z") } else { seq(b"\t") }),
        Key::Escape => Some(seq(&[0x1b])),
        Key::ArrowUp => Some(arrow(b'A')),
        Key::ArrowDown => Some(arrow(b'B')),
        Key::ArrowRight => Some(arrow(b'C')),
        Key::ArrowLeft => Some(arrow(b'D')),
        Key::Home => Some(seq(b"\x1b[H")),
        Key::End => Some(seq(b"\x1b[F")),
        Key::Insert => Some(seq(b"\x1b[2~")),
        Key::Delete => Some(seq(b"\x1b[3~")),
        Key::PageUp => Some(seq(b"\x1b[5~")),
        Key::PageDown => Some(seq(b"\x1b[6~")),
        _ => None,
    }
}

fn resolve_color(color: Color, is_fg: bool) -> Color32 {
    match color {
        Color::Default => if is_fg { TEXT } else { NIGHT },
        Color::Rgb(r, g, b) => Color32::from_rgb(r, g, b),
        Color::Idx(i) => ansi_color(i),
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
    fn encodes_control_and_navigation_keys() {
        let ctrl = Modifiers { ctrl: true, ..Modifiers::NONE };
        assert_eq!(encode_key(Key::C, ctrl, false), Some(seq(&[0x03])));
        assert_eq!(encode_key(Key::ArrowUp, Modifiers::NONE, false), Some(seq(b"\x1b[A")));
        assert_eq!(encode_key(Key::ArrowUp, Modifiers::NONE, true), Some(seq(b"\x1bOA")));
        assert_eq!(encode_key(Key::Enter, Modifiers::NONE, false), Some(seq(b"\r")));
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
