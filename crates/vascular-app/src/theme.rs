use chrono::Timelike;
use iced::mouse;
use iced::widget::canvas::{self, Canvas, Geometry, LineCap, Path, Stroke};
use iced::widget::{button, container, text_input};
use iced::{Background, Border, Color, Element, Length, Point, Rectangle, Renderer, Theme};

/// Active visual theme mode.
/// - `Day` (6:00 AM – 5:59 PM): **Midnight Velvet (Matte Dark)**
/// - `Night` (6:00 PM – 5:59 AM): **Modern Charcoal (Sleek Matte)**
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ThemeMode {
    Day,
    Night,
}

/// Automatic 6:00 AM / 6:00 PM Day/Night scheduler with manual toggle override.
/// Any manual override automatically resumes the schedule at the next 6am/6pm boundary.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ThemeSchedule {
    manual_override: Option<ThemeMode>,
    last_slot: ThemeMode,
}

impl ThemeSchedule {
    pub fn from_local_clock() -> Self {
        Self::for_hour(current_local_hour())
    }

    pub fn for_hour(hour: u32) -> Self {
        Self {
            manual_override: None,
            last_slot: scheduled_mode_for_hour(hour),
        }
    }

    pub fn sync_local_clock(&mut self) {
        self.sync_hour(current_local_hour());
    }

    pub fn sync_hour(&mut self, hour: u32) {
        let slot = scheduled_mode_for_hour(hour);
        if slot != self.last_slot {
            // Crossed 6:00 AM or 6:00 PM — resume automatic schedule.
            self.manual_override = None;
            self.last_slot = slot;
        }
    }

    pub fn toggle_local(&mut self) {
        self.toggle_at_hour(current_local_hour());
    }

    pub fn toggle_at_hour(&mut self, hour: u32) {
        let slot = scheduled_mode_for_hour(hour);
        self.last_slot = slot;
        let next = match self.active_mode() {
            ThemeMode::Day => ThemeMode::Night,
            ThemeMode::Night => ThemeMode::Day,
        };
        self.manual_override = if next == slot { None } else { Some(next) };
    }

    pub fn active_mode(&self) -> ThemeMode {
        self.manual_override.unwrap_or(self.last_slot)
    }

    pub fn is_manual(&self) -> bool {
        self.manual_override.is_some()
    }

    pub fn tooltip_label(&self) -> &'static str {
        match (self.active_mode(), self.is_manual()) {
            (ThemeMode::Day, false) => "Day mode (auto 6am–6pm) · Click for Night",
            (ThemeMode::Day, true) => "Day mode (manual) · Click for Night",
            (ThemeMode::Night, false) => "Night mode (auto 6pm–6am) · Click for Day",
            (ThemeMode::Night, true) => "Night mode (manual) · Click for Day",
        }
    }
}

/// Crisp vector Sun / Crescent Moon icon drawn with `iced::widget::canvas`
/// (zero font dependency, transparent cutout, matte contrast).
pub struct ThemeIcon {
    mode: ThemeMode,
    color: Color,
}

impl ThemeIcon {
    pub fn new(mode: ThemeMode, color: Color) -> Self {
        Self { mode, color }
    }

    pub fn view<'a, Message: 'a>(self) -> Element<'a, Message> {
        Canvas::new(self)
            .width(Length::Fixed(16.0))
            .height(Length::Fixed(16.0))
            .into()
    }
}

impl<Message> canvas::Program<Message> for ThemeIcon {
    type State = ();

