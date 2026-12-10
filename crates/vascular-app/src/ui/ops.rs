use iced::alignment::Horizontal;
use iced::widget::{Column, Space, button, column, container, row, scrollable, text};
use iced::{Alignment, Element, Length};

use crate::state::DashboardState;
use crate::theme::{self, Palette};
use crate::ui::Message;

pub fn view_ops(state: &DashboardState, p: Palette) -> Element<'_, Message> {
    let m = &state.snapshot.metrics;
    let total_tok_m = m.total_tokens / 1_000_000.0;
    let cloud_in_m = m.cloud_input_tokens / 1_000_000.0;
    let cloud_cached_m = m.cloud_cached_tokens / 1_000_000.0;
    let cloud_out_m = m.cloud_output_tokens / 1_000_000.0;
    let local_m = m.local_free_tokens / 1_000_000.0;

    let kpi_cost = view_kpi_card(
        "Token-Equivalent Cost",
        format!("${:.2}", m.token_equivalent_cost_usd),
        format!("${:.2} real API spend", m.real_api_spend_usd),
        p.accent,
        state.kpi_cost_expanded,
        Message::ToggleKpiCost,
        vec![
            format!(
                "Subscription seats value: ${:.2}",
                m.token_equivalent_cost_usd
            ),
            format!("Metered API spend: ${:.2}", m.real_api_spend_usd),
        ],
        p,
    );

    let kpi_tokens = view_kpi_card(
        "Pure Tokens Used",
        format!("{total_tok_m:.2}M"),
        format!("{}% local free", m.local_free_share_pct),
        p.text_strong,
        state.kpi_tokens_expanded,
        Message::ToggleKpiTokens,
        vec![
            format!("Cloud input / cached: {cloud_in_m:.2}M / {cloud_cached_m:.2}M"),
            format!("Cloud output: {cloud_out_m:.2}M"),
            format!("Local GPUs (free): {local_m:.2}M"),
        ],
        p,
    );

    let kpi_success = view_kpi_card(
        "Run Success Rate",
        format!("{}%", m.run_success_rate_pct),
        format!("{:.1}% tokens wasted", m.wasted_token_pct),
        p.ok,
        state.kpi_success_expanded,
        Message::ToggleKpiSuccess,
        vec![
            format!("Completed: {} / {}", m.completed_runs, m.total_runs),
            format!("Failed / discarded: {} / {}", m.failed_runs, m.total_runs),
        ],
        p,
    );

    let kpi_row = row![kpi_cost, kpi_tokens, kpi_success]
        .spacing(14)
        .width(Length::Fill);

    // Properly aligned Model Cost & Token-Equivalent Breakdown (Cloud models only!)
    let cost_panel = view_model_cost_panel(state, p);

    // Code Quality Summary (Qualitative headline + expandable color-coded table)
    let quality_panel = view_quality_panel(state, p);

    let body = column![kpi_row, cost_panel, quality_panel]
        .spacing(18)
        .max_width(1180)
        .width(Length::Fill);

    scrollable(
        container(body)
            .width(Length::Fill)
            .center_x(Length::Fill)
            .padding([24, 28]),
    )
    .height(Length::Fill)
    .into()
}

#[allow(clippy::too_many_arguments)]
fn view_kpi_card<'a>(
    label: &'a str,
    value: String,
    sub: String,
    val_color: iced::Color,
    expanded: bool,
    on_toggle: Message,
    details: Vec<String>,
    p: Palette,
) -> Element<'a, Message> {
    let mut card = Column::new().spacing(6);
    card = card.push(
        row![
            column![
                text(label).size(13).color(p.text_muted),
                text(value).size(30).color(val_color),
                text(sub).size(13).color(p.text_muted),
            ]
            .spacing(4),
            Space::new().width(Length::Fill),
            button(
                text(if expanded { "▴" } else { "▾" })
                    .size(14)
                    .color(p.text_muted)
            )
            .on_press(on_toggle)
            .padding([4, 9])
            .style(theme::matte_btn(p)),
        ]
        .align_y(Alignment::Start),
    );

    if expanded {
        let mut det = Column::new().spacing(4);
        for line in details {
            det = det.push(text(line).size(13).color(p.text_muted));
        }
        card = card.push(
            container(det)
                .padding([10, 0])
                .width(Length::Fill)
                .style(theme::topbar_style(p)),
        );
    }

    container(card)
        .padding([18, 20])
        .width(Length::FillPortion(1))
        .style(theme::card_style(p))
        .into()
}

