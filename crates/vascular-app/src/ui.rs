use iced::widget::{
    Column, button, column, container, mouse_area, row, scrollable, text, text_input,
};
use iced::{Color, Element, Length, Subscription, Task, Theme};
use tokio::sync::mpsc;

use crate::client::PlexusClient;
use crate::models::{FleetSnapshot, GoalRow, QueuedTurn, RexHandoffReply, RunDetail, RunRow};
use crate::sparkline::HealthSparkline;
use crate::state::{DashboardState, FleetFilter, Lens};

#[derive(Clone, Debug)]
pub enum Message {
    Refresh,
    SnapshotLoaded(Result<FleetSnapshot, String>),
    RunDetailLoaded(Result<(RunDetail, Vec<QueuedTurn>), String>),
    SseConnected,
    SseEvent(String),
    SseDisconnected(String),
    SetLens(Lens),
    SetFilter(FleetFilter),
    ToggleChief,
    ToggleBriefing,
    ToggleCodeDiffs,
    ToggleToolDetails,
    SetPointerFrozen(bool),
    SelectRun(String, Lens),
    ChiefInputChanged(String),
    SendChiefMessage,
    ChiefSent(Result<String, String>),
    ApproveGoal(String),
    ComposerChanged(String),
    EnqueueTurn,
    SteerRun,
    ResumeQueue,
    DrainQueue,
    StopRun,
    ForkRun,
    HandoffToRex(String),
    RexHandoffDone(Result<RexHandoffReply, String>),
    ReflectRun(String),
    DecideLedger(i64, bool),
    ActionDone(Result<String, String>),
}

pub struct VascularApp {
    client: PlexusClient,
    state: DashboardState,
}

impl VascularApp {
    pub fn boot(plexus_url: String, project: String) -> (Self, Task<Message>) {
        let client = PlexusClient::new(&plexus_url);
        let state = DashboardState::new(plexus_url, project);
        let app = Self { client, state };
        let task = app.fetch_snapshot_task();
        (app, task)
    }

    pub fn title(&self) -> String {
        let needs = self.state.snapshot.briefing.needs_attention.len();
        if needs > 0 {
            format!(
                "Vascular ({needs} needs attention) — {}",
                self.state.project
            )
        } else {
            format!("Vascular — {}", self.state.project)
        }
    }

    pub fn theme(&self) -> Theme {
        Theme::TokyoNight
    }

    pub fn subscription(&self) -> Subscription<Message> {
        let ep = SseEndpoint(self.client.base_url().to_owned());
        Subscription::run_with(ep, sse_stream)
    }

    fn fetch_snapshot_task(&self) -> Task<Message> {
        let client = self.client.clone();
        let project = self.state.project.clone();
        Task::perform(
            async move {
                client
                    .fetch_snapshot(&project)
                    .await
                    .map_err(|e| e.to_string())
            },
            Message::SnapshotLoaded,
        )
    }

    fn fetch_run_detail_task(&self, run_id: String) -> Task<Message> {
        let client = self.client.clone();
        Task::perform(
            async move {
                client
                    .fetch_run_detail(&run_id)
                    .await
                    .map_err(|e| e.to_string())
            },
            Message::RunDetailLoaded,
        )
    }

