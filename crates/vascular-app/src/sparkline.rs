use iced::mouse;
use iced::widget::canvas::{self, Canvas, Geometry, Path, Stroke};
use iced::{Element, Length, Point, Rectangle, Renderer, Theme};

use crate::models::QualityPoint;
use crate::theme::Palette;

/// Native GPU-accelerated Code Health sparkline drawn with `iced::widget::canvas`.
pub struct HealthSparkline {
    points: Vec<f32>,
    is_yellow: bool,
    palette: Palette,
}

impl HealthSparkline {
    pub fn new(points: &[QualityPoint], is_yellow: bool, palette: Palette) -> Self {
        let vals = points.iter().map(|p| p.p90_cognitive as f32).collect();
        Self {
            points: vals,
            is_yellow,
            palette,
        }
    }

    pub fn view<'a, Message: 'a>(self) -> Element<'a, Message> {
        Canvas::new(self)
            .width(Length::Fill)
            .height(Length::Fixed(92.0))
            .into()
    }
}

impl<Message> canvas::Program<Message> for HealthSparkline {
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

        let bg = Path::rectangle(Point::ORIGIN, bounds.size());
        frame.fill(&bg, self.palette.bg_deep);

        if self.points.len() >= 2 {
            let max_v = self.points.iter().copied().fold(1.0_f32, f32::max);
            let pad = 12.0_f32;
            let w = (bounds.width - pad * 2.0).max(1.0);
            let h = (bounds.height - pad * 2.0).max(1.0);
            let step = w / (self.points.len() - 1) as f32;

            let mut last_pt = Point::new(pad, pad + h);
            let line = Path::new(|b| {
                for (i, &v) in self.points.iter().enumerate() {
                    let x = pad + i as f32 * step;
                    let y = pad + h - (v / max_v) * h;
                    let pt = Point::new(x, y);
                    last_pt = pt;
                    if i == 0 {
                        b.move_to(pt);
                    } else {
                        b.line_to(pt);
                    }
                }
            });

            let stroke_color = if self.is_yellow {
                self.palette.warn
            } else {
                self.palette.accent_2
            };
            frame.stroke(
                &line,
                Stroke::default().with_color(stroke_color).with_width(2.2),
            );
            let dot = Path::circle(last_pt, 3.5);
            frame.fill(&dot, self.palette.accent);
        }

        vec![frame.into_geometry()]
    }
}
