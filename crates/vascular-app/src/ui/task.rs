use iced::widget::{
    Column, Space, button, column, container, pick_list, row, scrollable, text, text_input,
};
use iced::{Alignment, Element, Length};
use serde_json::Value;

use crate::flamegraph::{FlameGraphCanvas, format_us};
use crate::models::{EditorDescriptor, RunDetail};
use crate::state::{DashboardState, LogFilter, SteerMode, TaskRightTab};
use crate::theme::{self, Palette};
use crate::ui::Message;

pub fn view_task_workspace(state: &DashboardState, p: Palette) -> Element<'_, Message> {
    let Some(detail) = state.run_detail.as_ref() else {
        return container(
            text("Loading task workspace...")
                .size(15)
                .color(p.text_muted),
        )
        .padding(28)
        .width(Length::Fill)
        .height(Length::Fill)
        .into();
    };

    let left = scrollable(view_task_left(state, detail, p))
        .width(Length::FillPortion(46))
        .height(Length::Fill);

    let right = container(view_task_right(state, detail, p))
        .width(Length::FillPortion(54))
        .height(Length::Fill)
        .padding([18, 22])
        .style(theme::elev_card_style(p));

    row![
        left,
        container(Space::new().width(1).height(Length::Fill)).style(theme::divider_style(p)),
        right,
    ]
    .width(Length::Fill)
    .height(Length::Fill)
    .into()
}

fn view_task_left<'a>(
    state: &'a DashboardState,
    detail: &'a RunDetail,
    p: Palette,
) -> Element<'a, Message> {
    let run = &detail.run;
    let locked_rex = state.is_selected_locked_in_rex();
    let locked_editor = state.is_selected_locked_in_editor();
    let active_leases: Vec<String> = state
        .snapshot
        .leases
        .iter()
        .filter(|l| l.run_id == run.run_id)
        .flat_map(|l| l.files.iter().cloned())
        .collect();

    let (banner_title, banner_desc, b_fg, b_bg, b_border) = if locked_rex {
        (
            "Interactive Session Active in Rex",
            "You hold the live terminal writer lock + file-scope landing hold. Click Return from Rex when done.",
            p.rex,
            p.rex_soft,
            p.rex_border,
        )
    } else if locked_editor {
        (
            "Worktree Open in Local IDE (File-Lease Active)",
            "Fast agents touching these files are held at the merge queue until you save and click Return from Editor.",
            p.accent,
            p.accent_soft,
            p.accent_border,
        )
    } else if matches!(run.status.as_str(), "failed" | "timeout" | "crashed") {
        (
            "Needs You · Repeated failure",
            "Auto-escalation paused. Inspect the attempt trace & Pulse logs, steer the worker, or open the worktree in your IDE / Rex.",
            p.err,
            p.err_soft,
            p.border_strong,
        )
    } else if matches!(run.status.as_str(), "review" | "ready_for_review") {
        (
            "Needs You · High-risk change ready for sign-off",
            "Triggered Layer-1/2 risk gate so you can verify before landing to main.",
            p.warn,
            p.warn_soft,
            p.warn_border,
        )
    } else if matches!(
        run.status.as_str(),
        "running" | "queued" | "starting" | "active"
    ) {
        (
            "Working · Running autonomously",
            "No action needed from you. Watch live model traces & Pulse logs on the right.",
            p.accent,
            p.accent_soft,
            p.accent_border,
        )
    } else {
        (
            "Completed / Landed",
            "Read-only audit record from Pulse.",
            p.ok,
            p.ok_soft,
            p.ok_border,
        )
    };

    let mut banner_col = column![
        text(banner_title).size(15).color(b_fg),
        text(banner_desc).size(13.5).color(p.text),
    ]
    .spacing(4);
    if !active_leases.is_empty() {
        banner_col = banner_col.push(
            text(format!(
                "Held files (race-protected): {}",
                active_leases.join(", ")
            ))
            .size(12.5)
            .color(b_fg),
        );
    }

    let banner = container(banner_col)
        .padding([13, 16])
        .width(Length::Fill)
        .style(theme::soft_pill_style(b_bg, b_border));

    // Task Summary & Metadata
    let summary_card = container(
        column![
            text("TASK SUMMARY").size(12).color(p.text_dim),
            text(format!(
                "{} · project: {} · seat: {}",
                run.run_id,
                run.project,
                run.seat_id.as_deref().unwrap_or("unassigned")
            ))
            .size(15)
            .color(p.text_strong),
            text(format!(
                "Status: {} · Tokens in/out: {:.0} / {:.0} · Events: {}",
                run.status,
                run.tokens_in,
                run.tokens_out,
                detail.events.len()
            ))
            .size(13.5)
            .color(p.text_muted),
        ]
        .spacing(6),
    )
    .padding(16)
    .width(Length::Fill)
    .style(theme::card_style(p));

    // Verdicts & Forensic Attempt Trajectory
    let mut verdicts_col = Column::new().spacing(8);
    verdicts_col = verdicts_col.push(
        text(format!(
            "VERIFICATION & VERDICTS ({})",
            detail.verdicts.len()
        ))
        .size(12)
        .color(p.text_dim),
    );
    if detail.verdicts.is_empty() {
        verdicts_col = verdicts_col.push(
            text("No lymph or reviewer verdicts emitted yet for this run.")
                .size(13.5)
                .color(p.text_muted),
        );
    } else {
        for v in &detail.verdicts {
            let fg = if v.status == "passed" || v.status == "ok" {
                p.ok
            } else {
                p.err
            };
            verdicts_col = verdicts_col.push(
                container(
                    row![
                        text(&v.check_name).size(14).color(p.text_strong),
                        Space::new().width(Length::Fill),
                        text(&v.status).size(13).color(fg),
                    ]
                    .align_y(Alignment::Center),
                )
                .padding([8, 12])
                .width(Length::Fill)
                .style(theme::elev_card_style(p)),
            );
        }
    }
    let verdicts_card = container(verdicts_col)
        .padding(16)
        .width(Length::Fill)
        .style(theme::card_style(p));

    // Engineer Intervention (Universal IDE Picker + Rex + Guide/Rethink — Arteries auto-attaches memory!)
    let intervention_card = view_intervention_card(state, detail, locked_rex, locked_editor, p);

    column![banner, summary_card, verdicts_card, intervention_card]
        .spacing(14)
        .padding([18, 20])
        .width(Length::Fill)
        .into()
}

