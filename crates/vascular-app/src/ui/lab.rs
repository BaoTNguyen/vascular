use iced::widget::{Column, Space, button, column, container, row, scrollable, text};
use iced::{Alignment, Element, Length};

use crate::state::{DashboardState, LabSubTab};
use crate::theme::{self, Palette};
use crate::ui::Message;

pub fn view_lab(state: &DashboardState, p: Palette) -> Element<'_, Message> {
    let lab = &state.snapshot.lab;
    let tabs = container(
        row![
            tab_btn(
                format!("Experiments ({})", lab.experiments.len()),
                state.lab_tab == LabSubTab::Experiments,
                Message::SetLabSubTab(LabSubTab::Experiments),
                p,
            ),
            tab_btn(
                format!("Pulse Checkpoints ({})", lab.snapshots.len()),
                state.lab_tab == LabSubTab::Checkpoints,
                Message::SetLabSubTab(LabSubTab::Checkpoints),
                p,
            ),
            tab_btn(
                String::from("System-1 Calibration"),
                state.lab_tab == LabSubTab::Calibration,
                Message::SetLabSubTab(LabSubTab::Calibration),
                p,
            ),
        ]
        .spacing(4),
    )
    .padding(3)
    .style(theme::elev_card_style(p));

    let header = row![
        column![
            text("Experiment Lab").size(20).color(p.text_strong),
            text("Replay frozen Pulse checkpoints in isolated sandboxes (Valve) across outcome, trajectory, retrieval, rubric, adversarial, and System-1 evals.")
                .size(14)
                .color(p.text_muted),
        ]
        .spacing(4),
        Space::new().width(Length::Fill),
        tabs,
    ]
    .align_y(Alignment::Center)
    .width(Length::Fill);

    let body: Element<'_, Message> = match state.lab_tab {
        LabSubTab::Experiments => view_experiments_tab(state, p),
        LabSubTab::Checkpoints => view_checkpoints_tab(state, p),
        LabSubTab::Calibration => view_calibration_tab(state, p),
    };

    scrollable(
        container(
            column![header, body]
                .spacing(18)
                .max_width(1180)
                .width(Length::Fill),
        )
        .width(Length::Fill)
        .center_x(Length::Fill)
        .padding([24, 28]),
    )
    .height(Length::Fill)
    .into()
}

fn tab_btn<'a>(label: String, active: bool, msg: Message, p: Palette) -> Element<'a, Message> {
    button(
        text(label)
            .size(13)
            .color(if active { p.text_strong } else { p.text_muted }),
    )
    .on_press(msg)
    .padding([6, 12])
    .style(theme::tab_btn(p, active))
    .into()
}

fn view_experiments_tab(state: &DashboardState, p: Palette) -> Element<'_, Message> {
    let lab = &state.snapshot.lab;
    let mut exp_col = Column::new().spacing(10);
    exp_col = exp_col.push(
        text("Factory A/B Experiments (Valve · Paired Sandbox Replay)")
            .size(16)
            .color(p.text_strong),
    );
    if lab.experiments.is_empty() {
        exp_col = exp_col.push(
            text("No experiments recorded yet. Run A/B replays (e.g. DAG vs Flat, Qwen 4 vs GPT-6.2 Refactor, Arteries RRF vs FTS) via POST /api/lab/experiments or `vascular eval` to compare pass@k, token-eq delta, and code quality delta here.")
                .size(14)
                .color(p.text_muted),
        );
    } else {
        for exp in &lab.experiments {
            let verdict_color = match exp.verdict.as_str() {
                "promote" | "b_better" | "keep_dag" => p.ok,
                "reject" | "a_better" => p.err,
                _ => p.warn,
            };
            exp_col = exp_col.push(
                container(
                    row![
                        column![
                            text(&exp.name).size(15).color(p.text_strong),
                            text(format!(
                                "{} · {} vs {}",
                                exp.eval_type, exp.arm_a_label, exp.arm_b_label
                            ))
                            .size(13)
                            .color(p.text_muted),
                        ]
                        .spacing(3)
                        .width(Length::Fill),
                        container(text(&exp.verdict).size(12.5).color(verdict_color))
                            .padding([4, 10])
                            .style(theme::soft_pill_style(p.bg_elev, p.border_strong)),
                    ]
                    .align_y(Alignment::Center),
                )
                .padding([12, 14])
                .width(Length::Fill)
                .style(theme::elev_card_style(p)),
            );
        }
    }

    let mut tax_row = row![].spacing(10).width(Length::Fill);
    for (bucket, count) in &lab.failure_taxonomy {
        if bucket == "clean" {
            continue;
        }
        let color = if *count > 0 { p.warn } else { p.text_dim };
        tax_row = tax_row.push(
            container(
                column![
                    text(bucket.replace('_', " ")).size(12).color(p.text_muted),
                    text(count.to_string()).size(20).color(color),
                ]
                .spacing(4),
            )
            .padding([10, 12])
            .width(Length::FillPortion(1))
            .style(theme::elev_card_style(p)),
        );
    }

    column![
        container(exp_col)
            .padding(20)
            .width(Length::Fill)
            .style(theme::card_style(p)),
        container(
            column![
                text("Live Failure Taxonomy (Glass-Box Trajectory Grader)")
                    .size(16)
                    .color(p.text_strong),
                tax_row,
            ]
            .spacing(12),
        )
        .padding(20)
        .width(Length::Fill)
        .style(theme::card_style(p)),
    ]
    .spacing(16)
    .into()
}

