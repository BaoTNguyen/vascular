use iced::widget::{Column, Space, button, column, container, row, scrollable, text, text_input};
use iced::{Alignment, Element, Length};

use crate::models::GoalRow;
use crate::state::DashboardState;
use crate::theme::{self, Palette};
use crate::ui::Message;

pub fn view_chief(state: &DashboardState, p: Palette) -> Element<'_, Message> {
    let mut feed = Column::new().spacing(16).max_width(900);

    // Pending Plan Cards (Simplified: Major Components + Details Expander + Approve Plan)
    for goal in state.needs_you_goals() {
        feed = feed.push(view_plan_card(state, goal, p));
    }

    // Chief conversation history
    if state.snapshot.chief_messages.is_empty() && state.needs_you_goals().is_empty() {
        feed = feed.push(
            container(
                column![
                    text("Chief of Staff").size(17).color(p.text_strong),
                    text("Tell me what you want built, fixed, or investigated. I'll break it into main components for your approval while routing, verification, and cross-family review run automatically.")
                        .size(15.5)
                        .color(p.text_muted),
                ]
                .spacing(8),
            )
            .padding(20)
            .width(Length::Fill)
            .style(theme::card_style(p)),
        );
    } else {
        for msg in &state.snapshot.chief_messages {
            let is_user = msg.role == "user";
            let label = if is_user { "You" } else { "Chief of Staff" };
            let bubble = if is_user {
                container(text(&msg.content).size(15.5).color(p.text_strong))
                    .padding([14, 18])
                    .width(Length::Fill)
                    .style(theme::user_bubble_style(p))
            } else {
                container(text(&msg.content).size(15.5).color(p.text_strong))
                    .padding([14, 18])
                    .width(Length::Fill)
                    .style(theme::card_style(p))
            };
            feed = feed.push(column![text(label).size(12.5).color(p.text_dim), bubble].spacing(5));
        }
    }

    let scroll_area = scrollable(
        container(feed)
            .width(Length::Fill)
            .center_x(Length::Fill)
            .padding([24, 28]),
    )
    .height(Length::Fill);

    let quick_chips = row![
        button(text("+ Plan a feature").size(13).color(p.text_muted))
            .on_press(Message::QuickPrompt(String::from(
                "plan Add rate limiting and audit logging to passkey approvals"
            )))
            .padding([5, 11])
            .style(theme::matte_btn(p)),
        button(text("Manager update").size(13).color(p.text_muted))
            .on_press(Message::QuickPrompt(String::from(
                "Give me a quick manager update"
            )))
            .padding([5, 11])
            .style(theme::matte_btn(p)),
        button(text("What needs me?").size(13).color(p.text_muted))
            .on_press(Message::QuickPrompt(String::from(
                "What needs my attention right now?"
            )))
            .padding([5, 11])
            .style(theme::matte_btn(p)),
    ]
    .spacing(8);

    let composer_box = container(
        column![
            text_input(
                "Tell Chief of Staff what to build or investigate...",
                &state.chief_input
            )
            .on_input(Message::ChiefInputChanged)
            .on_submit(Message::SendChiefMessage)
            .padding(12)
            .size(16)
            .style(theme::composer_input_style(p)),
            row![
                text("Routing, verification & cross-family review run automatically")
                    .size(12.5)
                    .color(p.text_dim),
                Space::new().width(Length::Fill),
                button(text("Send").size(14).color(p.primary_fg))
                    .on_press(Message::SendChiefMessage)
                    .padding([7, 16])
                    .style(theme::primary_btn(p)),
            ]
            .align_y(Alignment::Center),
        ]
        .spacing(10),
    )
    .padding(14)
    .max_width(900)
    .width(Length::Fill)
    .style(theme::card_style(p));

    let composer_wrap = container(
        column![quick_chips, composer_box]
            .spacing(10)
            .max_width(900)
            .width(Length::Fill),
    )
    .padding([14, 24])
    .width(Length::Fill)
    .center_x(Length::Fill)
    .style(theme::topbar_style(p));

    column![scroll_area, composer_wrap]
        .width(Length::Fill)
        .height(Length::Fill)
        .into()
}

fn view_plan_card<'a>(
    state: &DashboardState,
    goal: &'a GoalRow,
    p: Palette,
) -> Element<'a, Message> {
    let mut comps = Column::new().spacing(10);
    for (idx, m) in goal.milestones.iter().enumerate() {
        let key = format!("{}:{}", goal.goal_id, m.id);
        let expanded = state.expanded_milestones.contains(&key);
        let dep_text = if m.depends_on.is_empty() {
            String::new()
        } else {
            format!(" · after {}", m.depends_on.join(", "))
        };
        let header = button(
            row![
                column![
                    text(format!("{}. {}{dep_text}", idx + 1, m.title))
                        .size(15)
                        .color(p.text_strong),
                ]
                .spacing(2),
                Space::new().width(Length::Fill),
                text(if expanded { "▴ Hide" } else { "▾ Details" })
                    .size(13)
                    .color(p.text_muted),
            ]
            .align_y(Alignment::Center),
        )
        .on_press(Message::ToggleMilestoneDetail(key))
        .padding([11, 14])
        .width(Length::Fill)
        .style(theme::rail_row_btn(p, false));

        let mut card = Column::new().push(header);
        if expanded {
            card = card.push(
                container(text(&m.spec).size(14).color(p.text_muted))
                    .padding([10, 14])
                    .width(Length::Fill)
                    .style(theme::elev_card_style(p)),
            );
        }
        comps = comps.push(
            container(card)
                .width(Length::Fill)
                .style(theme::card_style(p)),
        );
    }

    container(
        column![
            row![
                column![
                    text(&goal.spec).size(16).color(p.text_strong),
                    text(format!(
                        "{} main components · click any component for details",
                        goal.milestones.len()
                    ))
                    .size(13)
                    .color(p.text_muted),
                ]
                .spacing(3),
                Space::new().width(Length::Fill),
                container(text("Ready").size(12.5).color(p.accent))
                    .padding([4, 10])
                    .style(theme::soft_pill_style(p.accent_soft, p.accent_border)),
            ]
            .align_y(Alignment::Center),
            comps,
            row![
                Space::new().width(Length::Fill),
                button(text("Approve Plan").size(14.5).color(p.primary_fg))
                    .on_press(Message::ApproveGoal(goal.goal_id.clone()))
                    .padding([9, 18])
                    .style(theme::primary_btn(p)),
            ],
        ]
        .spacing(12),
    )
    .padding(18)
    .width(Length::Fill)
    .style(theme::soft_pill_style(p.bg_elev, p.accent_border))
    .into()
}