    fn draw(
        &self,
        _state: &Self::State,
        renderer: &Renderer,
        _theme: &Theme,
        bounds: Rectangle,
        _cursor: mouse::Cursor,
    ) -> Vec<Geometry<Renderer>> {
        let mut frame = canvas::Frame::new(renderer, bounds.size());
        let cx = bounds.width * 0.5;
        let cy = bounds.height * 0.5;

        match self.mode {
            ThemeMode::Day => {
                let core = Path::circle(Point::new(cx, cy), 3.3);
                frame.fill(&core, self.color);
                let stroke = Stroke::default()
                    .with_color(self.color)
                    .with_width(1.4)
                    .with_line_cap(LineCap::Round);
                for i in 0..8 {
                    let angle = (i as f32) * std::f32::consts::FRAC_PI_4;
                    let (sin, cos) = angle.sin_cos();
                    let ray = Path::line(
                        Point::new(cx + cos * 5.2, cy + sin * 5.2),
                        Point::new(cx + cos * 7.1, cy + sin * 7.1),
                    );
                    frame.stroke(&ray, stroke);
                }
            }
            ThemeMode::Night => {
                // True transparent crescent from exact circle-circle intersection.
                let r1 = 6.2_f32;
                let cx2 = cx + 2.6;
                let cy2 = cy - 2.3;
                let r2 = 5.1_f32;
                let dx = cx2 - cx;
                let dy = cy2 - cy;
                let d = dx.hypot(dy);
                let a = (r1 * r1 - r2 * r2 + d * d) / (2.0 * d);
                let h = (r1 * r1 - a * a).max(0.0).sqrt();
                let xm = cx + a * dx / d;
                let ym = cy + a * dy / d;
                let p1 = Point::new(xm + h * dy / d, ym - h * dx / d);
                let p2 = Point::new(xm - h * dy / d, ym + h * dx / d);

                let a1_start = (p1.y - cy).atan2(p1.x - cx);
                let mut a1_end = (p2.y - cy).atan2(p2.x - cx);
                while a1_end >= a1_start {
                    a1_end -= std::f32::consts::TAU;
                }

                let a2_start = (p2.y - cy2).atan2(p2.x - cx2);
                let mut a2_end = (p1.y - cy2).atan2(p1.x - cx2);
                while a2_end <= a2_start {
                    a2_end += std::f32::consts::TAU;
                }

                let crescent = Path::new(|b| {
                    let steps = 20;
                    for i in 0..=steps {
                        let t = i as f32 / steps as f32;
                        let ang = a1_start + (a1_end - a1_start) * t;
                        let pt = Point::new(cx + r1 * ang.cos(), cy + r1 * ang.sin());
                        if i == 0 {
                            b.move_to(pt);
                        } else {
                            b.line_to(pt);
                        }
                    }
                    for i in 1..=steps {
                        let t = i as f32 / steps as f32;
                        let ang = a2_start + (a2_end - a2_start) * t;
                        b.line_to(Point::new(cx2 + r2 * ang.cos(), cy2 + r2 * ang.sin()));
                    }
                    b.close();
                });
                frame.fill(&crescent, self.color);
            }
        }

        vec![frame.into_geometry()]
    }
}

pub fn scheduled_mode_for_hour(hour: u32) -> ThemeMode {
    if (6..18).contains(&hour) {
        ThemeMode::Day
    } else {
        ThemeMode::Night
    }
}

pub fn current_local_hour() -> u32 {
    chrono::Local::now().hour()
}

/// Crisp vector navigation icons drawn with `iced::widget::canvas`
/// (Head/Chief, Dashboard/Ops, Flask/Lab, Sidebar, Swap).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum NavGlyph {
    Head,
    Dashboard,
    Flask,
    Sidebar,
    Swap,
}

pub struct NavIcon {
    glyph: NavGlyph,
    color: Color,
}

impl NavIcon {
    pub fn new(glyph: NavGlyph, color: Color) -> Self {
        Self { glyph, color }
    }

    pub fn view<'a, Message: 'a>(self) -> Element<'a, Message> {
        Canvas::new(self)
            .width(Length::Fixed(16.0))
            .height(Length::Fixed(16.0))
            .into()
    }
}

impl<Message> canvas::Program<Message> for NavIcon {
    type State = ();