    pub fn update(&mut self, message: Message) -> Task<Message> {
        match message {
            Message::Refresh => {
                let mut tasks = vec![self.fetch_snapshot_task()];
                if let Some(id) = self.state.selected_run_id.clone() {
                    tasks.push(self.fetch_run_detail_task(id));
                }
                Task::batch(tasks)
            }
            Message::SnapshotLoaded(Ok(snap)) => {
                self.state.apply_snapshot(snap);
                Task::none()
            }
            Message::SnapshotLoaded(Err(err)) => {
                self.state.last_error = Some(err);
                Task::none()
            }
            Message::RunDetailLoaded(Ok((detail, queue))) => {
                self.state.run_detail = Some(detail);
                self.state.run_queue = queue;
                Task::none()
            }
            Message::RunDetailLoaded(Err(err)) => {
                self.state.last_error = Some(err);
                Task::none()
            }
            Message::SseConnected => {
                self.state.sse_connected = true;
                self.fetch_snapshot_task()
            }
            Message::SseEvent(_) => {
                let mut tasks = vec![self.fetch_snapshot_task()];
                if let Some(id) = self.state.selected_run_id.clone() {
                    tasks.push(self.fetch_run_detail_task(id));
                }
                Task::batch(tasks)
            }
            Message::SseDisconnected(reason) => {
                self.state.sse_connected = false;
                self.state.status_banner = Some(format!("SSE reconnecting ({reason})"));
                Task::none()
            }
            Message::SetLens(lens) => {
                self.state.lens = lens;
                Task::none()
            }
            Message::SetFilter(filter) => {
                self.state.filter = filter;
                Task::none()
            }
            Message::ToggleChief => {
                self.state.chief_open = !self.state.chief_open;
                Task::none()
            }
            Message::ToggleBriefing => {
                self.state.briefing_open = !self.state.briefing_open;
                Task::none()
            }
            Message::ToggleCodeDiffs => {
                self.state.show_code_diffs = !self.state.show_code_diffs;
                Task::none()
            }
            Message::ToggleToolDetails => {
                self.state.show_tool_details = !self.state.show_tool_details;
                Task::none()
            }
            Message::SetPointerFrozen(frozen) => {
                self.state.set_pointer_frozen(frozen);
                Task::none()
            }
            Message::SelectRun(run_id, lens) => {
                self.state.select_run(run_id.clone(), lens);
                self.fetch_run_detail_task(run_id)
            }
            Message::ChiefInputChanged(v) => {
                self.state.chief_input = v;
                Task::none()
            }
            Message::SendChiefMessage => {
                let msg = self.state.chief_input.trim().to_owned();
                if msg.is_empty() {
                    return Task::none();
                }
                self.state.chief_input.clear();
                let client = self.client.clone();
                let project = self.state.project.clone();
                Task::perform(
                    async move {
                        client
                            .send_chief_message(&project, &msg)
                            .await
                            .map(|_| "Chief replied".to_owned())
                            .map_err(|e| e.to_string())
                    },
                    Message::ChiefSent,
                )
            }
            Message::ChiefSent(res) => self.handle_action_result(res),
            Message::ApproveGoal(goal_id) => {
                let client = self.client.clone();
                Task::perform(
                    async move {
                        client
                            .approve_goal(&goal_id, "operator")
                            .await
                            .map(|g| format!("Approved {}", g.goal_id))
                            .map_err(|e| e.to_string())
                    },
                    Message::ActionDone,
                )
            }
            Message::ComposerChanged(v) => {
                self.state.composer_input = v;
                Task::none()
            }
            Message::EnqueueTurn => self.run_composer_action(false),
            Message::SteerRun => self.run_composer_action(true),
            Message::ResumeQueue => self.run_simple_action(|c, id| async move {
                c.resume_queue(&id)
                    .await
                    .map(|_| format!("Resumed queue for {id}"))
            }),
            Message::DrainQueue => self.run_simple_action(|c, id| async move {
                c.drain_queue(&id)
                    .await
                    .map(|_| format!("Dispatched next queued turn for {id}"))
            }),
            Message::StopRun => self.run_simple_action(|c, id| async move {
                c.stop_run(&id).await.map(|_| format!("Stopped {id}"))
            }),
            Message::ForkRun => {
                let msg = self.state.composer_input.trim().to_owned();
                self.run_simple_action(move |c, id| async move {
                    c.fork_run(&id, (!msg.is_empty()).then_some(msg.as_str()))
                        .await
                        .map(|_| format!("Forked {id}"))
                })
            }
            Message::HandoffToRex(run_id) => {
                let client = self.client.clone();
                Task::perform(
                    async move {
                        client
                            .handoff_to_rex(&run_id)
                            .await
                            .map_err(|e| e.to_string())
                    },
                    Message::RexHandoffDone,
                )
            }
            Message::RexHandoffDone(Ok(rep)) => {
                self.state.status_banner = Some(format!(
                    "Handed off {} to Rex session `{}` (read-only mirror active)",
                    rep.run_id, rep.rex_session_id
                ));
                self.state.last_error = None;
                self.update(Message::Refresh)
            }
            Message::RexHandoffDone(Err(err)) => {
                self.state.last_error = Some(err);
                Task::none()
            }
            Message::ReflectRun(run_id) => {
                let client = self.client.clone();
                Task::perform(
                    async move {
                        client
                            .reflect_run(&run_id)
                            .await
                            .map(|_| {
                                format!("Reflected on {run_id}; proposed ledger rules updated")
                            })
                            .map_err(|e| e.to_string())
                    },
                    Message::ActionDone,
                )
            }
            Message::DecideLedger(id, accept) => {
                let client = self.client.clone();
                Task::perform(
                    async move {
                        client
                            .decide_ledger(id, accept)
                            .await
                            .map(|_| {
                                format!(
                                    "{} ledger rule L{id}",
                                    if accept { "Accepted" } else { "Rejected" }
                                )
                            })
                            .map_err(|e| e.to_string())
                    },
                    Message::ActionDone,
                )
            }
            Message::ActionDone(res) => self.handle_action_result(res),
        }
    }

