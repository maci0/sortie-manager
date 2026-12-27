//! Colours, type and the few drawing helpers every panel shares. The colours are the tokens of
//! `web/style.css`; the type is B612, drawn for the displays of an aircraft cockpit.

use std::sync::Arc;

use egui::{Align2, Color32, FontData, FontDefinitions, FontFamily, FontId, Painter, Pos2, Rect, Response, Sense, Stroke, Ui, pos2, vec2};
use fastframe_ui::{BaseColors, Colors, Icon, Look, Theme, Tooltip, Weight};

use crate::core::Lamp;

const fn hex(rgb: u32) -> Color32 {
    Color32::from_rgb((rgb >> 16) as u8, (rgb >> 8) as u8, rgb as u8)
}
pub const NIGHT: Color32 = hex(0x0b0e16);
pub const PANEL: Color32 = hex(0x121621);
pub const RAISED: Color32 = hex(0x1d2331);
pub const SELECT: Color32 = hex(0x24294a);
pub const SEAM: Color32 = hex(0x282e3e);
pub const TEXT: Color32 = hex(0xf2f5ff);
pub const DIM: Color32 = hex(0xa6b0c6);
pub const CYAN: Color32 = hex(0x70ccff);
pub const ROUTE: Color32 = hex(0x9eabff);
pub const AMBER: Color32 = hex(0xf8c46a);
pub const RED: Color32 = hex(0xff8896);
pub const GREEN: Color32 = hex(0x48dfac);
pub const IDLE: Color32 = hex(0x9ca8c2);

pub const SMALL: f32 = 12.0;
pub const BODY: f32 = 13.5;
pub const TITLE: f32 = 17.0;
pub const FIGURE: f32 = 30.0;

pub fn lamp(lamp: Lamp) -> Color32 {
    match lamp {
        Lamp::Failed => RED,
        Lamp::Caution => AMBER,
        Lamp::Running => GREEN,
        Lamp::Idle => IDLE,
    }
}

pub fn plain(size: f32) -> FontId {
    FontId::proportional(size)
}
pub fn bold(size: f32) -> FontId {
    FontId::new(size, FontFamily::Name(Weight::Bold.name().into()))
}
pub fn mono(size: f32) -> FontId {
    FontId::monospace(size)
}

fn fonts() -> FontDefinitions {
    let mut out = FontDefinitions::default();
    for (name, bytes) in [
        ("B612", include_bytes!("../fonts/B612-Regular.ttf").as_slice()),
        ("B612 Bold", include_bytes!("../fonts/B612-Bold.ttf").as_slice()),
        ("B612 Mono", include_bytes!("../fonts/B612Mono-Regular.ttf").as_slice()),
    ] {
        out.font_data.insert(name.into(), Arc::new(FontData::from_static(bytes)));
    }
    out.families.entry(FontFamily::Proportional).or_default().insert(0, "B612".into());
    out.families.entry(FontFamily::Monospace).or_default().insert(0, "B612 Mono".into());
    let fallback: Vec<String> = out.families.get(&FontFamily::Proportional).cloned().unwrap_or_default();
    for weight in [Weight::Medium, Weight::SemiBold, Weight::Bold] {
        let face = if weight == Weight::Medium { "B612" } else { "B612 Bold" };
        let mut chain = vec![face.into()];
        chain.extend(fallback.iter().filter(|f| f.as_str() != face).cloned());
        out.families.insert(FontFamily::Name(weight.name().into()), chain);
    }
    out
}

pub fn install(ctx: &egui::Context, motion: bool) {
    ctx.set_fonts(fonts());
    ctx.set_theme(egui::Theme::Dark);
    let base = BaseColors {
        window: NIGHT,
        panel: PANEL,
        surface: RAISED,
        surface_hover: hex(0x262d3e),
        surface_active: hex(0x2e3649),
        outline: hex(0x353d51),
        text: TEXT,
        secondary: DIM,
        accent: ROUTE,
        accent_hover: hex(0xb4beff),
        on_accent: NIGHT,
        danger: RED,
        warning: AMBER,
        popover: hex(0x171c29),
        scrim: Color32::from_black_alpha(150),
    };
    let colors = Colors::from_base("sortie", true, &base);
    fastframe_ui::set_look(ctx, Look::fastframe().with_theme(Theme::new("sortie", colors.clone(), colors)).egui_visuals(true));
    let _ = motion;
    ctx.all_styles_mut(|style| {
        // Zero widget animation delay for immediate click-to-pixel response.
        style.animation_time = 0.0;
        style.interaction.selectable_labels = true;
    });
    ctx.tessellation_options_mut(|opt| {
        opt.feathering = false;
        opt.coarse_tessellation_culling = true;
    });
}