    fn draw(
        &self,
        _state: &Self::State,
        renderer: &Renderer,
        _theme: &Theme,
        bounds: Rectangle,
        _cursor: mouse::Cursor,
    ) -> Vec<Geometry<Renderer>> {
        let mut frame = canvas::Frame::new(renderer, bounds.size());
        let stroke = Stroke::default()
            .with_color(self.color)
            .with_width(1.5)
            .with_line_cap(LineCap::Round);

        match self.glyph {
            NavGlyph::Head => {
                frame.stroke(&Path::circle(Point::new(8.0, 5.5), 2.8), stroke);
                let shoulders = Path::new(|b| {
                    b.move_to(Point::new(3.0, 14.0));
                    b.quadratic_curve_to(Point::new(8.0, 9.2), Point::new(13.0, 14.0));
                });
                frame.stroke(&shoulders, stroke);
            }
            NavGlyph::Dashboard => {
                let outer = Path::rounded_rectangle(
                    Point::new(2.0, 2.5),
                    iced::Size::new(12.0, 11.0),
                    2.0.into(),
                );
                frame.stroke(&outer, stroke);
                frame.stroke(
                    &Path::line(Point::new(2.0, 6.2), Point::new(14.0, 6.2)),
                    stroke,
                );
                frame.stroke(
                    &Path::line(Point::new(6.8, 6.2), Point::new(6.8, 13.5)),
                    stroke,
                );
                frame.stroke(
                    &Path::line(Point::new(9.5, 11.4), Point::new(9.5, 9.6)),
                    stroke,
                );
                frame.stroke(
                    &Path::line(Point::new(11.8, 11.4), Point::new(11.8, 8.2)),
                    stroke,
                );
            }
            NavGlyph::Flask => {
                frame.stroke(
                    &Path::line(Point::new(5.8, 2.2), Point::new(10.2, 2.2)),
                    stroke,
                );
                let body = Path::new(|b| {
                    b.move_to(Point::new(6.6, 2.2));
                    b.line_to(Point::new(6.6, 6.4));
                    b.line_to(Point::new(3.0, 13.4));
                    b.line_to(Point::new(13.0, 13.4));
                    b.line_to(Point::new(9.4, 6.4));
                    b.line_to(Point::new(9.4, 2.2));
                });
                frame.stroke(&body, stroke);
                frame.stroke(
                    &Path::line(Point::new(4.8, 10.4), Point::new(11.2, 10.4)),
                    stroke,
                );
            }
            NavGlyph::Sidebar => {
                let outer = Path::rounded_rectangle(
                    Point::new(2.0, 2.5),
                    iced::Size::new(12.0, 11.0),
                    2.0.into(),
                );
                frame.stroke(&outer, stroke);
                frame.stroke(
                    &Path::line(Point::new(6.0, 2.5), Point::new(6.0, 13.5)),
                    stroke,
                );
            }
            NavGlyph::Swap => {
                frame.stroke(
                    &Path::line(Point::new(2.5, 8.0), Point::new(13.5, 8.0)),
                    stroke,
                );
                let left = Path::new(|b| {
                    b.move_to(Point::new(5.2, 5.2));
                    b.line_to(Point::new(2.4, 8.0));
                    b.line_to(Point::new(5.2, 10.8));
                });
                let right = Path::new(|b| {
                    b.move_to(Point::new(10.8, 5.2));
                    b.line_to(Point::new(13.6, 8.0));
                    b.line_to(Point::new(10.8, 10.8));
                });
                frame.stroke(&left, stroke);
                frame.stroke(&right, stroke);
            }
        }
        vec![frame.into_geometry()]
    }
}

/// Glare-free matte color tokens for both Day (Midnight Velvet) and Night (Modern Charcoal).
#[derive(Clone, Copy, Debug)]
pub struct Palette {
    pub bg_deep: Color,
    pub bg: Color,
    pub bg_rail: Color,
    pub bg_elev: Color,
    pub bg_card: Color,
    pub bg_hover: Color,
    pub border: Color,
    pub border_strong: Color,
    pub text: Color,
    pub text_strong: Color,
    pub text_muted: Color,
    pub text_dim: Color,
    pub accent: Color,
    pub accent_2: Color,
    pub accent_soft: Color,
    pub accent_border: Color,
    pub accent_2_soft: Color,
    pub accent_2_border: Color,
    pub primary_bg: Color,
    pub primary_fg: Color,
    pub primary_border: Color,
    pub ok: Color,
    pub ok_soft: Color,
    pub ok_border: Color,
    pub warn: Color,
    pub warn_soft: Color,
    pub warn_border: Color,
    pub err: Color,
    pub err_soft: Color,
    pub rex: Color,
    pub rex_soft: Color,
    pub rex_border: Color,
}

const fn rgb(r: u8, g: u8, b: u8) -> Color {
    Color::from_rgb(r as f32 / 255.0, g as f32 / 255.0, b as f32 / 255.0)
}

const fn rgba(r: u8, g: u8, b: u8, a: f32) -> Color {
    Color::from_rgba(r as f32 / 255.0, g as f32 / 255.0, b as f32 / 255.0, a)
}