    fn handle_action_result(&mut self, res: Result<String, String>) -> Task<Message> {
        match res {
            Ok(note) => {
                self.state.status_banner = Some(note);
                self.state.last_error = None;
                self.update(Message::Refresh)
            }
            Err(err) => {
                self.state.last_error = Some(err);
                Task::none()
            }
        }
    }

    fn run_composer_action(&mut self, steer: bool) -> Task<Message> {
        let Some(run_id) = self.state.selected_run_id.clone() else {
            return Task::none();
        };
        let msg = self.state.composer_input.trim().to_owned();
        if msg.is_empty() {
            return Task::none();
        }
        self.state.composer_input.clear();
        let client = self.client.clone();
        Task::perform(
            async move {
                let res = if steer {
                    client
                        .steer_run(&run_id, &msg)
                        .await
                        .map(|_| format!("Steered {run_id}"))
                } else {
                    client
                        .enqueue_turn(&run_id, &msg)
                        .await
                        .map(|q| format!("Queued turn #{} on {run_id}", q.position))
                };
                res.map_err(|e| e.to_string())
            },
            Message::ActionDone,
        )
    }

    fn run_simple_action<F, Fut>(&self, f: F) -> Task<Message>
    where
        F: FnOnce(PlexusClient, String) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = crate::error::Result<String>> + Send,
    {
        let Some(run_id) = self.state.selected_run_id.clone() else {
            return Task::none();
        };
        let client = self.client.clone();
        Task::perform(
            async move { f(client, run_id).await.map_err(|e| e.to_string()) },
            Message::ActionDone,
        )
    }

    pub fn view(&self) -> Element<'_, Message> {
        let top_bar = self.view_top_bar();
        let seats_strip = self.view_seats_strip();

        let main_lens = match self.state.lens {
            Lens::Constellation => self.view_constellation(),
            Lens::Ladder => self.view_ladder(),
            Lens::Stage => self.view_stage(),
        };

        let mut body_row = row![container(main_lens).width(Length::FillPortion(3))].spacing(12);
        if self.state.chief_open {
            body_row =
                body_row.push(container(self.view_chief_panel()).width(Length::FillPortion(2)));
        }