fn view_intervention_card<'a>(
    state: &'a DashboardState,
    detail: &'a RunDetail,
    locked_rex: bool,
    locked_editor: bool,
    p: Palette,
) -> Element<'a, Message> {
    let run_id = detail.run.run_id.clone();

    let editors: Vec<EditorDescriptor> = if state.snapshot.editors.is_empty() {
        vec![
            EditorDescriptor {
                id: String::from("codium"),
                label: String::from("VSCodium"),
                command: String::from("codium"),
                available: true,
                kind: String::from("gui"),
            },
            EditorDescriptor {
                id: String::from("cursor"),
                label: String::from("Cursor"),
                command: String::from("cursor"),
                available: true,
                kind: String::from("gui"),
            },
        ]
    } else {
        state.snapshot.editors.clone()
    };

    let selected_ed = editors
        .iter()
        .find(|e| e.id == state.selected_editor_id)
        .cloned()
        .or_else(|| editors.first().cloned());

    let ed_label = selected_ed
        .as_ref()
        .map(|e| e.label.clone())
        .unwrap_or_else(|| String::from("Editor"));

    let editor_btn = if locked_editor {
        button(
            text(format!("Return from {ed_label}"))
                .size(13)
                .color(p.accent),
        )
        .on_press(Message::ReturnFromEditor(run_id.clone()))
        .padding([6, 12])
        .style(theme::tab_btn(p, true))
    } else {
        button(
            text(format!("Open in {ed_label}"))
                .size(13)
                .color(p.text_strong),
        )
        .on_press(Message::OpenInEditor(run_id.clone()))
        .padding([6, 12])
        .style(theme::matte_btn(p))
    };

    let rex_btn = if locked_rex {
        button(text("Return from Rex").size(13).color(p.rex))
            .on_press(Message::ReturnFromRex(run_id.clone()))
            .padding([6, 12])
            .style(theme::rex_btn(p))
    } else {
        button(text("Take Over in Rex").size(13).color(p.rex))
            .on_press(Message::HandoffToRex(run_id))
            .padding([6, 12])
            .style(theme::rex_btn(p))
    };

    let header = row![
        text("Engineer Intervention")
            .size(15.5)
            .color(p.text_strong),
        Space::new().width(Length::Fill),
        pick_list(editors, selected_ed, |chosen| Message::SelectEditor(
            chosen.id
        ))
        .text_size(13),
        editor_btn,
        rex_btn,
    ]
    .spacing(6)
    .align_y(Alignment::Center);

    let mut card = Column::new().spacing(11).push(header);

    if locked_rex || locked_editor {
        card = card.push(
            text("Automated agent edits and conflicting merges are paused while you hold the worktree lease.")
                .size(13.5)
                .color(if locked_rex { p.rex } else { p.accent }),
        );
    } else {
        let mode_seg = container(
            row![
                button(text("Guide Agent (keep work)").size(13).color(
                    if state.steer_mode == SteerMode::Guide {
                        p.text_strong
                    } else {
                        p.text_muted
                    }
                ))
                .on_press(Message::SetSteerMode(SteerMode::Guide))
                .padding([5, 11])
                .style(theme::tab_btn(p, state.steer_mode == SteerMode::Guide)),
                button(text("Rethink Approach (reset diff)").size(13).color(
                    if state.steer_mode == SteerMode::Rethink {
                        p.text_strong
                    } else {
                        p.text_muted
                    }
                ))
                .on_press(Message::SetSteerMode(SteerMode::Rethink))
                .padding([5, 11])
                .style(theme::tab_btn(p, state.steer_mode == SteerMode::Rethink)),
            ]
            .spacing(4),
        )
        .padding(3)
        .style(theme::elev_card_style(p));

        let placeholder = match state.steer_mode {
            SteerMode::Guide => "Give fine-grained architectural or test instructions...",
            SteerMode::Rethink => {
                "Describe the cleaner architecture to rebuild from base commit..."
            }
        };
        let send_label = match state.steer_mode {
            SteerMode::Guide => "Send Steer to Worker",
            SteerMode::Rethink => "Reset & Relaunch Worker",
        };

        card = card
            .push(mode_seg)
            .push(
                text("Arteries automatically attaches the relevant files, failure trace, and prior attempt memory.")
                    .size(12.5)
                    .color(p.text_muted),
            )
            .push(
                text_input(placeholder, &state.composer_input)
                    .on_input(Message::ComposerChanged)
                    .on_submit(Message::SendSteer)
                    .padding(11)
                    .size(14.5)
                    .style(theme::composer_input_style(p)),
            )
            .push(
                row![
                    button(text(send_label).size(14).color(p.primary_fg))
                        .on_press(Message::SendSteer)
                        .padding([8, 16])
                        .style(theme::primary_btn(p)),
                    Space::new().width(Length::Fill),
                ],
            );
    }

    container(card)
        .padding(16)
        .width(Length::Fill)
        .style(theme::card_style(p))
        .into()
}