/// Day Mode (6am–6pm): Midnight Velvet (Matte Dark) — calm twilight indigo, zero glare.
pub const DAY_MIDNIGHT_VELVET: Palette = Palette {
    bg_deep: rgb(0x13, 0x16, 0x20),
    bg: rgb(0x17, 0x1a, 0x24),
    bg_rail: rgb(0x1b, 0x1f, 0x2b),
    bg_elev: rgb(0x1f, 0x23, 0x30),
    bg_card: rgb(0x25, 0x2a, 0x38),
    bg_hover: rgb(0x2d, 0x33, 0x45),
    border: rgba(178, 190, 218, 0.09),
    border_strong: rgba(178, 190, 218, 0.16),
    text: rgb(0xc2, 0xc9, 0xd8),
    text_strong: rgb(0xd5, 0xdc, 0xe9),
    text_muted: rgb(0x8a, 0x94, 0xac),
    text_dim: rgb(0x66, 0x70, 0x88),
    accent: rgb(0x82, 0x92, 0xc9),
    accent_2: rgb(0x6f, 0xa7, 0xa3),
    accent_soft: rgba(130, 146, 201, 0.12),
    accent_border: rgba(130, 146, 201, 0.28),
    accent_2_soft: rgba(111, 167, 163, 0.11),
    accent_2_border: rgba(111, 167, 163, 0.28),
    primary_bg: rgba(130, 146, 201, 0.22),
    primary_fg: rgb(0xdc, 0xe3, 0xf2),
    primary_border: rgba(130, 146, 201, 0.38),
    ok: rgb(0x72, 0xb0, 0x93),
    ok_soft: rgba(114, 176, 147, 0.11),
    ok_border: rgba(114, 176, 147, 0.26),
    warn: rgb(0xc7, 0x9a, 0x5e),
    warn_soft: rgba(199, 154, 94, 0.11),
    warn_border: rgba(199, 154, 94, 0.28),
    err: rgb(0xc2, 0x78, 0x86),
    err_soft: rgba(194, 120, 134, 0.11),
    rex: rgb(0x9f, 0x92, 0xc7),
    rex_soft: rgba(159, 146, 199, 0.12),
    rex_border: rgba(159, 146, 199, 0.28),
};

/// Night Mode (6pm–6am): Modern Charcoal — sleek obsidian, zero blue cast, zero glare.
pub const NIGHT_MODERN_CHARCOAL: Palette = Palette {
    bg_deep: rgb(0x15, 0x15, 0x14),
    bg: rgb(0x1b, 0x1b, 0x1a),
    bg_rail: rgb(0x1f, 0x1f, 0x1e),
    bg_elev: rgb(0x23, 0x22, 0x21),
    bg_card: rgb(0x29, 0x28, 0x26),
    bg_hover: rgb(0x32, 0x31, 0x2e),
    border: rgba(235, 232, 226, 0.08),
    border_strong: rgba(235, 232, 226, 0.14),
    text: rgb(0xcb, 0xc8, 0xc2),
    text_strong: rgb(0xde, 0xdb, 0xd5),
    text_muted: rgb(0x92, 0x8f, 0x89),
    text_dim: rgb(0x6e, 0x6c, 0x67),
    accent: rgb(0xc8, 0x7e, 0x62),
    accent_2: rgb(0x8f, 0xa6, 0x87),
    accent_soft: rgba(200, 126, 98, 0.12),
    accent_border: rgba(200, 126, 98, 0.28),
    accent_2_soft: rgba(143, 166, 135, 0.11),
    accent_2_border: rgba(143, 166, 135, 0.26),
    primary_bg: rgba(200, 126, 98, 0.22),
    primary_fg: rgb(0xe6, 0xdf, 0xd9),
    primary_border: rgba(200, 126, 98, 0.40),
    ok: rgb(0x8f, 0xa6, 0x87),
    ok_soft: rgba(143, 166, 135, 0.11),
    ok_border: rgba(143, 166, 135, 0.26),
    warn: rgb(0xc4, 0x9a, 0x62),
    warn_soft: rgba(196, 154, 98, 0.11),
    warn_border: rgba(196, 154, 98, 0.28),
    err: rgb(0xc2, 0x78, 0x74),
    err_soft: rgba(194, 120, 116, 0.11),
    rex: rgb(0xb3, 0x8e, 0xa0),
    rex_soft: rgba(179, 142, 160, 0.11),
    rex_border: rgba(179, 142, 160, 0.26),
};