        let mut root = column![top_bar, seats_strip].spacing(8).padding(12);
        if let Some(err) = &self.state.last_error {
            root = root.push(text(format!("Error: {err}")).color(Color::from_rgb8(248, 113, 113)));
        } else if let Some(banner) = &self.state.status_banner {
            root = root.push(text(banner).color(Color::from_rgb8(56, 189, 248)));
        }
        if self.state.briefing_open {
            root = root.push(self.view_briefing_drawer());
        }
        root = root.push(body_row.height(Length::Fill));
        root.into()
    }

    fn view_top_bar(&self) -> Element<'_, Message> {
        let sse_badge = if self.state.sse_connected {
            text("SSE LIVE").color(Color::from_rgb8(74, 222, 128))
        } else {
            text("SSE OFF").color(Color::from_rgb8(250, 204, 21))
        };
        let freeze_note = if self.state.pointer_frozen {
            text(" [frozen]").color(Color::from_rgb8(250, 204, 21))
        } else {
            text("")
        };
        let needs = self.state.snapshot.briefing.needs_attention.len();

        row![
            text(format!("Vascular · {}", self.state.project)).size(20),
            sse_badge,
            freeze_note,
            button(if self.state.filter == FleetFilter::All {
                "[All]"
            } else {
                "All"
            })
            .on_press(Message::SetFilter(FleetFilter::All)),
            button(text(format!(
                "{} ({needs})",
                if self.state.filter == FleetFilter::NeedsMe {
                    "[Needs Me]"
                } else {
                    "Needs Me"
                }
            )))
            .on_press(Message::SetFilter(FleetFilter::NeedsMe)),
            button("0 Constellation").on_press(Message::SetLens(Lens::Constellation)),
            button("1 Ladder").on_press(Message::SetLens(Lens::Ladder)),
            button("2 Stage").on_press(Message::SetLens(Lens::Stage)),
            button(if self.state.briefing_open {
                "Hide Briefing"
            } else {
                "Morning Briefing"
            })
            .on_press(Message::ToggleBriefing),
            button(if self.state.chief_open {
                "Hide Chief"
            } else {
                "Chief of Staff"
            })
            .on_press(Message::ToggleChief),
            button("Refresh").on_press(Message::Refresh),
        ]
        .spacing(8)
        .into()
    }

    fn view_seats_strip(&self) -> Element<'_, Message> {
        let mut strip = row![text("Seats:").size(14)].spacing(10);
        if self.state.snapshot.briefing.seats.is_empty() {
            strip = strip.push(text("No seats registered in pulse yet").size(13));
        } else {
            for s in &self.state.snapshot.briefing.seats {
                let util_pct = (s.utilization.unwrap_or(0.0) * 100.0).round() as i64;
                strip = strip.push(
                    text(format!(
                        "{} ({}) active={} util={util_pct}%",
                        s.seat_id, s.status, s.active_runs
                    ))
                    .size(13),
                );
            }
        }
        let drift = &self.state.snapshot.code_health.drift_badge;
        if !drift.level.is_empty() {
            let color = if drift.level == "yellow" {
                Color::from_rgb8(234, 179, 8)
            } else {
                Color::from_rgb8(74, 222, 128)
            };
            strip = strip.push(
                text(format!("Health: {}", drift.level))
                    .size(13)
                    .color(color),
            );
        }
        strip.into()
    }

    fn view_briefing_drawer(&self) -> Element<'_, Message> {
        let c = &self.state.snapshot.briefing.counts;
        let mut col = column![
            text(format!(
                "Morning Briefing · active={} awaiting_approval={} stalled={} failed={} completed={} proposed_rules={}",
                c.active, c.awaiting_approval, c.stalled, c.failed, c.completed, c.proposed_ledger_rules
            ))
            .size(14)
        ]
        .spacing(4);
        for item in self.state.snapshot.briefing.needs_attention.iter().take(6) {
            col = col.push(
                text(format!(
                    "• [{}] {} — {}",
                    item.kind, item.project, item.summary
                ))
                .size(13),
            );
        }
        container(col).padding(10).into()
    }

    fn view_constellation(&self) -> Element<'_, Message> {
        let mut list = Column::new().spacing(10);
        list = list.push(text("Plan Cards & Goals").size(16));
        let goals = self.state.filtered_goals();
        if goals.is_empty() {
            list = list.push(
                text("No goals matching filter. Ask Chief of Staff to `plan <spec>`.").size(13),
            );
        } else {
            for g in goals {
                list = list.push(view_goal_card(g));
            }
        }

        list = list.push(text("Fleet Runs").size(16));
        let runs = self.state.filtered_runs();
        if runs.is_empty() {
            list = list.push(text("No runs matching filter.").size(13));
        } else {
            for r in runs {
                list = list.push(view_run_card(r));
            }
        }

        // Pointer-freeze invariant: hovering the fleet list buffers incoming SSE snapshots
        // until the cursor leaves so buttons never jump mid-click.
        mouse_area(scrollable(list).height(Length::Fill))
            .on_enter(Message::SetPointerFrozen(true))
            .on_exit(Message::SetPointerFrozen(false))
            .into()
    }

    fn view_ladder(&self) -> Element<'_, Message> {
        let Some(detail) = &self.state.run_detail else {
            return column![
                text("Select a run from Constellation to open its structured chat timeline.")
                    .size(15)
            ]
            .into();
        };
        let run = &detail.run;
        let locked_rex = self.state.is_selected_locked_in_rex();

        let header = row![
            text(format!(
                "Run {} · {} · status={} · seat={}",
                run.run_id,
                run.project,
                run.status,
                run.seat_id.as_deref().unwrap_or("-")
            ))
            .size(15),
            button(if self.state.show_tool_details {
                "Hide Tools"
            } else {
                "Show Tools"
            })
            .on_press(Message::ToggleToolDetails),
            button("Continue in Rex").on_press(Message::HandoffToRex(run.run_id.clone())),
            button("Stage Review").on_press(Message::SetLens(Lens::Stage)),
        ]
        .spacing(8);

        let mut timeline = Column::new().spacing(6);
        for ev in &detail.events {
            let kind = ev.get("kind").and_then(|v| v.as_str()).unwrap_or("event");
            let summary = summarize_event(ev, self.state.show_tool_details);
            if !summary.is_empty() {
                timeline = timeline.push(text(format!("[{kind}] {summary}")).size(13));
            }
        }
        if detail.events.is_empty() {
            timeline = timeline.push(text("No structured events captured yet.").size(13));
        }

        let mut queue_col = Column::new().spacing(4);
        if !self.state.run_queue.is_empty() {
            queue_col = queue_col.push(
                text(format!(
                    "Queued Follow-ups ({})",
                    self.state.run_queue.len()
                ))
                .size(14),
            );
            for item in &self.state.run_queue {
                let extra = item
                    .pause_reason
                    .as_deref()
                    .map(|r| format!(" ({r})"))
                    .unwrap_or_default();
                queue_col = queue_col.push(
                    text(format!(
                        "  #{}: [{}]{extra} {}",
                        item.position, item.status, item.message
                    ))
                    .size(13),
                );
            }
            let mut q_btns = row![button("Drain Next").on_press(Message::DrainQueue)].spacing(8);
            if self.state.has_paused_queue() {
                q_btns = q_btns.push(button("Resume Paused Queue").on_press(Message::ResumeQueue));
            }
            queue_col = queue_col.push(q_btns);
        }

        let composer: Element<'_, Message> = if locked_rex {
            text("Locked in Rex — Read-only mirror active. Exit the Rex pane to unlock chat.")
                .color(Color::from_rgb8(250, 204, 21))
                .into()
        } else {
            column![
                text_input(
                    "Queue follow-up or steer live...",
                    &self.state.composer_input
                )
                .on_input(Message::ComposerChanged)
                .on_submit(Message::EnqueueTurn),
                row![
                    button("Queue").on_press(Message::EnqueueTurn),
                    button("Steer Now").on_press(Message::SteerRun),
                    button("Fork").on_press(Message::ForkRun),
                    button("Stop").on_press(Message::StopRun),
                ]
                .spacing(8)
            ]
            .spacing(6)
            .into()
        };

        column![
            header,
            scrollable(timeline).height(Length::Fill),
            queue_col,
            composer
        ]
        .spacing(10)
        .into()
    }

    fn view_stage(&self) -> Element<'_, Message> {
        let health = &self.state.snapshot.code_health;
        let is_yellow = health.drift_badge.level == "yellow";
        let spark = HealthSparkline::new(&health.points, is_yellow).view();

        let mut col = column![
            text(format!(
                "Stage · Artifact-First Review ({}) · Health: {}",
                self.state.project,
                if health.drift_badge.level.is_empty() {
                    "ok"
                } else {
                    health.drift_badge.level.as_str()
                }
            ))
            .size(16),
            spark,
        ]
        .spacing(8);

        if let Some(detail) = &self.state.run_detail {
            let run = &detail.run;
            col = col.push(
                row![
                    text(format!(
                        "Run {} · status={} · tokens={:.0}/{:.0} · cost=${:.4}",
                        run.run_id, run.status, run.tokens_in, run.tokens_out, run.cost_usd
                    ))
                    .size(14),
                    button(if self.state.show_code_diffs {
                        "Hide Diff"
                    } else {
                        "Show Diff (opt-in)"
                    })
                    .on_press(Message::ToggleCodeDiffs),
                    button("Reflect -> Ledger").on_press(Message::ReflectRun(run.run_id.clone())),
                ]
                .spacing(8),
            );
            for v in &detail.verdicts {
                col = col.push(
                    text(format!(
                        "  [{}] {} (blocking={})",
                        v.status, v.check_name, v.blocking
                    ))
                    .size(13),
                );
            }
            if self.state.show_code_diffs {
                let diff_hash = run
                    .artifact_hashes
                    .get("diff_patch")
                    .and_then(|v| v.as_str())
                    .unwrap_or("none");
                col = col.push(text(format!("Opt-in diff artifact: {diff_hash}")).size(13));
            }
        }

        col = col.push(text("Proposed Ledger Rules (Session Reflection)").size(15));
        if self.state.snapshot.ledger.proposed.is_empty() {
            col = col.push(text("No pending ledger proposals.").size(13));
        } else {
            for e in &self.state.snapshot.ledger.proposed {
                col = col.push(
                    row![
                        text(format!("L{}: {} — {}", e.id, e.title, e.rationale))
                            .size(13)
                            .width(Length::Fill),
                        button("Accept").on_press(Message::DecideLedger(e.id, true)),
                        button("Reject").on_press(Message::DecideLedger(e.id, false)),
                    ]
                    .spacing(6),
                );
            }
        }

        scrollable(col).height(Length::Fill).into()
    }

    fn view_chief_panel(&self) -> Element<'_, Message> {
        let mut msgs = Column::new().spacing(6);
        for m in &self.state.snapshot.chief_messages {
            let prefix = if m.role == "user" { "You" } else { "Chief" };
            msgs = msgs.push(text(format!("{prefix}: {}", m.content)).size(13));
        }
        if self.state.snapshot.chief_messages.is_empty() {
            msgs = msgs.push(
                text("Talk to your single Main Agent (Gemini 4 Neon). Try: `plan Add feature X` or `briefing`.")
                    .size(13),
            );
        }

        column![
            text("Chief of Staff (Main Agent)").size(16),
            scrollable(msgs).height(Length::Fill),
            row![
                text_input("Ask Chief of Staff...", &self.state.chief_input)
                    .on_input(Message::ChiefInputChanged)
                    .on_submit(Message::SendChiefMessage),
                button("Send").on_press(Message::SendChiefMessage),
            ]
            .spacing(6),
        ]
        .spacing(8)
        .padding(8)
        .into()
    }
}