fn view_task_right<'a>(
    state: &'a DashboardState,
    detail: &'a RunDetail,
    p: Palette,
) -> Element<'a, Message> {
    let tab_seg = container(
        row![
            button(
                text(format!("Pulse Logs ({})", detail.events.len()))
                    .size(13)
                    .color(if state.task_right_tab == TaskRightTab::Logs {
                        p.text_strong
                    } else {
                        p.text_muted
                    }),
            )
            .on_press(Message::SetTaskRightTab(TaskRightTab::Logs))
            .padding([5, 12])
            .style(theme::tab_btn(
                p,
                state.task_right_tab == TaskRightTab::Logs
            )),
            button(
                text(format!("Diff Preview ({})", state.run_diff.files.len()))
                    .size(13)
                    .color(if state.task_right_tab == TaskRightTab::Diff {
                        p.text_strong
                    } else {
                        p.text_muted
                    }),
            )
            .on_press(Message::SetTaskRightTab(TaskRightTab::Diff))
            .padding([5, 12])
            .style(theme::tab_btn(
                p,
                state.task_right_tab == TaskRightTab::Diff
            )),
            button(
                text(format!("Flame Graph ({})", state.run_trace.spans.len()))
                    .size(13)
                    .color(if state.task_right_tab == TaskRightTab::FlameGraph {
                        p.text_strong
                    } else {
                        p.text_muted
                    }),
            )
            .on_press(Message::SetTaskRightTab(TaskRightTab::FlameGraph))
            .padding([5, 12])
            .style(theme::tab_btn(
                p,
                state.task_right_tab == TaskRightTab::FlameGraph
            )),
        ]
        .spacing(4),
    )
    .padding(3)
    .style(theme::card_style(p));

    let mut top = row![tab_seg, Space::new().width(Length::Fill)]
        .spacing(10)
        .align_y(Alignment::Center);

    if state.task_right_tab == TaskRightTab::Logs {
        let filt_seg = container(
            row![
                log_filt_btn("All", state.log_filter == LogFilter::All, LogFilter::All, p),
                log_filt_btn(
                    "Model Traces",
                    state.log_filter == LogFilter::Model,
                    LogFilter::Model,
                    p
                ),
                log_filt_btn(
                    "Tools",
                    state.log_filter == LogFilter::Tool,
                    LogFilter::Tool,
                    p
                ),
                log_filt_btn(
                    "Issues",
                    state.log_filter == LogFilter::Issues,
                    LogFilter::Issues,
                    p
                ),
            ]
            .spacing(3),
        )
        .padding(3)
        .style(theme::card_style(p));
        top = top.push(filt_seg);
    }

    let content: Element<'a, Message> = match state.task_right_tab {
        TaskRightTab::Logs => view_compact_logs(state, &detail.events, p),
        TaskRightTab::Diff => view_full_diff_preview(state, p),
        TaskRightTab::FlameGraph => view_flame_graph(state, detail, p),
    };

    column![top, content]
        .spacing(12)
        .width(Length::Fill)
        .height(Length::Fill)
        .into()
}

