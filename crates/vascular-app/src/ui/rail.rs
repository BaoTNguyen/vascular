use iced::widget::{
    Column, Space, button, column, container, mouse_area, pick_list, row, scrollable, text,
};
use iced::{Alignment, Element, Length};

use crate::models::{RunRow, SeatQuotaRow};
use crate::state::DashboardState;
use crate::theme::{self, NavGlyph, NavIcon, Palette};
use crate::ui::Message;

pub fn view_left_rail(state: &DashboardState, p: Palette) -> Element<'_, Message> {
    let brand = container(
        row![
            button(NavIcon::new(NavGlyph::Sidebar, p.text_muted).view())
                .on_press(Message::ToggleRailCollapsed)
                .padding([5, 6])
                .style(theme::matte_btn(p)),
            text("Vascular").size(16).color(p.text_strong),
            Space::new().width(Length::Fill),
        ]
        .spacing(8)
        .align_y(Alignment::Center),
    )
    .padding([11, 14])
    .width(Length::Fill)
    .style(theme::topbar_style(p));

    // Project switcher with `All Projects` always at the bottom!
    let mut project_options: Vec<String> = state
        .snapshot
        .projects
        .iter()
        .map(|pr| pr.name.clone())
        .collect();
    if project_options.is_empty() {
        project_options.push(String::from("vascular"));
    }
    if state.project != "all" && !project_options.iter().any(|n| n == &state.project) {
        project_options.push(state.project.clone());
    }
    project_options.push(String::from("All Projects"));

    let selected_display = if state.project == "all" {
        String::from("All Projects")
    } else {
        state.project.clone()
    };

    let project_bar = container(
        row![
            pick_list(project_options, Some(selected_display), |choice| {
                if choice == "All Projects" {
                    Message::SelectProject(String::from("all"))
                } else {
                    Message::SelectProject(choice)
                }
            })
            .text_size(14)
            .width(Length::Fill),
            button(text("+").size(16).color(p.text_strong))
                .on_press(Message::OpenConnectRepo)
                .padding([6, 11])
                .style(theme::matte_btn(p)),
        ]
        .spacing(8)
        .align_y(Alignment::Center),
    )
    .padding([12, 12]);

    let needs_runs = state.needs_you_runs();
    let working_runs = state.working_runs();
    let landed_runs = state.landed_runs();
    let show_proj_tag = state.project == "all";

    let mut list = Column::new().spacing(14).padding([6, 12]);
    list = list.push(view_section(
        "NEEDS YOU",
        needs_runs.len(),
        &needs_runs,
        "Nothing waiting on you",
        state.selected_run_id.as_deref(),
        show_proj_tag,
        p,
    ));
    list = list.push(view_section(
        "WORKING",
        working_runs.len(),
        &working_runs,
        "No active workers",
        state.selected_run_id.as_deref(),
        show_proj_tag,
        p,
    ));

    // Collapsible Landed Today section
    let landed_arrow = if state.landed_expanded { "▾" } else { "▸" };
    let mut landed_col = Column::new().spacing(6);
    landed_col = landed_col.push(
        button(
            row![
                text("LANDED TODAY").size(12).color(p.text_dim),
                Space::new().width(Length::Fill),
                text(format!("{landed_arrow} {}", landed_runs.len()))
                    .size(12)
                    .color(p.text_dim),
            ]
            .align_y(Alignment::Center),
        )
        .on_press(Message::ToggleLandedSection)
        .padding([4, 6])
        .width(Length::Fill)
        .style(theme::matte_btn(p)),
    );
    if state.landed_expanded {
        for r in landed_runs {
            landed_col = landed_col.push(view_run_row(
                r,
                state.selected_run_id.as_deref() == Some(r.run_id.as_str()),
                show_proj_tag,
                p,
            ));
        }
    }
    list = list.push(landed_col);

    let scroll_body = mouse_area(scrollable(list).height(Length::Fill))
        .on_enter(Message::SetPointerFrozen(true))
        .on_exit(Message::SetPointerFrozen(false));

    let footer = view_quota_footer(&state.snapshot.quotas, p);

    container(column![brand, project_bar, scroll_body, footer].height(Length::Fill))
        .width(Length::Fixed(286.0))
        .height(Length::Fill)
        .style(theme::rail_style(p))
        .into()
}