pub fn palette(mode: ThemeMode) -> Palette {
    match mode {
        ThemeMode::Day => DAY_MIDNIGHT_VELVET,
        ThemeMode::Night => NIGHT_MODERN_CHARCOAL,
    }
}

pub fn iced_theme(mode: ThemeMode) -> Theme {
    let p = palette(mode);
    let name = match mode {
        ThemeMode::Day => "Vascular Midnight Velvet (Day)",
        ThemeMode::Night => "Vascular Modern Charcoal (Night)",
    };
    Theme::custom(
        name.to_owned(),
        iced::theme::Palette {
            background: p.bg,
            text: p.text,
            primary: p.accent,
            success: p.ok,
            warning: p.warn,
            danger: p.err,
        },
    )
}

// ===== Container styles (Balanced density, subtle matte layering) =====

pub fn canvas_style(p: Palette) -> impl Fn(&Theme) -> container::Style {
    move |_| container::Style {
        background: Some(Background::Color(p.bg)),
        text_color: Some(p.text),
        ..Default::default()
    }
}

pub fn rail_style(p: Palette) -> impl Fn(&Theme) -> container::Style {
    move |_| container::Style {
        background: Some(Background::Color(p.bg_rail)),
        text_color: Some(p.text),
        border: Border {
            color: p.border,
            width: 1.0,
            radius: 0.0.into(),
        },
        ..Default::default()
    }
}

pub fn topbar_style(p: Palette) -> impl Fn(&Theme) -> container::Style {
    move |_| container::Style {
        background: Some(Background::Color(p.bg)),
        text_color: Some(p.text),
        border: Border {
            color: p.border,
            width: 1.0,
            radius: 0.0.into(),
        },
        ..Default::default()
    }
}

pub fn drawer_style(p: Palette) -> impl Fn(&Theme) -> container::Style {
    move |_| container::Style {
        background: Some(Background::Color(p.bg_elev)),
        text_color: Some(p.text),
        border: Border {
            color: p.border,
            width: 1.0,
            radius: 0.0.into(),
        },
        ..Default::default()
    }
}

pub fn card_style(p: Palette) -> impl Fn(&Theme) -> container::Style {
    move |_| container::Style {
        background: Some(Background::Color(p.bg_card)),
        text_color: Some(p.text),
        border: Border {
            color: p.border,
            width: 1.0,
            radius: 11.0.into(),
        },
        ..Default::default()
    }
}

pub fn elev_card_style(p: Palette) -> impl Fn(&Theme) -> container::Style {
    move |_| container::Style {
        background: Some(Background::Color(p.bg_elev)),
        text_color: Some(p.text),
        border: Border {
            color: p.border,
            width: 1.0,
            radius: 10.0.into(),
        },
        ..Default::default()
    }
}

pub fn deep_code_style(p: Palette) -> impl Fn(&Theme) -> container::Style {
    move |_| container::Style {
        background: Some(Background::Color(p.bg_deep)),
        text_color: Some(p.text),
        border: Border {
            color: p.border,
            width: 1.0,
            radius: 8.0.into(),
        },
        ..Default::default()
    }
}

pub fn plan_card_style(p: Palette) -> impl Fn(&Theme) -> container::Style {
    move |_| container::Style {
        background: Some(Background::Color(p.bg_elev)),
        text_color: Some(p.text),
        border: Border {
            color: p.accent_border,
            width: 1.0,
            radius: 12.0.into(),
        },
        ..Default::default()
    }
}

pub fn user_bubble_style(p: Palette) -> impl Fn(&Theme) -> container::Style {
    move |_| container::Style {
        background: Some(Background::Color(p.accent_soft)),
        text_color: Some(p.text_strong),
        border: Border {
            color: p.accent_border,
            width: 1.0,
            radius: 12.0.into(),
        },
        ..Default::default()
    }
}