fn log_filt_btn<'a>(
    label: &'a str,
    active: bool,
    filter: LogFilter,
    p: Palette,
) -> Element<'a, Message> {
    button(
        text(label)
            .size(12.5)
            .color(if active { p.text_strong } else { p.text_muted }),
    )
    .on_press(Message::SetLogFilter(filter))
    .padding([4, 9])
    .style(theme::tab_btn(p, active))
    .into()
}

fn view_compact_logs<'a>(
    state: &'a DashboardState,
    events: &'a [Value],
    p: Palette,
) -> Element<'a, Message> {
    let mut rows = Column::new().spacing(3).padding([6, 8]);
    let mut shown = 0usize;

    for (idx, ev) in events.iter().enumerate() {
        let kind = ev.get("kind").and_then(Value::as_str).unwrap_or("event");
        if !matches_log_filter(kind, ev, state.log_filter) {
            continue;
        }
        shown += 1;
        let ts_raw = ev.get("ts").and_then(Value::as_str).unwrap_or("");
        let ts_short = ts_raw
            .split('T')
            .nth(1)
            .map(|t| t.chars().take(8).collect::<String>())
            .unwrap_or_else(|| ts_raw.chars().take(8).collect());
        let summary = summarize_event(ev);
        let kind_color = if kind.contains("fail") || kind.contains("err") || kind.contains("reject")
        {
            p.err
        } else if kind.contains("escalat") || kind.contains("warn") || kind.contains("held") {
            p.warn
        } else if kind.starts_with("model.") {
            p.accent_2
        } else {
            p.accent
        };

        let expanded = state.expanded_log_idx == Some(idx);
        let mut entry = Column::new().spacing(4).push(
            button(
                row![
                    text(ts_short).size(12).color(p.text_dim),
                    text(kind).size(12.5).color(kind_color),
                    text(summary).size(13).color(p.text),
                ]
                .spacing(8)
                .align_y(Alignment::Center),
            )
            .on_press(Message::ToggleLogPayload(idx))
            .padding([4, 6])
            .width(Length::Fill)
            .style(theme::matte_btn(p)),
        );

        if expanded {
            let pretty = serde_json::to_string_pretty(ev).unwrap_or_else(|_| ev.to_string());
            entry = entry.push(
                container(text(pretty).size(12).color(p.text_muted))
                    .padding([6, 10])
                    .width(Length::Fill)
                    .style(theme::card_style(p)),
            );
        }
        rows = rows.push(entry);
    }

    if shown == 0 {
        rows = rows.push(
            container(
                text("No matching Pulse events.")
                    .size(13.5)
                    .color(p.text_muted),
            )
            .padding(10),
        );
    }

    container(scrollable(rows).height(Length::Fill))
        .width(Length::Fill)
        .height(Length::Fill)
        .style(theme::canvas_style(p))
        .into()
}