fn view_model_cost_panel(state: &DashboardState, p: Palette) -> Element<'_, Message> {
    let m = &state.snapshot.metrics;
    let show_real = m.has_real_api_spend;

    let mut header = row![
        text("Model / Seat")
            .size(13)
            .color(p.text_dim)
            .width(Length::FillPortion(3)),
        text("Input / Output")
            .size(13)
            .color(p.text_dim)
            .align_x(Horizontal::Right)
            .width(Length::FillPortion(2)),
        text("API Rate ($/1M)")
            .size(13)
            .color(p.text_dim)
            .align_x(Horizontal::Right)
            .width(Length::FillPortion(2)),
        text("Token-Eq")
            .size(13)
            .color(p.text_dim)
            .align_x(Horizontal::Right)
            .width(Length::FillPortion(2)),
    ]
    .spacing(10)
    .padding([6, 4]);
    if show_real {
        header = header.push(
            text("Real API $")
                .size(13)
                .color(p.text_dim)
                .align_x(Horizontal::Right)
                .width(Length::FillPortion(2)),
        );
    }
    header = header.push(
        text("Total")
            .size(13)
            .color(p.text_dim)
            .align_x(Horizontal::Right)
            .width(Length::FillPortion(2)),
    );

    let mut table = Column::new().spacing(8).push(header);

    if m.model_breakdown.is_empty() {
        table = table.push(
            text("No cloud seat token usage recorded yet for this project — metrics update live via SSE as runs execute.")
                .size(14)
                .color(p.text_muted),
        );
    } else {
        for r in &m.model_breakdown {
            let in_m = (r.in_tokens + r.cached_tokens) / 1_000_000.0;
            let out_m = r.out_tokens / 1_000_000.0;
            let mut line = row![
                column![
                    text(&r.model).size(14.5).color(p.text_strong),
                    text(&r.seat).size(12).color(p.text_muted),
                ]
                .width(Length::FillPortion(3)),
                text(format!("{in_m:.2}M / {out_m:.2}M"))
                    .size(14)
                    .color(p.text)
                    .align_x(Horizontal::Right)
                    .width(Length::FillPortion(2)),
                text(format!(
                    "${:.2} / ${:.2}",
                    r.in_rate_per_m, r.out_rate_per_m
                ))
                .size(13.5)
                .color(p.text_muted)
                .align_x(Horizontal::Right)
                .width(Length::FillPortion(2)),
                text(format!("${:.2}", r.token_eq_usd))
                    .size(14)
                    .color(p.text)
                    .align_x(Horizontal::Right)
                    .width(Length::FillPortion(2)),
            ]
            .spacing(10)
            .align_y(Alignment::Center)
            .padding([6, 4]);

            if show_real {
                line = line.push(
                    text(format!("${:.2}", r.real_api_usd))
                        .size(14)
                        .color(p.text_muted)
                        .align_x(Horizontal::Right)
                        .width(Length::FillPortion(2)),
                );
            }
            line = line.push(
                text(format!("${:.2}", r.total_usd))
                    .size(14.5)
                    .color(p.text_strong)
                    .align_x(Horizontal::Right)
                    .width(Length::FillPortion(2)),
            );
            table = table.push(line);
        }

        // Total footer row
        let mut total_row = row![
            text("Total")
                .size(14.5)
                .color(p.text_strong)
                .width(Length::FillPortion(3)),
            text(format!(
                "{:.2}M / {:.2}M",
                (m.cloud_input_tokens + m.cloud_cached_tokens) / 1_000_000.0,
                m.cloud_output_tokens / 1_000_000.0
            ))
            .size(14)
            .color(p.text_strong)
            .align_x(Horizontal::Right)
            .width(Length::FillPortion(2)),
            Space::new().width(Length::FillPortion(2)),
            text(format!("${:.2}", m.token_equivalent_cost_usd))
                .size(14)
                .color(p.text_strong)
                .align_x(Horizontal::Right)
                .width(Length::FillPortion(2)),
        ]
        .spacing(10)
        .padding([10, 4]);

        if show_real {
            total_row = total_row.push(
                text(format!("${:.2}", m.real_api_spend_usd))
                    .size(14)
                    .color(p.text_strong)
                    .align_x(Horizontal::Right)
                    .width(Length::FillPortion(2)),
            );
        }
        total_row = total_row.push(
            text(format!(
                "${:.2}",
                m.token_equivalent_cost_usd + m.real_api_spend_usd
            ))
            .size(15)
            .color(p.accent)
            .align_x(Horizontal::Right)
            .width(Length::FillPortion(2)),
        );
        table = table.push(
            container(total_row)
                .width(Length::Fill)
                .style(theme::topbar_style(p)),
        );
    }

    container(
        column![
            text("Model Cost & Token-Equivalent Breakdown")
                .size(16)
                .color(p.text_strong),
            table,
        ]
        .spacing(14),
    )
    .padding(20)
    .width(Length::Fill)
    .style(theme::card_style(p))
    .into()
}