pub fn warn_banner_style(p: Palette) -> impl Fn(&Theme) -> container::Style {
    move |_| container::Style {
        background: Some(Background::Color(p.warn_soft)),
        text_color: Some(p.warn),
        border: Border {
            color: p.warn_border,
            width: 1.0,
            radius: 9.0.into(),
        },
        ..Default::default()
    }
}

pub fn err_banner_style(p: Palette) -> impl Fn(&Theme) -> container::Style {
    move |_| container::Style {
        background: Some(Background::Color(p.err_soft)),
        text_color: Some(p.err),
        border: Border {
            color: p.err,
            width: 1.0,
            radius: 9.0.into(),
        },
        ..Default::default()
    }
}

pub fn composer_shell_style(p: Palette) -> impl Fn(&Theme) -> container::Style {
    move |_| container::Style {
        background: Some(Background::Color(p.bg_card)),
        text_color: Some(p.text),
        border: Border {
            color: p.border_strong,
            width: 1.0,
            radius: 13.0.into(),
        },
        ..Default::default()
    }
}

pub fn pill_style(bg: Color, fg: Color, border: Color) -> impl Fn(&Theme) -> container::Style {
    move |_| container::Style {
        background: Some(Background::Color(bg)),
        text_color: Some(fg),
        border: Border {
            color: border,
            width: 1.0,
            radius: 999.0.into(),
        },
        ..Default::default()
    }
}

pub fn soft_pill_style(bg: Color, border: Color) -> impl Fn(&Theme) -> container::Style {
    move |_| container::Style {
        background: Some(Background::Color(bg)),
        border: Border {
            color: border,
            width: 1.0,
            radius: 10.0.into(),
        },
        ..Default::default()
    }
}

pub fn divider_style(p: Palette) -> impl Fn(&Theme) -> container::Style {
    move |_| container::Style {
        background: Some(Background::Color(p.border)),
        ..Default::default()
    }
}

// ===== Button styles (Matte, zero glare, zero font-weight shift) =====

pub fn matte_btn(p: Palette) -> impl Fn(&Theme, button::Status) -> button::Style {
    move |_, status| {
        let (bg, border) = match status {
            button::Status::Hovered | button::Status::Pressed => (p.bg_hover, p.accent_border),
            _ => (p.bg_card, p.border_strong),
        };
        button::Style {
            background: Some(Background::Color(bg)),
            text_color: p.text_strong,
            border: Border {
                color: border,
                width: 1.0,
                radius: 8.0.into(),
            },
            ..Default::default()
        }
    }
}

pub fn primary_btn(p: Palette) -> impl Fn(&Theme, button::Status) -> button::Style {
    move |_, status| {
        let bg = match status {
            button::Status::Hovered | button::Status::Pressed => p.accent_border,
            _ => p.primary_bg,
        };
        button::Style {
            background: Some(Background::Color(bg)),
            text_color: p.primary_fg,
            border: Border {
                color: p.primary_border,
                width: 1.0,
                radius: 8.0.into(),
            },
            ..Default::default()
        }
    }
}

pub fn rex_btn(p: Palette) -> impl Fn(&Theme, button::Status) -> button::Style {
    move |_, status| {
        let bg = match status {
            button::Status::Hovered | button::Status::Pressed => p.rex_border,
            _ => p.rex_soft,
        };
        button::Style {
            background: Some(Background::Color(bg)),
            text_color: p.rex,
            border: Border {
                color: p.rex_border,
                width: 1.0,
                radius: 8.0.into(),
            },
            ..Default::default()
        }
    }
}

pub fn chip_btn(p: Palette) -> impl Fn(&Theme, button::Status) -> button::Style {
    move |_, status| {
        let (bg, fg) = match status {
            button::Status::Hovered | button::Status::Pressed => (p.bg_hover, p.text_strong),
            _ => (p.bg_elev, p.text_muted),
        };
        button::Style {
            background: Some(Background::Color(bg)),
            text_color: fg,
            border: Border {
                color: p.border,
                width: 1.0,
                radius: 999.0.into(),
            },
            ..Default::default()
        }
    }
}

pub fn chief_home_btn(
    p: Palette,
    selected: bool,
) -> impl Fn(&Theme, button::Status) -> button::Style {
    move |_, status| {
        let bg = match status {
            button::Status::Hovered | button::Status::Pressed => p.bg_hover,
            _ if selected => p.accent_soft,
            _ => p.bg_elev,
        };
        button::Style {
            background: Some(Background::Color(bg)),
            text_color: p.text_strong,
            border: Border {
                color: if selected { p.accent_border } else { p.border },
                width: 1.0,
                radius: 10.0.into(),
            },
            ..Default::default()
        }
    }
}