fn view_full_diff_preview(state: &DashboardState, p: Palette) -> Element<'_, Message> {
    if state.run_diff.files.is_empty() {
        return container(
            text("No modified files in this worktree yet (or clean working tree). Use Open in Editor to inspect or edit the full repository.")
                .size(14)
                .color(p.text_muted),
        )
        .padding(18)
        .width(Length::Fill)
        .height(Length::Fill)
        .style(theme::canvas_style(p))
        .into();
    }

    let mut file_tabs = row![].spacing(6);
    for (idx, f) in state.run_diff.files.iter().enumerate() {
        let active = idx == state.diff_file_idx;
        file_tabs = file_tabs.push(
            button(
                text(format!("{} (+{} -{})", f.path, f.added, f.removed))
                    .size(12.5)
                    .color(if active { p.primary_fg } else { p.text }),
            )
            .on_press(Message::SelectDiffFile(idx))
            .padding([5, 10])
            .style(theme::tab_btn(p, active)),
        );
    }

    let active_file = state
        .run_diff
        .files
        .get(state.diff_file_idx)
        .unwrap_or(&state.run_diff.files[0]);

    let ctx_bar = row![
        text(if active_file.symbols.is_empty() {
            format!("File: {}", active_file.path)
        } else {
            format!("Symbols: {}", active_file.symbols.join(", "))
        })
        .size(13)
        .color(p.text_muted),
        Space::new().width(Length::Fill),
        button(
            text(if state.diff_full_context {
                "Show hunk (-U8)"
            } else {
                "Expand full function"
            })
            .size(12.5)
            .color(p.text_strong),
        )
        .on_press(Message::ToggleDiffFullContext)
        .padding([4, 10])
        .style(theme::matte_btn(p)),
    ]
    .align_y(Alignment::Center);

    let diff_text = if state.diff_full_context && !active_file.full_context_diff.is_empty() {
        &active_file.full_context_diff
    } else {
        &active_file.hunk_diff
    };

    let mut diff_lines = Column::new().spacing(2).padding(12);
    for line in diff_text.lines().take(350) {
        let color = if line.starts_with("@@") {
            p.accent
        } else if line.starts_with('+') && !line.starts_with("+++") {
            p.ok
        } else if line.starts_with('-') && !line.starts_with("---") {
            p.err
        } else {
            p.text_muted
        };
        diff_lines = diff_lines.push(text(line).size(12.5).color(color));
    }

    column![
        scrollable(file_tabs),
        container(ctx_bar)
            .padding([8, 12])
            .width(Length::Fill)
            .style(theme::card_style(p)),
        container(scrollable(diff_lines).height(Length::Fill))
            .width(Length::Fill)
            .height(Length::Fill)
            .style(theme::canvas_style(p)),
    ]
    .spacing(10)
    .width(Length::Fill)
    .height(Length::Fill)
    .into()
}

