//! Colours, type and the few drawing helpers every panel shares. The colours are the tokens of
//! `web/style.css`; the type is B612, drawn for the displays of an aircraft cockpit.

use std::sync::Arc;

use egui::{Align2, Color32, FontData, FontDefinitions, FontFamily, FontId, Painter, Pos2, Rect, Response, RichText, Sense, Stroke, Ui, pos2, vec2};
use fastframe_ui::{BaseColors, Button, ButtonColors, Colors, Icon, Look, Picker, PickerConfiguration, PickerLayout, PickerStyle, Size, Theme, Tooltip, Weight};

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

/// The button to press. Its label has the weight of its neighbours: at 12 px the hinted bold capitals are a
/// pixel taller, and a label centred on them stands a pixel below the others.
pub fn primary(label: &str) -> Button<'static> {
    Button::primary(RichText::new(label).family(FontFamily::Proportional))
}

/// A small button in a colour of its own, framed like its neighbours or bare. A plain [`Button`] draws
/// every label in the theme's colour, whatever colour the text carries.
pub fn tinted(label: impl Into<egui::WidgetText>, color: Color32, framed: bool) -> Button<'static> {
    let (background, hover_background) = if framed { (RAISED, SEAM) } else { (Color32::TRANSPARENT, RAISED) };
    Button::new(label).size(Size::XSmall).colors(ButtonColors { background, foreground: color, hover_background, hover_foreground: color })
}

/// Adds a menu whose arrows work after a click, too: a [`Picker`] reads them only while its trigger has the
/// focus. Once something is chosen the focus is let go, so the deck's own keys work again.
pub fn pick<T: PartialEq + Clone>(ui: &mut Ui, picker: Picker<'_, T>) -> Response {
    let response = ui.add(picker);
    if response.changed() {
        response.surrender_focus();
    } else if response.clicked() {
        response.request_focus();
    }
    response
}

/// The trigger of a menu, with its words where a text field of the same size has them.
pub struct MenuField;

impl PickerStyle for MenuField {
    fn layout(&self, _horizontal: bool) -> PickerLayout {
        PickerLayout::Menu
    }

    fn paint(&self, ui: &Ui, menu: &PickerConfiguration<'_>) {
        let (inset, font, icon) = if menu.size == Size::XSmall { (8.0, SMALL, 14.0) } else { (10.0, 14.0, 16.0) };
        let p = ui.painter();
        let fill = if menu.open || menu.state.pressed { SEAM } else if menu.state.hovered { hex(0x262d3e) } else { RAISED };
        p.rect(menu.rect, 7.0, fill, Stroke::new(1.0, hex(0x353d51)), egui::StrokeKind::Inside);
        let cy = menu.rect.center().y;
        clipped(p, pos2(menu.rect.left() + inset, cy), menu.label.text(), plain(font), if menu.placeholder { DIM } else { TEXT }, menu.rect.width() - 2.0 * inset - icon - 4.0);
        Icon::ChevronDown.paint(p, Rect::from_center_size(pos2(menu.rect.right() - inset - icon / 2.0, cy), vec2(icon, icon)), DIM);
        menu.paint_focus_ring(ui, 7.0);
    }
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

pub fn section_heading(ui: &mut Ui, title: &str) {
    ui.label(RichText::new(title).font(bold(SMALL)).color(IDLE));
    ui.add_space(2.0);
}

pub fn kv_row(ui: &mut Ui, key: &str, value: &str) {
    let w = ui.available_width().max(80.0);
    let (rect, response) = ui.allocate_exact_size(vec2(w, 18.0), Sense::hover());
    response.widget_info(|| egui::WidgetInfo::labeled(egui::Role::Label, true, format!("{key}: {value}")));
    let p = ui.painter();
    let kg = p.layout_no_wrap(key.to_owned(), plain(SMALL), DIM);
    let val_max = (w - kg.size().x - 10.0).max(20.0);
    let mut vj = egui::text::LayoutJob::simple_singleline(value.to_owned(), plain(SMALL), TEXT);
    vj.wrap = egui::text::TextWrapping::truncate_at_width(val_max);
    let vg = p.layout_job(vj);
    let cy = rect.center().y;
    p.galley(pos2(rect.left(), cy - kg.size().y * 0.5), kg, DIM);
    p.galley(pos2(rect.right() - vg.size().x, cy - vg.size().y * 0.5), vg, TEXT);
}

/// The one large figure of a panel and its unit, on one baseline.
pub fn figure(ui: &mut Ui, value: &str, unit: &str) {
    let p = ui.painter();
    let big = p.layout_no_wrap(value.to_owned(), bold(FIGURE), CYAN);
    let small = p.layout_no_wrap(unit.to_owned(), plain(SMALL), DIM);
    let (rect, response) = ui.allocate_exact_size(vec2(big.size().x + 8.0 + small.size().x, big.size().y), Sense::hover());
    response.widget_info(|| egui::WidgetInfo::labeled(egui::Role::Label, true, format!("{value} {unit}")));
    let ascent = |g: &egui::Galley| g.rows.first().and_then(|r| r.glyphs.first()).map_or(g.size().y, |g| g.pos.y);
    let drop = ascent(&big) - ascent(&small);
    let at = pos2(rect.left() + big.size().x + 8.0, rect.top() + drop);
    ui.painter().galley(rect.min, big, CYAN);
    ui.painter().galley(at, small, DIM);
}

/// Puts the scroll bars of this [`Ui`] in the margin beside it, off its rows. `margin` is that wide.
pub fn scroll_in_margin(ui: &mut Ui, margin: f32) {
    let bar = &mut ui.spacing_mut().scroll;
    bar.bar_width = 6.0;
    bar.bar_outer_margin = -(margin / 2.0 + 3.0).round();
}
