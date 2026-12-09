use std::time::Duration;

use iced::alignment::Horizontal;
use iced::widget::{
    Column, Space, button, column, container, mouse_area, row, scrollable, text, text_input,
    tooltip,
};
use iced::{Alignment, Element, Length, Subscription, Task, Theme};
use tokio::sync::mpsc;

use crate::client::PlexusClient;
use crate::models::{FleetSnapshot, GoalRow, QueuedTurn, RexHandoffReply, RunDetail, RunRow};
use crate::sparkline::HealthSparkline;
use crate::state::{DashboardState, DrawerTab, FleetFilter, Lens};
use crate::theme::{self, Palette, ThemeIcon};

#[derive(Clone, Debug)]
pub enum Message {
    Refresh,
    ClockTick,
    ToggleTheme,
    SnapshotLoaded(Result<FleetSnapshot, String>),
    RunDetailLoaded(Result<(RunDetail, Vec<QueuedTurn>), String>),
    SseConnected,
    SseEvent(String),
    SseDisconnected(String),
    FocusChiefHome,
    ToggleDrawer,
    SetDrawerTab(DrawerTab),
    OpenHealthInspector,
    ToggleLandedSection,
    SetLens(Lens),
    SetFilter(FleetFilter),
    ToggleChief,
    ToggleBriefing,
    ToggleCodeDiffs,
    ToggleToolDetails,
    SetPointerFrozen(bool),
    SelectRun(String, Lens),
    QuickPrompt(String),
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
        let needs = self.state.needs_you_goals().len() + self.state.needs_you_runs().len();
        if needs > 0 {
            format!("Vascular ({needs} needs you) — {}", self.state.project)
        } else {
            format!("Vascular — {}", self.state.project)
        }
    }

    pub fn theme(&self) -> Theme {
        theme::iced_theme(self.state.theme_schedule.active_mode())
    }

    pub fn subscription(&self) -> Subscription<Message> {
        let ep = SseEndpoint(self.client.base_url().to_owned());
        Subscription::batch([
            Subscription::run_with(ep, sse_stream),
            iced::time::every(Duration::from_secs(30)).map(|_| Message::ClockTick),
        ])
    }

    fn palette(&self) -> Palette {
        theme::palette(self.state.theme_schedule.active_mode())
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
                self.state.theme_schedule.sync_local_clock();
                let mut tasks = vec![self.fetch_snapshot_task()];
                if let Some(id) = self.state.selected_run_id.clone() {
                    tasks.push(self.fetch_run_detail_task(id));
                }
                Task::batch(tasks)
            }
            Message::ClockTick => {
                self.state.theme_schedule.sync_local_clock();
                Task::none()
            }
            Message::ToggleTheme => {
                self.state.theme_schedule.toggle_local();
                Task::none()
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
            Message::FocusChiefHome => {
                self.state.focus_chief_home();
                Task::none()
            }
            Message::ToggleDrawer => {
                self.state.drawer_open = !self.state.drawer_open;
                Task::none()
            }
            Message::SetDrawerTab(tab) => {
                self.state.drawer_tab = tab;
                self.state.drawer_open = true;
                Task::none()
            }
            Message::OpenHealthInspector => {
                self.state.drawer_open = true;
                self.state.drawer_tab = DrawerTab::Health;
                Task::none()
            }
            Message::ToggleLandedSection => {
                self.state.landed_expanded = !self.state.landed_expanded;
                Task::none()
            }
            Message::SetLens(lens) => {
                self.state.lens = lens;
                self.state.drawer_open = lens != Lens::Constellation;
                if lens == Lens::Ladder {
                    self.state.drawer_tab = DrawerTab::Chat;
                } else if lens == Lens::Stage {
                    self.state.drawer_tab = DrawerTab::Stage;
                }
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
            Message::QuickPrompt(prompt) => {
                self.state.chief_input = prompt;
                self.send_chief_message()
            }
            Message::ChiefInputChanged(v) => {
                self.state.chief_input = v;
                Task::none()
            }
            Message::SendChiefMessage => self.send_chief_message(),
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

    fn send_chief_message(&mut self) -> Task<Message> {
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

    // ===== Layout A: Slim Attention-Grouped Rail + Quiet Chief Canvas + On-Demand Right Drawer =====

    pub fn view(&self) -> Element<'_, Message> {
        let p = self.palette();
        let mut shell = row![self.view_left_rail(p), self.view_center_canvas(p),]
            .height(Length::Fill)
            .width(Length::Fill);

        if self.state.drawer_open {
            shell = shell.push(self.view_right_drawer(p));
        }

        container(shell)
            .width(Length::Fill)
            .height(Length::Fill)
            .style(theme::canvas_style(p))
            .into()
    }

    fn view_left_rail(&self, p: Palette) -> Element<'_, Message> {
        let sse_text = if self.state.sse_connected {
            text("live").size(11).color(p.ok)
        } else {
            text("syncing").size(11).color(p.warn)
        };

        let brand = container(
            row![
                text("●").size(10).color(p.accent_2),
                text("Vascular").size(15).color(p.text_strong),
                Space::new().width(Length::Fill),
                sse_text,
            ]
            .spacing(8)
            .align_y(Alignment::Center),
        )
        .padding([13, 14])
        .width(Length::Fill);

        // Pinned Chief of Staff home row
        let chief_selected = self.state.selected_run_id.is_none() && !self.state.drawer_open;
        let chief_home = button(
            row![
                column![
                    text("Chief of Staff").size(13).color(p.text_strong),
                    text("Gemini 4 Neon · Main thread")
                        .size(11)
                        .color(p.text_muted),
                ]
                .spacing(2),
                Space::new().width(Length::Fill),
                container(text("Home").size(11).color(p.accent))
                    .padding([2, 8])
                    .style(theme::pill_style(p.accent_soft, p.accent, p.accent_border)),
            ]
            .align_y(Alignment::Center),
        )
        .padding([10, 11])
        .width(Length::Fill)
        .style(theme::chief_home_btn(p, chief_selected))
        .on_press(Message::FocusChiefHome);

        let mut sections = Column::new().spacing(14);
        sections = sections.push(chief_home);

        // Section 1: Needs You (awaiting approval goals + failed/Rex-locked runs)
        let needs_goals = self.state.needs_you_goals();
        let needs_runs = self.state.needs_you_runs();
        let needs_total = needs_goals.len() + needs_runs.len();
        let mut needs_col = Column::new().spacing(5);
        needs_col = needs_col.push(section_header("NEEDS YOU", format!("{needs_total}"), p));
        if needs_total == 0 {
            needs_col = needs_col.push(
                container(
                    text("All clear — nothing blocked")
                        .size(12)
                        .color(p.text_dim),
                )
                .padding([4, 6]),
            );
        } else {
            for g in needs_goals {
                needs_col = needs_col.push(view_rail_goal_row(g, p));
            }
            for r in needs_runs {
                let active = self.state.selected_run_id.as_deref() == Some(r.run_id.as_str());
                needs_col = needs_col.push(view_rail_run_row(r, active, true, p));
            }
        }
        sections = sections.push(needs_col);

        // Section 2: Working
        let working = self.state.working_runs();
        let mut work_col = Column::new().spacing(5);
        work_col = work_col.push(section_header("WORKING", format!("{}", working.len()), p));
        if working.is_empty() {
            work_col = work_col.push(
                container(text("No active workers").size(12).color(p.text_dim)).padding([4, 6]),
            );
        } else {
            for r in working {
                let active = self.state.selected_run_id.as_deref() == Some(r.run_id.as_str());
                work_col = work_col.push(view_rail_run_row(r, active, false, p));
            }
        }
        sections = sections.push(work_col);

        // Section 3: Collapsible Landed Today
        let landed = self.state.landed_runs();
        let arrow = if self.state.landed_expanded {
            "▾"
        } else {
            "▸"
        };
        let mut landed_col = Column::new().spacing(5);
        landed_col = landed_col.push(
            button(section_header(
                "LANDED TODAY",
                format!("{arrow} {}", landed.len()),
                p,
            ))
            .padding([2, 0])
            .width(Length::Fill)
            .style(theme::rail_row_btn(p, false))
            .on_press(Message::ToggleLandedSection),
        );
        if self.state.landed_expanded {
            if landed.is_empty() {
                landed_col = landed_col.push(
                    container(text("Nothing landed yet").size(12).color(p.text_dim))
                        .padding([4, 6]),
                );
            } else {
                for r in landed {
                    let active = self.state.selected_run_id.as_deref() == Some(r.run_id.as_str());
                    landed_col = landed_col.push(view_rail_run_row(r, active, false, p));
                }
            }
        }
        sections = sections.push(landed_col);

        // Pointer-freeze invariant: hovering the slim left rail buffers SSE updates
        // until the cursor leaves so items never jump mid-click.
        let rail_body = mouse_area(
            scrollable(container(sections).padding([10, 10]))
                .height(Length::Fill)
                .width(Length::Fill),
        )
        .on_enter(Message::SetPointerFrozen(true))
        .on_exit(Message::SetPointerFrozen(false));

        // Compact Seats Footer
        let mut footer = Column::new().spacing(5);
        if self.state.snapshot.briefing.seats.is_empty() {
            footer = footer.push(text("No seats reported yet").size(11).color(p.text_dim));
        } else {
            for s in self.state.snapshot.briefing.seats.iter().take(5) {
                let util_pct = (s.utilization.unwrap_or(0.0) * 100.0).round() as i64;
                footer = footer.push(
                    row![
                        text(&s.seat_id).size(11).color(p.text_muted),
                        Space::new().width(Length::Fill),
                        text(format!("{} active · {util_pct}%", s.active_runs))
                            .size(11)
                            .color(p.text_dim),
                    ]
                    .align_y(Alignment::Center),
                );
            }
        }
        let rail_footer = container(footer)
            .padding([10, 12])
            .width(Length::Fill)
            .style(theme::topbar_style(p));

        container(column![brand, rail_body, rail_footer].height(Length::Fill))
            .width(Length::Fixed(268.0))
            .height(Length::Fill)
            .style(theme::rail_style(p))
            .into()
    }

    fn view_center_canvas(&self, p: Palette) -> Element<'_, Message> {
        let top_bar = self.view_top_bar(p);

        // Centered conversation column (Balanced density, max width 740px)
        let mut feed = Column::new().spacing(14).max_width(740.0);

        if let Some(err) = &self.state.last_error {
            feed = feed.push(
                container(text(format!("Error: {err}")).size(13).color(p.err))
                    .padding([10, 14])
                    .width(Length::Fill)
                    .style(theme::err_banner_style(p)),
            );
        } else if let Some(banner) = &self.state.status_banner {
            feed = feed.push(
                container(text(banner).size(12).color(p.text_muted))
                    .padding([8, 12])
                    .width(Length::Fill)
                    .style(theme::elev_card_style(p)),
            );
        }

        if self.state.briefing_open {
            feed = feed.push(self.view_briefing_card(p));
        }

        // Chief of Staff conversation messages
        if self.state.snapshot.chief_messages.is_empty() {
            feed = feed.push(
                container(
                    column![
                        text("Chief of Staff · Ready").size(14).color(p.text_strong),
                        text(
                            "Tell me what you want to build, review, or fix. I'll draft a plain-English Plan Card and route work across Neon/Carbon (high), Codex/Claude (mid), and Qwen 4 35B (local)."
                        )
                        .size(13)
                        .color(p.text_muted),
                    ]
                    .spacing(6),
                )
                .padding(16)
                .width(Length::Fill)
                .style(theme::card_style(p)),
            );
        } else {
            for m in &self.state.snapshot.chief_messages {
                let is_user = m.role == "user";
                let bubble = if is_user {
                    container(text(&m.content).size(14).color(p.text_strong))
                        .padding([12, 15])
                        .max_width(560.0)
                        .style(theme::user_bubble_style(p))
                } else {
                    container(text(&m.content).size(14).color(p.text))
                        .padding([14, 16])
                        .width(Length::Fill)
                        .style(theme::card_style(p))
                };

                let who = text(if is_user { "You" } else { "Chief of Staff" })
                    .size(11)
                    .color(p.text_dim);

                let msg_col = column![who, bubble]
                    .spacing(5)
                    .align_x(if is_user {
                        Horizontal::Right
                    } else {
                        Horizontal::Left
                    })
                    .width(Length::Fill);
                feed = feed.push(msg_col);
            }
        }

        // Inline Plan Cards right inside the Chief thread for active/awaiting goals
        for g in &self.state.snapshot.goals {
            feed = feed.push(view_inline_plan_card(g, p));
        }

        let chat_scroll = scrollable(
            container(feed)
                .width(Length::Fill)
                .align_x(Horizontal::Center)
                .padding([22, 24]),
        )
        .height(Length::Fill)
        .width(Length::Fill);

        // Codex-style calm composer + quick-action chips
        let quick_chips = row![
            button(text("+ Plan a feature").size(12))
                .padding([5, 11])
                .style(theme::chip_btn(p))
                .on_press(Message::QuickPrompt(
                    "plan Add a clean status summary to the dashboard".to_owned()
                )),
            button(text("What needs me?").size(12))
                .padding([5, 11])
                .style(theme::chip_btn(p))
                .on_press(Message::QuickPrompt(
                    "What needs my review right now?".to_owned()
                )),
            button(text("Daily summary").size(12))
                .padding([5, 11])
                .style(theme::chip_btn(p))
                .on_press(Message::QuickPrompt("briefing".to_owned())),
        ]
        .spacing(8);

        let composer_box = container(
            column![
                text_input("What should we work on?", &self.state.chief_input)
                    .padding([8, 10])
                    .size(14)
                    .style(theme::composer_input_style(p))
                    .on_input(Message::ChiefInputChanged)
                    .on_submit(Message::SendChiefMessage),
                row![
                    text("Neon/Carbon high · Codex/Claude mid · Qwen 4 35B local")
                        .size(11)
                        .color(p.text_dim),
                    Space::new().width(Length::Fill),
                    button(text("Send").size(12))
                        .padding([6, 14])
                        .style(theme::primary_btn(p))
                        .on_press(Message::SendChiefMessage),
                ]
                .align_y(Alignment::Center),
            ]
            .spacing(8),
        )
        .padding([11, 13])
        .width(Length::Fill)
        .style(theme::composer_shell_style(p));

        let composer_wrap = container(
            column![quick_chips, composer_box]
                .spacing(8)
                .max_width(740.0)
                .width(Length::Fill),
        )
        .width(Length::Fill)
        .align_x(Horizontal::Center)
        .padding([10, 24]);

        column![top_bar, chat_scroll, composer_wrap]
            .height(Length::Fill)
            .width(Length::Fill)
            .into()
    }

    fn view_top_bar(&self, p: Palette) -> Element<'_, Message> {
        let mut left = row![
            text("Chief of Staff").size(14).color(p.text_strong),
            text("·").size(13).color(p.text_dim),
            text(&self.state.project).size(13).color(p.text_muted),
        ]
        .spacing(8)
        .align_y(Alignment::Center);

        if self.state.pointer_frozen {
            left = left.push(
                container(text("Pointer Frozen").size(11).color(p.warn))
                    .padding([2, 8])
                    .style(theme::pill_style(p.warn_soft, p.warn, p.warn_border)),
            );
        }

        let drift_level = if self.state.snapshot.code_health.drift_badge.level.is_empty() {
            "ok"
        } else {
            self.state.snapshot.code_health.drift_badge.level.as_str()
        };
        let health_color = if drift_level == "yellow" {
            p.warn
        } else {
            p.ok
        };

        let theme_icon_btn = tooltip(
            button(ThemeIcon::new(self.state.theme_schedule.active_mode(), p.accent).view())
                .padding([6, 8])
                .style(theme::matte_btn(p))
                .on_press(Message::ToggleTheme),
            container(
                text(self.state.theme_schedule.tooltip_label())
                    .size(11)
                    .color(p.text_strong),
            )
            .padding([5, 9])
            .style(theme::card_style(p)),
            tooltip::Position::Bottom,
        );

        let right = row![
            button(
                text(if self.state.briefing_open {
                    "Hide Briefing"
                } else {
                    "Morning Briefing"
                })
                .size(12)
            )
            .padding([5, 10])
            .style(theme::chip_btn(p))
            .on_press(Message::ToggleBriefing),
            button(
                text(format!("Health · {drift_level}"))
                    .size(12)
                    .color(health_color)
            )
            .padding([5, 10])
            .style(theme::chip_btn(p))
            .on_press(Message::OpenHealthInspector),
            button(
                text(if self.state.drawer_open {
                    "Hide Inspector"
                } else {
                    "Open Inspector"
                })
                .size(12)
            )
            .padding([5, 10])
            .style(theme::matte_btn(p))
            .on_press(Message::ToggleDrawer),
            button(text("↻").size(12))
                .padding([5, 9])
                .style(theme::chip_btn(p))
                .on_press(Message::Refresh),
            theme_icon_btn,
        ]
        .spacing(8)
        .align_y(Alignment::Center);

        container(
            row![left, Space::new().width(Length::Fill), right]
                .align_y(Alignment::Center)
                .width(Length::Fill),
        )
        .padding([10, 18])
        .width(Length::Fill)
        .style(theme::topbar_style(p))
        .into()
    }

    fn view_briefing_card(&self, p: Palette) -> Element<'_, Message> {
        let c = &self.state.snapshot.briefing.counts;
        let kpis = row![
            kpi_box("Active", c.active, p.accent_2, p),
            kpi_box("Awaiting Approval", c.awaiting_approval, p.warn, p),
            kpi_box("Failed / Stalled", c.failed + c.stalled, p.err, p),
            kpi_box("Completed", c.completed, p.ok, p),
        ]
        .spacing(10);

        let mut col = column![
            row![
                text("Morning Briefing").size(14).color(p.text_strong),
                Space::new().width(Length::Fill),
                text(format!(
                    "Proposed ledger rules: {}",
                    c.proposed_ledger_rules
                ))
                .size(12)
                .color(p.text_muted),
            ]
            .align_y(Alignment::Center),
            kpis,
        ]
        .spacing(10);

        for item in self.state.snapshot.briefing.needs_attention.iter().take(5) {
            col = col.push(
                text(format!(
                    "• [{}] {} — {}",
                    item.kind, item.project, item.summary
                ))
                .size(12)
                .color(p.text_muted),
            );
        }

        container(col)
            .padding(14)
            .width(Length::Fill)
            .style(theme::elev_card_style(p))
            .into()
    }

    // ===== On-Demand Right Inspector Drawer (Closed by Default) =====

    fn view_right_drawer(&self, p: Palette) -> Element<'_, Message> {
        let (title, sub, run_id_opt) = if let Some(detail) = &self.state.run_detail {
            let r = &detail.run;
            (
                r.run_id.clone(),
                format!(
                    "{} · {} · {}",
                    r.status,
                    r.role.as_deref().unwrap_or("worker"),
                    r.seat_id.as_deref().unwrap_or("-")
                ),
                Some(r.run_id.clone()),
            )
        } else {
            (
                "Inspector".to_owned(),
                "Select a worker on the left or inspect Code Health".to_owned(),
                None,
            )
        };

        let mut head_actions = row![].spacing(6).align_y(Alignment::Center);
        if let Some(run_id) = run_id_opt {
            head_actions = head_actions.push(
                button(text("Open in Rex").size(12))
                    .padding([5, 10])
                    .style(theme::rex_btn(p))
                    .on_press(Message::HandoffToRex(run_id)),
            );
        }
        head_actions = head_actions.push(
            button(text("×").size(13))
                .padding([4, 9])
                .style(theme::matte_btn(p))
                .on_press(Message::ToggleDrawer),
        );

        let header = container(
            row![
                column![
                    text(title).size(14).color(p.text_strong),
                    text(sub).size(12).color(p.text_muted),
                ]
                .spacing(2)
                .width(Length::Fill),
                head_actions,
            ]
            .spacing(8)
            .align_y(Alignment::Center),
        )
        .padding([12, 14])
        .width(Length::Fill)
        .style(theme::topbar_style(p));

        let tabs = container(
            row![
                drawer_tab_btn("Stage", DrawerTab::Stage, self.state.drawer_tab, p),
                drawer_tab_btn("Diff", DrawerTab::Diff, self.state.drawer_tab, p),
                drawer_tab_btn("Chat & Queue", DrawerTab::Chat, self.state.drawer_tab, p),
                drawer_tab_btn("Health", DrawerTab::Health, self.state.drawer_tab, p),
            ]
            .spacing(6),
        )
        .padding([8, 14])
        .width(Length::Fill)
        .style(theme::topbar_style(p));

        let body: Element<'_, Message> = match self.state.drawer_tab {
            DrawerTab::Stage => self.view_drawer_stage(p),
            DrawerTab::Diff => self.view_drawer_diff(p),
            DrawerTab::Chat => self.view_drawer_chat(p),
            DrawerTab::Health => self.view_drawer_health(p),
        };

        container(
            column![
                header,
                tabs,
                scrollable(container(body).padding(14).width(Length::Fill))
                    .height(Length::Fill)
                    .width(Length::Fill),
            ]
            .height(Length::Fill),
        )
        .width(Length::Fixed(440.0))
        .height(Length::Fill)
        .style(theme::drawer_style(p))
        .into()
    }

    fn view_drawer_stage(&self, p: Palette) -> Element<'_, Message> {
        let mut col = Column::new().spacing(12);

        if let Some(detail) = &self.state.run_detail {
            let run = &detail.run;
            let mut summary = column![
                row![
                    text("Run Summary").size(13).color(p.text_strong),
                    Space::new().width(Length::Fill),
                    button(text("Reflect -> Ledger").size(11))
                        .padding([4, 9])
                        .style(theme::matte_btn(p))
                        .on_press(Message::ReflectRun(run.run_id.clone())),
                ]
                .align_y(Alignment::Center),
                text(format!(
                    "Status: {} · Tokens: {:.0} in / {:.0} out · Cost: ${:.4}",
                    run.status, run.tokens_in, run.tokens_out, run.cost_usd
                ))
                .size(12)
                .color(p.text_muted),
            ]
            .spacing(8);

            if detail.verdicts.is_empty() {
                summary = summary.push(
                    text("No verification verdicts recorded yet.")
                        .size(12)
                        .color(p.text_dim),
                );
            } else {
                for v in &detail.verdicts {
                    let c = if v.status == "pass" { p.ok } else { p.err };
                    summary = summary.push(
                        row![
                            text(format!("[{}]", v.status)).size(12).color(c),
                            text(&v.check_name).size(12).color(p.text),
                            Space::new().width(Length::Fill),
                            text(if v.blocking { "blocking" } else { "advisory" })
                                .size(11)
                                .color(p.text_dim),
                        ]
                        .spacing(8),
                    );
                }
            }

            col = col.push(
                container(summary)
                    .padding(14)
                    .width(Length::Fill)
                    .style(theme::card_style(p)),
            );
        } else {
            col = col.push(
                container(
                    text("Click any worker in the left rail to inspect its verdicts, artifacts, and reflection rules.")
                        .size(12)
                        .color(p.text_muted),
                )
                .padding(14)
                .width(Length::Fill)
                .style(theme::card_style(p)),
            );
        }

        // Proposed Ledger Rules (Session Reflection)
        let mut ledger_col = column![
            text("Proposed Ledger Rules (Session Reflection)")
                .size(13)
                .color(p.text_strong)
        ]
        .spacing(8);

        if self.state.snapshot.ledger.proposed.is_empty() {
            ledger_col = ledger_col.push(
                text("No pending ledger proposals.")
                    .size(12)
                    .color(p.text_dim),
            );
        } else {
            for e in &self.state.snapshot.ledger.proposed {
                ledger_col = ledger_col.push(
                    container(
                        column![
                            text(format!("L{}: {}", e.id, e.title))
                                .size(13)
                                .color(p.text_strong),
                            text(&e.rationale).size(12).color(p.text_muted),
                            row![
                                button(text("Accept").size(11))
                                    .padding([4, 10])
                                    .style(theme::primary_btn(p))
                                    .on_press(Message::DecideLedger(e.id, true)),
                                button(text("Reject").size(11))
                                    .padding([4, 10])
                                    .style(theme::matte_btn(p))
                                    .on_press(Message::DecideLedger(e.id, false)),
                            ]
                            .spacing(8),
                        ]
                        .spacing(6),
                    )
                    .padding(11)
                    .width(Length::Fill)
                    .style(theme::elev_card_style(p)),
                );
            }
        }

        col = col.push(
            container(ledger_col)
                .padding(14)
                .width(Length::Fill)
                .style(theme::card_style(p)),
        );

        col.into()
    }

    fn view_drawer_diff(&self, p: Palette) -> Element<'_, Message> {
        let Some(detail) = &self.state.run_detail else {
            return container(
                text(
                    "Select a worker from the left rail to inspect its opt-in Turn Diff artifact.",
                )
                .size(12)
                .color(p.text_muted),
            )
            .padding(14)
            .width(Length::Fill)
            .style(theme::card_style(p))
            .into();
        };

        let run = &detail.run;
        let diff_hash = run
            .artifact_hashes
            .get("diff_patch")
            .and_then(|v| v.as_str())
            .unwrap_or("none");
        let pretty_artifacts =
            serde_json::to_string_pretty(&run.artifact_hashes).unwrap_or_else(|_| "{}".to_owned());

        column![
            container(
                column![
                    row![
                        text("Turn Diff & Artifacts").size(13).color(p.text_strong),
                        Space::new().width(Length::Fill),
                        text(format!("diff_patch: {diff_hash}"))
                            .size(11)
                            .color(p.accent_2),
                    ]
                    .align_y(Alignment::Center),
                    container(text(pretty_artifacts).size(12).color(p.text))
                        .padding(12)
                        .width(Length::Fill)
                        .style(theme::deep_code_style(p)),
                ]
                .spacing(10),
            )
            .padding(14)
            .width(Length::Fill)
            .style(theme::card_style(p)),
        ]
        .spacing(12)
        .into()
    }

    fn view_drawer_chat(&self, p: Palette) -> Element<'_, Message> {
        let Some(detail) = &self.state.run_detail else {
            return container(
                text("Select a worker from the left rail to view its structured chat timeline and durable queue.")
                    .size(12)
                    .color(p.text_muted),
            )
            .padding(14)
            .width(Length::Fill)
            .style(theme::card_style(p))
            .into();
        };

        let locked_rex = self.state.is_selected_locked_in_rex();
        let mut col = Column::new().spacing(12);

        let tools_bar = row![
            text(format!("Events ({})", detail.events.len()))
                .size(13)
                .color(p.text_strong),
            Space::new().width(Length::Fill),
            button(
                text(if self.state.show_tool_details {
                    "Hide Tools"
                } else {
                    "Show Tools"
                })
                .size(11)
            )
            .padding([4, 9])
            .style(theme::chip_btn(p))
            .on_press(Message::ToggleToolDetails),
        ]
        .align_y(Alignment::Center);

        let mut timeline = Column::new().spacing(6);
        if detail.events.is_empty() {
            timeline = timeline.push(
                text("No structured events captured yet.")
                    .size(12)
                    .color(p.text_dim),
            );
        } else {
            for ev in &detail.events {
                let kind = ev.get("kind").and_then(|v| v.as_str()).unwrap_or("event");
                let summary = summarize_event(ev, self.state.show_tool_details);
                if !summary.is_empty() {
                    timeline = timeline.push(
                        container(
                            column![
                                text(kind).size(11).color(p.text_dim),
                                text(summary).size(12).color(p.text),
                            ]
                            .spacing(2),
                        )
                        .padding([8, 10])
                        .width(Length::Fill)
                        .style(theme::deep_code_style(p)),
                    );
                }
            }
        }

        col = col.push(
            container(column![tools_bar, timeline].spacing(8))
                .padding(14)
                .width(Length::Fill)
                .style(theme::card_style(p)),
        );

        // Durable Follow-up Queue
        if !self.state.run_queue.is_empty() {
            let mut q_col = column![
                text(format!(
                    "Queued Follow-ups ({})",
                    self.state.run_queue.len()
                ))
                .size(13)
                .color(p.text_strong)
            ]
            .spacing(6);

            for item in &self.state.run_queue {
                let extra = item
                    .pause_reason
                    .as_deref()
                    .map(|r| format!(" ({r})"))
                    .unwrap_or_default();
                q_col = q_col.push(
                    text(format!(
                        "#{}: [{}]{extra} {}",
                        item.position, item.status, item.message
                    ))
                    .size(12)
                    .color(p.text_muted),
                );
            }

            let mut q_btns = row![
                button(text("Drain Next").size(11))
                    .padding([4, 10])
                    .style(theme::matte_btn(p))
                    .on_press(Message::DrainQueue)
            ]
            .spacing(8);

            if self.state.has_paused_queue() {
                q_btns = q_btns.push(
                    button(text("Resume Paused").size(11))
                        .padding([4, 10])
                        .style(theme::primary_btn(p))
                        .on_press(Message::ResumeQueue),
                );
            }
            q_col = q_col.push(q_btns);

            col = col.push(
                container(q_col)
                    .padding(14)
                    .width(Length::Fill)
                    .style(theme::card_style(p)),
            );
        }

        // Composer (or read-only Rex mirror notice)
        let composer: Element<'_, Message> = if locked_rex {
            container(
                text("Locked in Rex — read-only mirror active. Exit the Rex pane to unlock direct steering.")
                    .size(12)
                    .color(p.warn),
            )
            .padding(12)
            .width(Length::Fill)
            .style(theme::warn_banner_style(p))
            .into()
        } else {
            container(
                column![
                    text_input(
                        "Queue follow-up or steer live...",
                        &self.state.composer_input
                    )
                    .padding([8, 10])
                    .size(13)
                    .style(theme::composer_input_style(p))
                    .on_input(Message::ComposerChanged)
                    .on_submit(Message::EnqueueTurn),
                    row![
                        button(text("Queue").size(12))
                            .padding([5, 10])
                            .style(theme::matte_btn(p))
                            .on_press(Message::EnqueueTurn),
                        button(text("Steer Now").size(12))
                            .padding([5, 10])
                            .style(theme::primary_btn(p))
                            .on_press(Message::SteerRun),
                        button(text("Fork").size(12))
                            .padding([5, 10])
                            .style(theme::matte_btn(p))
                            .on_press(Message::ForkRun),
                        button(text("Stop").size(12))
                            .padding([5, 10])
                            .style(theme::matte_btn(p))
                            .on_press(Message::StopRun),
                    ]
                    .spacing(6),
                ]
                .spacing(8),
            )
            .padding(12)
            .width(Length::Fill)
            .style(theme::card_style(p))
            .into()
        };

        col = col.push(composer);
        col.into()
    }

    fn view_drawer_health(&self, p: Palette) -> Element<'_, Message> {
        let health = &self.state.snapshot.code_health;
        let is_yellow = health.drift_badge.level == "yellow";
        let level = if health.drift_badge.level.is_empty() {
            "ok"
        } else {
            health.drift_badge.level.as_str()
        };
        let spark = HealthSparkline::new(&health.points, is_yellow, p).view();

        let mut card = column![
            row![
                text("Code Health · p90 cognitive")
                    .size(13)
                    .color(p.text_strong),
                Space::new().width(Length::Fill),
                container(
                    text(level)
                        .size(11)
                        .color(if is_yellow { p.warn } else { p.ok })
                )
                .padding([2, 8])
                .style(if is_yellow {
                    theme::pill_style(p.warn_soft, p.warn, p.warn_border)
                } else {
                    theme::pill_style(p.ok_soft, p.ok, p.ok_border)
                }),
            ]
            .align_y(Alignment::Center),
            spark,
            text(format!(
                "Snapshots: {} · Advisory only (never blocks merges).",
                health.snapshot_count
            ))
            .size(12)
            .color(p.text_muted),
        ]
        .spacing(10);

        if !health.top_worst_functions.is_empty() {
            card = card.push(
                text("Top complexity hotspots")
                    .size(12)
                    .color(p.text_strong),
            );
            for f in health.top_worst_functions.iter().take(6) {
                card = card.push(
                    row![
                        text(format!("{} ({}:{})", f.name, f.file, f.line))
                            .size(11)
                            .color(p.text_muted)
                            .width(Length::Fill),
                        text(format!("{:.0}", f.cognitive)).size(11).color(p.accent),
                    ]
                    .spacing(6),
                );
            }
        }

        container(card)
            .padding(14)
            .width(Length::Fill)
            .style(theme::card_style(p))
            .into()
    }
}