pub fn text(p: &Painter, at: Pos2, align: Align2, text: impl ToString, font: FontId, color: Color32) -> Rect {
    p.text(at, align, text, font, color)
}

/// One line of text cut with an ellipsis at `width`.
pub fn clipped(p: &Painter, at: Pos2, text: &str, font: FontId, color: Color32, width: f32) -> Rect {
    let mut job = egui::text::LayoutJob::simple_singleline(text.to_owned(), font, color);
    job.wrap = egui::text::TextWrapping::truncate_at_width(width.max(0.0));
    let galley = p.layout_job(job);
    let rect = Rect::from_min_size(pos2(at.x, at.y - galley.size().y / 2.0), galley.size());
    p.galley(rect.min, galley, color);
    rect
}

/// A state is a shape as well as a colour: a square for failed, a triangle for one that needs a
/// look, a disc for running, a ring for stopped.
pub fn beacon(p: &Painter, at: Pos2, of: Lamp) {
    let c = lamp(of);
    match of {
        Lamp::Failed => _ = p.rect_filled(Rect::from_center_size(at, vec2(8.0, 8.0)), 1.0, c),
        Lamp::Caution => _ = p.add(egui::Shape::convex_polygon(vec![at + vec2(0.0, -5.0), at + vec2(5.2, 4.2), at + vec2(-5.2, 4.2)], c, Stroke::NONE)),
        Lamp::Running => _ = p.circle_filled(at, 4.2, c),
        Lamp::Idle => _ = p.circle_stroke(at, 3.6, Stroke::new(1.6, c)),
    }
}

/// A square button that is only an icon, named by its tooltip.
pub fn icon_button(ui: &mut Ui, icon: Icon, name: &str, on: bool) -> Response {
    let (rect, response) = ui.allocate_exact_size(vec2(32.0, 32.0), Sense::click());
    response.widget_info(|| egui::WidgetInfo::selected(egui::Role::Button, ui.is_enabled(), on, name));
    let fill = if response.is_pointer_button_down_on() { SEAM } else if on { SELECT } else if response.hovered() { RAISED } else { Color32::TRANSPARENT };
    ui.painter().rect_filled(rect, 6.0, fill);
    focus_ring(ui, &response, rect);
    icon.paint(ui.painter(), Rect::from_center_size(rect.center(), vec2(17.0, 17.0)), if on || response.hovered() { TEXT } else { DIM });
    Tooltip::new(name).show(response)
}

/// A small text button for a row of choices.
pub fn choice(ui: &mut Ui, label: &str, on: bool, hint: &str) -> Response {
    let galley = ui.painter().layout_no_wrap(label.to_owned(), plain(BODY), if on { TEXT } else { DIM });
    let (rect, response) = ui.allocate_exact_size(vec2(galley.size().x + 22.0, 32.0), Sense::click());
    response.widget_info(|| egui::WidgetInfo::selected(egui::Role::Button, ui.is_enabled(), on, label));
    let fill = if on { SELECT } else if response.hovered() { RAISED } else { Color32::TRANSPARENT };
    ui.painter().rect_filled(rect, 6.0, fill);
    focus_ring(ui, &response, rect);
    ui.painter().galley(rect.center() - galley.size() / 2.0, galley, TEXT);
    if hint.is_empty() { response } else { Tooltip::new(hint).show(response) }
}

pub fn focus_ring(ui: &Ui, response: &Response, rect: Rect) {
    if response.has_focus() {
        ui.painter().rect_stroke(rect.shrink(1.0), 6.0, Stroke::new(2.0, ROUTE), egui::StrokeKind::Inside);
    }
}

pub fn dim(color: Color32, share: f32) -> Color32 {
    color.gamma_multiply(share)
}