fn view_section<'a>(
    title: &'a str,
    count: usize,
    runs: &[&'a RunRow],
    empty_label: &'a str,
    selected: Option<&str>,
    show_proj_tag: bool,
    p: Palette,
) -> Element<'a, Message> {
    let mut col = Column::new().spacing(6);
    col = col.push(
        row![
            text(title).size(12).color(p.text_dim),
            Space::new().width(Length::Fill),
            text(count.to_string()).size(12).color(p.text_dim),
        ]
        .padding([0, 6]),
    );
    if runs.is_empty() {
        col = col.push(container(text(empty_label).size(13).color(p.text_muted)).padding([4, 6]));
    } else {
        for r in runs {
            col = col.push(view_run_row(
                r,
                selected == Some(r.run_id.as_str()),
                show_proj_tag,
                p,
            ));
        }
    }
    col.into()
}

fn view_run_row<'a>(
    r: &'a RunRow,
    active: bool,
    show_proj_tag: bool,
    p: Palette,
) -> Element<'a, Message> {
    let (dot_color, sub_label) = match r.status.as_str() {
        "failed" | "timeout" | "crashed" => (p.err, "Repeated failure"),
        "review" | "ready_for_review" => (p.warn, "High-risk sign-off"),
        _ if r.writer_owner.as_deref() == Some("rex") => (p.rex, "Open in Rex"),
        _ if r
            .writer_owner
            .as_deref()
            .is_some_and(|o| o.starts_with("editor:")) =>
        {
            (p.accent, "Open in Editor")
        }
        "running" | "queued" | "starting" | "pending" | "active" => (p.accent_2, "Working..."),
        _ => (p.ok, "Landed"),
    };

    let title = r
        .role
        .as_deref()
        .map(|role| format!("{} · {}", r.run_id, role))
        .unwrap_or_else(|| r.run_id.clone());

    let mut sub = row![text(sub_label).size(12.5).color(p.text_muted)].spacing(6);
    if show_proj_tag {
        sub = sub.push(Space::new().width(Length::Fill));
        sub = sub.push(text(&r.project).size(12).color(p.text_dim));
    }

    let content = column![
        row![
            text("●").size(10).color(dot_color),
            text(title).size(14.5).color(p.text_strong),
        ]
        .spacing(8)
        .align_y(Alignment::Center),
        sub,
    ]
    .spacing(3);

    button(content)
        .on_press(Message::SelectRun(r.run_id.clone()))
        .padding([9, 10])
        .width(Length::Fill)
        .style(theme::rail_row_btn(p, active))
        .into()
}

fn view_quota_footer(quotas: &[SeatQuotaRow], p: Palette) -> Element<'_, Message> {
    let mut col = Column::new().spacing(8);
    col = col.push(
        row![
            text("SEAT QUOTA LEFT").size(11.5).color(p.text_dim),
            Space::new().width(Length::Fill),
            text("CodexBar").size(11.5).color(p.text_dim),
        ]
        .align_y(Alignment::Center),
    );

    if quotas.is_empty() {
        col = col.push(
            text("Polling cloud seat quotas...")
                .size(12.5)
                .color(p.text_muted),
        );
    } else {
        for q in quotas {
            let pct_label = match (q.remaining_pct, q.resets_in.as_deref()) {
                (Some(pct), Some(resets)) => format!("{pct}% · {resets}"),
                (Some(pct), None) => format!("{pct}% left"),
                (None, _) => q.note.clone().unwrap_or_else(|| String::from("inactive")),
            };
            let fill_color = match q.provider.as_str() {
                "antigravity" => p.accent,
                "codex" => p.accent_2,
                _ => p.ok,
            };
            let fill_portion = q.remaining_pct.unwrap_or(0).min(100) as u16;
            let rest_portion = 100u16.saturating_sub(fill_portion);

            let bar = container(
                row![
                    container(Space::new().height(5))
                        .width(Length::FillPortion(fill_portion.max(1)))
                        .style(theme::soft_pill_style(fill_color, fill_color)),
                    Space::new().width(Length::FillPortion(rest_portion.max(1))),
                ]
                .width(Length::Fill),
            )
            .width(Length::Fill)
            .height(Length::Fixed(5.0))
            .style(theme::elev_card_style(p));

            col = col.push(
                column![
                    row![
                        text(&q.label).size(13).color(p.text),
                        Space::new().width(Length::Fill),
                        text(pct_label).size(12).color(p.text_muted),
                    ],
                    bar,
                ]
                .spacing(4),
            );
        }
    }

    container(col)
        .padding([12, 14])
        .width(Length::Fill)
        .style(theme::topbar_style(p))
        .into()
}