fn section_header<'a>(title: &'a str, count: String, p: Palette) -> Element<'a, Message> {
    container(
        row![
            text(title).size(11).color(p.text_dim),
            Space::new().width(Length::Fill),
            text(count).size(11).color(p.text_dim),
        ]
        .align_y(Alignment::Center),
    )
    .padding([0, 6])
    .width(Length::Fill)
    .into()
}

fn view_rail_goal_row(g: &GoalRow, p: Palette) -> Element<'_, Message> {
    button(
        column![
            row![
                text("●").size(9).color(p.warn),
                text(&g.spec).size(12).color(p.text_strong),
            ]
            .spacing(6)
            .align_y(Alignment::Center),
            row![
                text("Plan waiting approval").size(11).color(p.text_muted),
                Space::new().width(Length::Fill),
                text(format!("{} steps", g.milestones.len()))
                    .size(11)
                    .color(p.accent),
            ],
        ]
        .spacing(3),
    )
    .padding([8, 10])
    .width(Length::Fill)
    .style(theme::rail_row_btn(p, false))
    .on_press(Message::FocusChiefHome)
    .into()
}

fn view_rail_run_row(
    r: &RunRow,
    active: bool,
    needs_attention: bool,
    p: Palette,
) -> Element<'_, Message> {
    let is_rex = r.writer_owner.as_deref() == Some("rex");
    let dot_color = if is_rex {
        p.rex
    } else if needs_attention {
        p.warn
    } else if matches!(r.status.as_str(), "completed" | "succeeded" | "merged") {
        p.ok
    } else {
        p.accent_2
    };

    let sub_left = if is_rex {
        format!("Rex session · {}", r.seat_id.as_deref().unwrap_or("-"))
    } else {
        format!("{} · {}", r.status, r.seat_id.as_deref().unwrap_or("-"))
    };

    button(
        column![
            row![
                text("●").size(9).color(dot_color),
                text(&r.run_id).size(12).color(p.text_strong),
            ]
            .spacing(6)
            .align_y(Alignment::Center),
            row![
                text(sub_left).size(11).color(p.text_muted),
                Space::new().width(Length::Fill),
                text(format!("{:.0}t", r.tokens_in + r.tokens_out))
                    .size(11)
                    .color(p.text_dim),
            ],
        ]
        .spacing(3),
    )
    .padding([8, 10])
    .width(Length::Fill)
    .style(theme::rail_row_btn(p, active))
    .on_press(Message::SelectRun(r.run_id.clone(), Lens::Stage))
    .into()
}