fn view_goal_card(g: &GoalRow) -> Element<'_, Message> {
    let tiers: Vec<String> = g
        .milestones
        .iter()
        .map(|m| format!("{}:{}", m.id, m.tier.as_deref().unwrap_or("mid")))
        .collect();
    let mut r = row![
        text(format!(
            "{} [{}] {} · tiers=[{}]",
            g.goal_id,
            g.status,
            g.spec,
            tiers.join(", ")
        ))
        .size(13)
        .width(Length::Fill),
    ]
    .spacing(8);
    if g.status == "awaiting_approval" {
        r = r.push(button("Approve Plan").on_press(Message::ApproveGoal(g.goal_id.clone())));
    }
    container(r).padding(8).into()
}

fn view_run_card(r: &RunRow) -> Element<'_, Message> {
    let lock = r
        .writer_owner
        .as_deref()
        .map(|o| format!(" [locked:{o}]"))
        .unwrap_or_default();
    let label = format!(
        "{} [{}]{lock} {} · seat={} · tok={:.0}/{:.0}",
        r.run_id,
        r.status,
        r.project,
        r.seat_id.as_deref().unwrap_or("-"),
        r.tokens_in,
        r.tokens_out
    );
    container(
        row![
            text(label).size(13).width(Length::Fill),
            button("Ladder").on_press(Message::SelectRun(r.run_id.clone(), Lens::Ladder)),
            button("Stage").on_press(Message::SelectRun(r.run_id.clone(), Lens::Stage)),
            button("Rex").on_press(Message::HandoffToRex(r.run_id.clone())),
        ]
        .spacing(6),
    )
    .padding(8)
    .into()
}