pub fn rail_row_btn(p: Palette, active: bool) -> impl Fn(&Theme, button::Status) -> button::Style {
    move |_, status| {
        let (bg, border) = if active {
            (p.bg_hover, p.accent_border)
        } else {
            match status {
                button::Status::Hovered | button::Status::Pressed => (p.bg_card, p.border),
                _ => (Color::TRANSPARENT, Color::TRANSPARENT),
            }
        };
        button::Style {
            background: Some(Background::Color(bg)),
            text_color: p.text,
            border: Border {
                color: border,
                width: 1.0,
                radius: 8.0.into(),
            },
            ..Default::default()
        }
    }
}

pub fn tab_btn(p: Palette, active: bool) -> impl Fn(&Theme, button::Status) -> button::Style {
    move |_, status| {
        let (bg, fg, border) = if active {
            (p.accent_soft, p.text_strong, p.accent_border)
        } else {
            match status {
                button::Status::Hovered | button::Status::Pressed => {
                    (p.bg_hover, p.text_strong, p.border)
                }
                _ => (Color::TRANSPARENT, p.text_muted, Color::TRANSPARENT),
            }
        };
        button::Style {
            background: Some(Background::Color(bg)),
            text_color: fg,
            border: Border {
                color: border,
                width: 1.0,
                radius: 7.0.into(),
            },
            ..Default::default()
        }
    }
}

pub fn composer_input_style(
    p: Palette,
) -> impl Fn(&Theme, text_input::Status) -> text_input::Style {
    move |_, status| {
        let border = match status {
            text_input::Status::Focused { .. } => p.accent_border,
            _ => Color::TRANSPARENT,
        };
        text_input::Style {
            background: Background::Color(p.bg_card),
            border: Border {
                color: border,
                width: 1.0,
                radius: 8.0.into(),
            },
            icon: p.text_muted,
            placeholder: p.text_dim,
            value: p.text_strong,
            selection: p.accent_soft,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn day_night_schedule_switches_at_6am_and_6pm() {
        assert_eq!(scheduled_mode_for_hour(0), ThemeMode::Night);
        assert_eq!(scheduled_mode_for_hour(5), ThemeMode::Night);
        assert_eq!(scheduled_mode_for_hour(6), ThemeMode::Day);
        assert_eq!(scheduled_mode_for_hour(12), ThemeMode::Day);
        assert_eq!(scheduled_mode_for_hour(17), ThemeMode::Day);
        assert_eq!(scheduled_mode_for_hour(18), ThemeMode::Night);
        assert_eq!(scheduled_mode_for_hour(23), ThemeMode::Night);
    }

    #[test]
    fn manual_toggle_overrides_until_next_6am_or_6pm_boundary() {
        let mut sched = ThemeSchedule::for_hour(21);
        assert_eq!(sched.active_mode(), ThemeMode::Night);
        assert!(!sched.is_manual());

        // User manually toggles to Day at 9 PM.
        sched.toggle_at_hour(21);
        assert_eq!(sched.active_mode(), ThemeMode::Day);
        assert!(sched.is_manual());

        // Still before 6 AM -> manual override stays active.
        sched.sync_hour(23);
        assert_eq!(sched.active_mode(), ThemeMode::Day);
        assert!(sched.is_manual());

        // Cross 6:00 AM -> schedule resumes automatically (Auto Day).
        sched.sync_hour(6);
        assert_eq!(sched.active_mode(), ThemeMode::Day);
        assert!(!sched.is_manual());

        // Cross 6:00 PM -> automatically switches to Night!
        sched.sync_hour(18);
        assert_eq!(sched.active_mode(), ThemeMode::Night);
        assert!(!sched.is_manual());

        // Toggling back to scheduled mode clears manual flag immediately.
        sched.toggle_at_hour(18);
        assert!(sched.is_manual());
        sched.toggle_at_hour(18);
        assert!(!sched.is_manual());
        assert_eq!(sched.active_mode(), ThemeMode::Night);
    }
}