fn view_flame_graph<'a>(
    state: &'a DashboardState,
    detail: &'a RunDetail,
    p: Palette,
) -> Element<'a, Message> {
    let trace = &state.run_trace;
    let perf_url = format!(
        "{}/api/runs/{}/trace.perfetto.json",
        state.plexus_url, detail.run.run_id
    );

    let header = container(
        row![
            text(format!(
                "Total: {} · {} spans · pulse.flush p95: {}",
                format_us(trace.total_duration_us),
                trace.spans.len(),
                format_us(trace.flush_stats.p95_flush_us)
            ))
            .size(13)
            .color(p.text_strong),
            Space::new().width(Length::Fill),
            text(format!("Perfetto JSON: {perf_url}"))
                .size(12)
                .color(p.text_dim),
        ]
        .align_y(Alignment::Center),
    )
    .padding([8, 12])
    .width(Length::Fill)
    .style(theme::card_style(p));

    if trace.spans.is_empty() {
        return column![
            header,
            container(
                text("No monotonic spans recorded yet for this run. New runs emit nested goal -> milestone -> attempt -> seat/model/tool/lymph/land spans automatically.")
                    .size(14)
                    .color(p.text_muted),
            )
            .padding(18)
            .width(Length::Fill)
            .height(Length::Fill)
            .style(theme::canvas_style(p)),
        ]
        .spacing(10)
        .width(Length::Fill)
        .height(Length::Fill)
        .into();
    }

    let canvas = FlameGraphCanvas::new(
        &trace.spans,
        trace.total_duration_us,
        state.selected_span_idx,
        p,
    )
    .view(Message::SelectFlameSpan);

    let mut body = column![
        header,
        container(scrollable(canvas).height(Length::Fill))
            .width(Length::Fill)
            .height(Length::Fill)
            .style(theme::canvas_style(p)),
    ]
    .spacing(10)
    .width(Length::Fill)
    .height(Length::Fill);

    if let Some(sel) = state.selected_span_idx.and_then(|i| trace.spans.get(i)) {
        body = body.push(
            container(
                column![
                    text(format!(
                        "{} [{}] · offset +{} · duration {}",
                        sel.label,
                        sel.category,
                        format_us(sel.start_offset_us),
                        format_us(sel.duration_us)
                    ))
                    .size(13.5)
                    .color(p.text_strong),
                    text(format!(
                        "span_id: {} · parent: {}",
                        sel.span_id.as_deref().unwrap_or("-"),
                        sel.parent_span_id.as_deref().unwrap_or("root")
                    ))
                    .size(12)
                    .color(p.text_muted),
                ]
                .spacing(4),
            )
            .padding([10, 14])
            .width(Length::Fill)
            .style(theme::card_style(p)),
        );
    }

    body.into()
}

fn matches_log_filter(kind: &str, ev: &Value, filter: LogFilter) -> bool {
    match filter {
        LogFilter::All => true,
        LogFilter::Model => {
            kind.starts_with("model.") || kind.starts_with("review.") || kind.starts_with("chief.")
        }
        LogFilter::Tool => kind.starts_with("tool.") || kind.starts_with("runner."),
        LogFilter::Issues => {
            kind.contains("fail")
                || kind.contains("err")
                || kind.contains("escalat")
                || kind.contains("conflict")
                || kind.contains("held")
                || kind.contains("reject")
                || ev
                    .pointer("/payload/exit_code")
                    .and_then(Value::as_i64)
                    .is_some_and(|c| c != 0)
        }
    }
}

fn summarize_event(ev: &Value) -> String {
    if let Some(msg) = ev.pointer("/payload/reason").and_then(Value::as_str) {
        return msg.to_owned();
    }
    if let Some(msg) = ev.pointer("/payload/message").and_then(Value::as_str) {
        return msg.to_owned();
    }
    if let Some(msg) = ev.pointer("/payload/summary").and_then(Value::as_str) {
        return msg.to_owned();
    }
    if let Some(file) = ev.pointer("/payload/file").and_then(Value::as_str) {
        return file.to_owned();
    }
    if let Some(payload) = ev.get("payload") {
        let s = payload.to_string();
        if s.len() > 110 {
            return format!("{}...", &s[..107]);
        }
        return s;
    }
    String::new()
}