fn summarize_event(ev: &serde_json::Value, show_tools: bool) -> String {
    let payload = ev.get("payload").unwrap_or(ev);
    if let Some(txt) = payload
        .pointer("/update/content/text")
        .and_then(|v| v.as_str())
    {
        return txt.trim().to_owned();
    }
    if let Some(update_kind) = payload
        .pointer("/update/sessionUpdate")
        .and_then(|v| v.as_str())
    {
        if update_kind.starts_with("tool_call") && !show_tools {
            let title = payload
                .pointer("/update/title")
                .and_then(|v| v.as_str())
                .unwrap_or("tool");
            return format!("(collapsed tool: {title})");
        }
        return format!("{update_kind}: {}", payload["update"]);
    }
    payload.to_string()
}

#[derive(Clone, Hash)]
struct SseEndpoint(String);

fn sse_stream(ep: &SseEndpoint) -> iced::futures::stream::BoxStream<'static, Message> {
    use iced::futures::StreamExt;
    let url = ep.0.clone();
    iced::stream::channel(
        32,
        move |mut out: iced::futures::channel::mpsc::Sender<Message>| async move {
            use iced::futures::SinkExt;
            let client = PlexusClient::new(url);
            loop {
                let (tx, mut rx) = mpsc::channel(32);
                let client_clone = client.clone();
                let reader = tokio::spawn(async move { client_clone.stream_sse(tx).await });
                while let Some(frame) = rx.recv().await {
                    let msg = if frame.event == "connected" {
                        Message::SseConnected
                    } else {
                        Message::SseEvent(frame.event)
                    };
                    if out.send(msg).await.is_err() {
                        reader.abort();
                        return;
                    }
                }
                let reason = match reader.await {
                    Ok(Ok(())) => "stream closed".to_owned(),
                    Ok(Err(e)) => e.to_string(),
                    Err(e) => e.to_string(),
                };
                if out.send(Message::SseDisconnected(reason)).await.is_err() {
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            }
        },
    )
    .boxed()
}