fn view_inline_plan_card(g: &GoalRow, p: Palette) -> Element<'_, Message> {
    let awaiting = g.status == "awaiting_approval";
    let status_pill = container(
        text(if awaiting {
            "Awaiting your approval"
        } else {
            g.status.as_str()
        })
        .size(11)
        .color(if awaiting { p.warn } else { p.ok }),
    )
    .padding([2, 8])
    .style(if awaiting {
        theme::pill_style(p.warn_soft, p.warn, p.warn_border)
    } else {
        theme::pill_style(p.ok_soft, p.ok, p.ok_border)
    });

    let mut body = column![
        row![
            text(format!("Plan · {}", g.spec))
                .size(14)
                .color(p.text_strong)
                .width(Length::Fill),
            status_pill,
        ]
        .spacing(8)
        .align_y(Alignment::Center),
    ]
    .spacing(10);

    // Plain-English Choices
    for (idx, d) in g.plan_card.decisions.iter().enumerate() {
        body = body.push(
            container(
                column![
                    text(format!("Choice {}: {}", idx + 1, d.title))
                        .size(12)
                        .color(p.text_strong),
                    text(&d.choice).size(12).color(p.text_muted),
                ]
                .spacing(2),
            )
            .padding([9, 11])
            .width(Length::Fill)
            .style(theme::card_style(p)),
        );
    }

    // Milestones with System-1 model tier pills
    if !g.milestones.is_empty() {
        let mut ms_col = Column::new().spacing(6);
        for m in &g.milestones {
            let tier = m.tier.as_deref().unwrap_or("mid");
            let (bg, fg, border) = match tier {
                "high" => (p.accent_soft, p.accent, p.accent_border),
                "low" => (p.ok_soft, p.ok, p.ok_border),
                _ => (p.accent_2_soft, p.accent_2, p.accent_2_border),
            };
            ms_col = ms_col.push(
                container(
                    row![
                        text(&m.title).size(12).color(p.text).width(Length::Fill),
                        container(text(tier.to_uppercase()).size(10).color(fg))
                            .padding([2, 8])
                            .style(theme::pill_style(bg, fg, border)),
                    ]
                    .spacing(8)
                    .align_y(Alignment::Center),
                )
                .padding([7, 10])
                .width(Length::Fill)
                .style(theme::card_style(p)),
            );
        }
        body = body.push(ms_col);
    }

    if awaiting {
        body = body.push(
            row![
                Space::new().width(Length::Fill),
                button(text("Approve & Start Workers").size(12))
                    .padding([7, 14])
                    .style(theme::primary_btn(p))
                    .on_press(Message::ApproveGoal(g.goal_id.clone())),
            ]
            .align_y(Alignment::Center),
        );
    }

    container(body)
        .padding(16)
        .width(Length::Fill)
        .style(theme::plan_card_style(p))
        .into()
}

fn kpi_box<'a>(label: &'a str, val: usize, color: iced::Color, p: Palette) -> Element<'a, Message> {
    container(
        column![
            text(format!("{val}")).size(18).color(color),
            text(label).size(11).color(p.text_muted),
        ]
        .spacing(2),
    )
    .padding([10, 12])
    .width(Length::Fill)
    .style(theme::card_style(p))
    .into()
}

fn drawer_tab_btn<'a>(
    label: &'a str,
    tab: DrawerTab,
    current: DrawerTab,
    p: Palette,
) -> Element<'a, Message> {
    button(text(label).size(12))
        .padding([5, 10])
        .style(theme::tab_btn(p, tab == current))
        .on_press(Message::SetDrawerTab(tab))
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
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        },
    )
    .boxed()
}
