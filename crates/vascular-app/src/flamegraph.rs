use iced::mouse;
use iced::widget::canvas::{self, Canvas, Geometry, Path, Stroke, Text};
use iced::{Color, Element, Length, Point, Rectangle, Renderer, Size, Theme};

use crate::models::TraceSpanRow;
use crate::theme::Palette;

/// Interactive horizontal Flame Graph / Waterfall drawn with `iced::widget::canvas`.
/// Visualizes nested spans (`start_offset_us`, `duration_us`, `depth`) color-coded by stage
/// so you immediately see whether latency went to Docker boot, TTFT, tools, or lymph verification.
pub struct FlameGraphCanvas<'a> {
    spans: &'a [TraceSpanRow],
    total_us: u64,
    selected_idx: Option<usize>,
    palette: Palette,
}

impl<'a> FlameGraphCanvas<'a> {
    pub fn new(
        spans: &'a [TraceSpanRow],
        total_us: u64,
        selected_idx: Option<usize>,
        palette: Palette,
    ) -> Self {
        Self {
            spans,
            total_us: total_us.max(1),
            selected_idx,
            palette,
        }
    }

    pub fn view<Message>(self, on_select: impl Fn(usize) -> Message + 'a) -> Element<'a, Message>
    where
        Message: Clone + 'a,
    {
        let rows = self.spans.len().clamp(4, 24);
        let height = 30.0 + (rows as f32) * 26.0 + 12.0;
        Canvas::new(FlameProgram {
            spans: self.spans,
            total_us: self.total_us,
            selected_idx: self.selected_idx,
            palette: self.palette,
            on_select: Box::new(on_select),
        })
        .width(Length::Fill)
        .height(Length::Fixed(height))
        .into()
    }
}

struct FlameProgram<'a, Message> {
    spans: &'a [TraceSpanRow],
    total_us: u64,
    selected_idx: Option<usize>,
    palette: Palette,
    on_select: Box<dyn Fn(usize) -> Message + 'a>,
}

impl<'a, Message: Clone> canvas::Program<Message> for FlameProgram<'a, Message> {
    type State = ();

    fn update(
        &self,
        _state: &mut Self::State,
        event: &canvas::Event,
        bounds: Rectangle,
        cursor: mouse::Cursor,
    ) -> Option<canvas::Action<Message>> {
        if let canvas::Event::Mouse(mouse::Event::ButtonPressed(mouse::Button::Left)) = event
            && let Some(pos) = cursor.position_in(bounds)
            && pos.y >= 26.0
        {
            let row_idx = ((pos.y - 26.0) / 26.0) as usize;
            if row_idx < self.spans.len() {
                return Some(canvas::Action::publish((self.on_select)(row_idx)));
            }
        }
        None
    }

    fn draw(
        &self,
        _state: &Self::State,
        renderer: &Renderer,
        _theme: &Theme,
        bounds: Rectangle,
        _cursor: mouse::Cursor,
    ) -> Vec<Geometry<Renderer>> {
        let mut frame = canvas::Frame::new(renderer, bounds.size());
        let p = self.palette;

        frame.fill_rectangle(Point::ORIGIN, bounds.size(), p.bg_deep);

        let pad_x = 12.0_f32;
        let usable_w = (bounds.width - pad_x * 2.0).max(80.0);

        // Top time ruler ticks (0%, 25%, 50%, 75%, 100%)
        for i in 0..=4 {
            let frac = i as f32 / 4.0;
            let x = pad_x + usable_w * frac;
            let tick_us = ((self.total_us as f64) * (frac as f64)).round() as u64;
            frame.stroke(
                &Path::line(Point::new(x, 18.0), Point::new(x, bounds.height - 6.0)),
                Stroke::default().with_color(p.border).with_width(1.0),
            );
            frame.fill_text(Text {
                content: format_us(tick_us),
                position: Point::new(
                    if i == 4 {
                        (x - 42.0).max(pad_x)
                    } else {
                        x + 2.0
                    },
                    3.0,
                ),
                color: p.text_dim,
                size: 11.0.into(),
                ..Text::default()
            });
        }

        // Draw each span as a rounded horizontal waterfall bar
        for (idx, span) in self.spans.iter().take(24).enumerate() {
            let y = 26.0 + (idx as f32) * 26.0;
            let start_frac =
                (span.start_offset_us as f64 / self.total_us as f64).clamp(0.0, 1.0) as f32;
            let dur_frac = (span.duration_us as f64 / self.total_us as f64).clamp(0.0, 1.0) as f32;
            let bar_x = pad_x + usable_w * start_frac;
            let bar_w = (usable_w * dur_frac).max(6.0).min(pad_x + usable_w - bar_x);

            let fill = category_color(&span.category, p);
            let rect = Path::rounded_rectangle(
                Point::new(bar_x, y + 2.0),
                Size::new(bar_w, 20.0),
                4.0.into(),
            );
            frame.fill(&rect, fill);

            if self.selected_idx == Some(idx) {
                frame.stroke(
                    &rect,
                    Stroke::default().with_color(p.text_strong).with_width(1.6),
                );
            }

            let indent = (span.depth.min(4) as f32) * 8.0;
            let label = format!("{} ({})", span.label, format_us(span.duration_us));
            let label_x = if bar_w > 110.0 {
                bar_x + 6.0
            } else if bar_x + bar_w + 150.0 < bounds.width {
                bar_x + bar_w + 6.0
            } else {
                pad_x + indent
            };
            frame.fill_text(Text {
                content: label,
                position: Point::new(label_x, y + 5.0),
                color: p.text_strong,
                size: 11.5.into(),
                ..Text::default()
            });
        }

        vec![frame.into_geometry()]
    }
}

fn category_color(category: &str, p: Palette) -> Color {
    match category {
        "sandbox" => p.warn,
        "queue" => p.rex,
        "memory" => p.accent_2,
        "model" => p.accent,
        "tool" => p.ok,
        "verify" => p.err,
        "land" => p.ok,
        _ => p.border_strong,
    }
}

pub fn format_us(us: u64) -> String {
    if us >= 1_000_000 {
        format!("{:.2}s", us as f64 / 1_000_000.0)
    } else if us >= 1_000 {
        format!("{:.1}ms", us as f64 / 1_000.0)
    } else {
        format!("{us}µs")
    }
}