fn view_checkpoints_tab(state: &DashboardState, p: Palette) -> Element<'_, Message> {
    let lab = &state.snapshot.lab;
    let mut col = Column::new().spacing(10);
    col = col.push(
        row![
            text("Frozen Historical Checkpoints (pulse.task_snapshots)")
                .size(16)
                .color(p.text_strong),
            Space::new().width(Length::Fill),
            text(format!(
                "Export endpoint: {}/api/lab/snapshots/export",
                state.plexus_url
            ))
            .size(12.5)
            .color(p.text_dim),
        ]
        .align_y(Alignment::Center),
    );

    if lab.snapshots.is_empty() {
        col = col.push(
            text("Every dispatched goal automatically saves a leak-free checkpoint here (base SHA, DAG, Arteries t0 timestamp, and outcome).")
                .size(14)
                .color(p.text_muted),
        );
    } else {
        for snap in &lab.snapshots {
            let short_sha: String = snap.base_commit_sha.chars().take(8).collect();
            let toggle_label = if snap.golden {
                "★ Golden"
            } else {
                "+ Add Golden"
            };
            col = col.push(
                container(
                    row![
                        column![
                            text(&snap.goal_spec).size(14.5).color(p.text_strong),
                            text(format!(
                                "{} · SHA {} · outcome: {} · t0: {}",
                                snap.project, short_sha, snap.outcome, snap.arteries_as_of_ts
                            ))
                            .size(12.5)
                            .color(p.text_muted),
                        ]
                        .spacing(3)
                        .width(Length::Fill),
                        button(text(toggle_label).size(12.5).color(if snap.golden {
                            p.accent
                        } else {
                            p.text_muted
                        }))
                        .on_press(Message::ToggleSnapshotGolden(
                            snap.snapshot_id.clone(),
                            !snap.golden,
                        ))
                        .padding([5, 10])
                        .style(theme::tab_btn(p, snap.golden)),
                    ]
                    .align_y(Alignment::Center),
                )
                .padding([11, 14])
                .width(Length::Fill)
                .style(theme::elev_card_style(p)),
            );
        }
    }

    container(col)
        .padding(20)
        .width(Length::Fill)
        .style(theme::card_style(p))
        .into()
}

fn view_calibration_tab(state: &DashboardState, p: Palette) -> Element<'_, Message> {
    let lab = &state.snapshot.lab;
    let target = lab.risk_label_target.max(150);
    let collected = lab.risk_labels_collected;

    container(
        column![
            row![
                text("System-1 Risk Classifier Calibration (Layer 2 · Local ONNX)")
                    .size(16)
                    .color(p.text_strong),
                Space::new().width(Length::Fill),
                container(text("Layer 1 Rules: Hard Floor Active").size(12.5).color(p.ok))
                    .padding([4, 10])
                    .style(theme::soft_pill_style(p.ok_soft, p.ok_border)),
            ]
            .align_y(Alignment::Center),
            container(
                text(format!(
                    "Safety Bar: >= 98% High-Risk Recall (never auto-land risky diffs). Labeled reviews collected passively from your Ready-for-Review / Editor actions: {collected} / {target}."
                ))
                .size(14.5)
                .color(p.text),
            )
            .padding([12, 16])
            .width(Length::Fill)
            .style(theme::elev_card_style(p)),
            text("Layer 1 deterministic floor always pauses auth, security, SQL migrations, Dockerfiles, dependency manifests, core orchestration, large blast-radius diffs (>6 files / >300 lines), and multi-retry runs.")
                .size(13.5)
                .color(p.text_muted),
        ]
        .spacing(14),
    )
    .padding(20)
    .width(Length::Fill)
    .style(theme::card_style(p))
    .into()
}