fn view_quality_panel(state: &DashboardState, p: Palette) -> Element<'_, Message> {
    let q = &state.snapshot.metrics.code_quality;
    let headline = if q.headline.is_empty() {
        "No quality snapshot recorded yet — land a commit or run `vascular quality` to populate."
    } else {
        q.headline.as_str()
    };

    let summary_bar = container(
        row![
            text(headline).size(14.5).color(p.text).width(Length::Fill),
            row![
                container(
                    text(format!("{} Good", q.good_count))
                        .size(12.5)
                        .color(p.ok)
                )
                .padding([3, 9])
                .style(theme::soft_pill_style(p.ok_soft, p.ok_border)),
                container(
                    text(format!("{} Watch", q.warn_count))
                        .size(12.5)
                        .color(p.warn)
                )
                .padding([3, 9])
                .style(theme::soft_pill_style(p.warn_soft, p.warn_border)),
                container(
                    text(format!("{} High", q.bad_count))
                        .size(12.5)
                        .color(p.err)
                )
                .padding([3, 9])
                .style(theme::soft_pill_style(p.err_soft, p.border)),
            ]
            .spacing(6),
        ]
        .spacing(12)
        .align_y(Alignment::Center),
    )
    .padding([12, 16])
    .width(Length::Fill)
    .style(theme::elev_card_style(p));

    let mut panel = Column::new().spacing(14).push(
        row![
            text("Code Quality Summary").size(16).color(p.text_strong),
            Space::new().width(Length::Fill),
            button(
                text(if state.health_table_expanded {
                    "▴ Hide full table"
                } else {
                    "▾ Expand full table"
                })
                .size(13)
                .color(p.text_strong),
            )
            .on_press(Message::ToggleHealthTable)
            .padding([5, 11])
            .style(theme::matte_btn(p)),
        ]
        .align_y(Alignment::Center),
    );
    panel = panel.push(summary_bar);

    if state.health_table_expanded && !q.rows.is_empty() {
        let mut tbl = Column::new().spacing(8);
        tbl = tbl.push(
            row![
                text("Metric")
                    .size(13)
                    .color(p.text_dim)
                    .width(Length::FillPortion(3)),
                text("Current")
                    .size(13)
                    .color(p.text_dim)
                    .align_x(Horizontal::Right)
                    .width(Length::FillPortion(2)),
                text("Target")
                    .size(13)
                    .color(p.text_dim)
                    .align_x(Horizontal::Right)
                    .width(Length::FillPortion(2)),
                text("Note")
                    .size(13)
                    .color(p.text_dim)
                    .width(Length::FillPortion(4)),
            ]
            .spacing(10),
        );
        for row_item in &q.rows {
            let (fg, bg, border) = match row_item.state.as_str() {
                "good" => (p.ok, p.ok_soft, p.ok_border),
                "bad" => (p.err, p.err_soft, p.border_strong),
                _ => (p.warn, p.warn_soft, p.warn_border),
            };
            tbl = tbl.push(
                row![
                    text(&row_item.metric)
                        .size(14)
                        .color(p.text_strong)
                        .width(Length::FillPortion(3)),
                    container(
                        container(text(&row_item.value).size(13).color(fg))
                            .padding([2, 8])
                            .style(theme::soft_pill_style(bg, border)),
                    )
                    .align_x(Horizontal::Right)
                    .width(Length::FillPortion(2)),
                    text(&row_item.target)
                        .size(13.5)
                        .color(p.text_muted)
                        .align_x(Horizontal::Right)
                        .width(Length::FillPortion(2)),
                    text(&row_item.note)
                        .size(13.5)
                        .color(p.text_muted)
                        .width(Length::FillPortion(4)),
                ]
                .spacing(10)
                .align_y(Alignment::Center),
            );
        }
        panel = panel.push(tbl);
    }

    container(panel)
        .padding(20)
        .width(Length::Fill)
        .style(theme::card_style(p))
        .into()
}
