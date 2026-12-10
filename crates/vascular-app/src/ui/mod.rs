mod chief;
mod lab;
mod ops;
mod rail;
mod task;

use std::time::Duration;

use iced::widget::{Space, button, column, container, row, text, text_input, tooltip};
use iced::{Alignment, Element, Length, Subscription, Task, Theme};
use tokio::sync::mpsc;

use crate::client::PlexusClient;
use crate::models::{
    EditorLaunchReply, FleetSnapshot, QueuedTurn, RexHandoffReply, RunDetail, RunDiffReply,
    RunTraceReply,
};
use crate::state::{DashboardState, LabSubTab, Lens, LogFilter, SteerMode, TaskRightTab};
use crate::theme::{self, NavGlyph, NavIcon, Palette, ThemeIcon};

pub type RunWorkspacePayload = (RunDetail, Vec<QueuedTurn>, RunDiffReply, RunTraceReply);

#[derive(Clone, Debug)]
pub enum Message {
    Refresh,
    ClockTick,
    ToggleTheme,
    SnapshotLoaded(Result<Box<FleetSnapshot>, String>),
    RunDetailLoaded(Result<Box<RunWorkspacePayload>, String>),
    SseConnected,
    SseEvent(String),
    SseDisconnected(String),
    ToggleRailCollapsed,
    ToggleChiefPane,
    ToggleOpsPane,
    ToggleLabView,
    SwapSplitPanes,
    SetLabSubTab(LabSubTab),
    ToggleKpiCost,
    ToggleKpiTokens,
    ToggleKpiSuccess,
    ToggleHealthTable,
    ToggleMilestoneDetail(String),
    SelectProject(String),
    OpenConnectRepo,
    CloseConnectRepo,
    ConnectRepoPathChanged(String),
    ConnectRepoNameChanged(String),
    SubmitConnectRepo,
    ToggleLandedSection,
    SetPointerFrozen(bool),
    SelectRun(String),
    BackFromTask,
    SetTaskRightTab(TaskRightTab),
    SetLogFilter(LogFilter),
    ToggleLogPayload(usize),
    SelectDiffFile(usize),
    ToggleDiffFullContext,
    SelectFlameSpan(usize),
    SetSteerMode(SteerMode),
    SelectEditor(String),
    OpenInEditor(String),
    EditorLaunchDone(Result<EditorLaunchReply, String>),
    ReturnFromEditor(String),
    HandoffToRex(String),
    RexHandoffDone(Result<RexHandoffReply, String>),
    ReturnFromRex(String),
    QuickPrompt(String),
    ChiefInputChanged(String),
    SendChiefMessage,
    ChiefSent(Result<String, String>),
    ApproveGoal(String),
    ComposerChanged(String),
    SendSteer,
    ToggleSnapshotGolden(String, bool),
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
            format!("Vascular ({needs} needs you)")
        } else {
            String::from("Vascular")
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
                    .map(Box::new)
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
                    .map(Box::new)
                    .map_err(|e| e.to_string())
            },
            Message::RunDetailLoaded,
        )
    }

    fn refresh_all(&self) -> Task<Message> {
        let mut tasks = vec![self.fetch_snapshot_task()];
        if let Some(run_id) = self.state.selected_run_id.clone() {
            tasks.push(self.fetch_run_detail_task(run_id));
        }
        Task::batch(tasks)
    }

    pub fn update(&mut self, msg: Message) -> Task<Message> {
        match msg {
            Message::Refresh => self.refresh_all(),
            Message::ClockTick => {
                self.state.theme_schedule.sync_local_clock();
                self.fetch_snapshot_task()
            }
            Message::ToggleTheme => {
                self.state.theme_schedule.toggle_local();
                Task::none()
            }
            Message::SnapshotLoaded(Ok(snap)) => {
                self.state.apply_snapshot(*snap);
                Task::none()
            }
            Message::SnapshotLoaded(Err(e)) => {
                self.state.last_error = Some(e);
                Task::none()
            }
            Message::RunDetailLoaded(Ok(loaded)) => {
                let (detail, queue, diff, trace) = *loaded;
                self.state.run_detail = Some(detail);
                self.state.run_queue = queue;
                self.state.run_diff = diff;
                self.state.run_trace = trace;
                Task::none()
            }
            Message::RunDetailLoaded(Err(e)) => {
                self.state.last_error = Some(e);
                Task::none()
            }
            Message::SseConnected => {
                self.state.sse_connected = true;
                self.refresh_all()
            }
            Message::SseEvent(_) => self.refresh_all(),
            Message::SseDisconnected(_) => {
                self.state.sse_connected = false;
                Task::none()
            }
            Message::ToggleRailCollapsed => {
                self.state.rail_collapsed = !self.state.rail_collapsed;
                Task::none()
            }
            Message::ToggleChiefPane => {
                self.state.toggle_chief();
                Task::none()
            }
            Message::ToggleOpsPane => {
                self.state.toggle_ops();
                Task::none()
            }
            Message::ToggleLabView => {
                self.state.toggle_lab();
                self.fetch_snapshot_task()
            }
            Message::SwapSplitPanes => {
                self.state.swap_split = !self.state.swap_split;
                Task::none()
            }
            Message::SetLabSubTab(tab) => {
                self.state.lab_tab = tab;
                Task::none()
            }
            Message::ToggleKpiCost => {
                self.state.kpi_cost_expanded = !self.state.kpi_cost_expanded;
                Task::none()
            }
            Message::ToggleKpiTokens => {
                self.state.kpi_tokens_expanded = !self.state.kpi_tokens_expanded;
                Task::none()
            }
            Message::ToggleKpiSuccess => {
                self.state.kpi_success_expanded = !self.state.kpi_success_expanded;
                Task::none()
            }
            Message::ToggleHealthTable => {
                self.state.health_table_expanded = !self.state.health_table_expanded;
                Task::none()
            }
            Message::ToggleMilestoneDetail(key) => {
                if !self.state.expanded_milestones.remove(&key) {
                    self.state.expanded_milestones.insert(key);
                }
                Task::none()
            }
            Message::SelectProject(project) => {
                self.state.project = project;
                self.state.selected_run_id = None;
                self.fetch_snapshot_task()
            }
            Message::OpenConnectRepo => {
                self.state.connect_repo_open = true;
                Task::none()
            }
            Message::CloseConnectRepo => {
                self.state.connect_repo_open = false;
                Task::none()
            }
            Message::ConnectRepoPathChanged(v) => {
                self.state.connect_repo_path = v;
                Task::none()
            }
            Message::ConnectRepoNameChanged(v) => {
                self.state.connect_repo_name = v;
                Task::none()
            }
            Message::SubmitConnectRepo => self.handle_connect_repo(),
            Message::ToggleLandedSection => {
                self.state.landed_expanded = !self.state.landed_expanded;
                Task::none()
            }
            Message::SetPointerFrozen(frozen) => {
                self.state.set_pointer_frozen(frozen);
                Task::none()
            }
            Message::SelectRun(run_id) => {
                self.state.select_run(run_id.clone(), Lens::Stage);
                self.fetch_run_detail_task(run_id)
            }
            Message::BackFromTask => {
                self.state.selected_run_id = None;
                Task::none()
            }
            Message::SetTaskRightTab(tab) => {
                self.state.task_right_tab = tab;
                Task::none()
            }
            Message::SetLogFilter(filter) => {
                self.state.log_filter = filter;
                self.state.expanded_log_idx = None;
                Task::none()
            }
            Message::ToggleLogPayload(idx) => {
                self.state.expanded_log_idx = if self.state.expanded_log_idx == Some(idx) {
                    None
                } else {
                    Some(idx)
                };
                Task::none()
            }
            Message::SelectDiffFile(idx) => {
                self.state.diff_file_idx = idx;
                self.state.diff_full_context = false;
                Task::none()
            }
            Message::ToggleDiffFullContext => {
                self.state.diff_full_context = !self.state.diff_full_context;
                Task::none()
            }
            Message::SelectFlameSpan(idx) => {
                self.state.selected_span_idx = if self.state.selected_span_idx == Some(idx) {
                    None
                } else {
                    Some(idx)
                };
                Task::none()
            }
            Message::SetSteerMode(mode) => {
                self.state.steer_mode = mode;
                Task::none()
            }
            Message::SelectEditor(id) => {
                self.state.selected_editor_id = id;
                Task::none()
            }
            Message::OpenInEditor(run_id) => self.handle_open_editor(run_id),
            Message::EditorLaunchDone(Ok(reply)) => {
                self.state.status_banner = Some(format!(
                    "Opened {} on {} (file lease held)",
                    reply.label, reply.worktree_path
                ));
                self.refresh_all()
            }
            Message::EditorLaunchDone(Err(e)) => {
                self.state.last_error = Some(e);
                Task::none()
            }
            Message::ReturnFromEditor(run_id) => {
                let client = self.client.clone();
                Task::perform(
                    async move {
                        client
                            .return_from_editor(&run_id)
                            .await
                            .map(|_| String::from("Returned from editor — file lease released."))
                            .map_err(|e| e.to_string())
                    },
                    Message::ActionDone,
                )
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
            Message::RexHandoffDone(Ok(reply)) => {
                self.state.status_banner = Some(format!(
                    "Rex session {} active (writer lock + file lease held)",
                    reply.rex_label
                ));
                self.refresh_all()
            }
            Message::RexHandoffDone(Err(e)) => {
                self.state.last_error = Some(e);
                Task::none()
            }
            Message::ReturnFromRex(run_id) => {
                let client = self.client.clone();
                Task::perform(
                    async move {
                        client
                            .return_from_rex(&run_id)
                            .await
                            .map(|_| {
                                String::from("Returned from Rex — lock & file lease released.")
                            })
                            .map_err(|e| e.to_string())
                    },
                    Message::ActionDone,
                )
            }
            Message::QuickPrompt(prompt) => {
                self.state.chief_input = prompt;
                self.handle_send_chief()
            }
            Message::ChiefInputChanged(v) => {
                self.state.chief_input = v;
                Task::none()
            }
            Message::SendChiefMessage => self.handle_send_chief(),
            Message::ChiefSent(Ok(_)) => self.fetch_snapshot_task(),
            Message::ChiefSent(Err(e)) => {
                self.state.last_error = Some(e);
                Task::none()
            }
            Message::ApproveGoal(goal_id) => {
                let client = self.client.clone();
                Task::perform(
                    async move {
                        client
                            .approve_goal(&goal_id, "operator")
                            .await
                            .map(|_| format!("Approved {goal_id} — dispatching workers"))
                            .map_err(|e| e.to_string())
                    },
                    Message::ActionDone,
                )
            }
            Message::ComposerChanged(v) => {
                self.state.composer_input = v;
                Task::none()
            }
            Message::SendSteer => self.handle_send_steer(),
            Message::ToggleSnapshotGolden(snap_id, golden) => {
                let client = self.client.clone();
                Task::perform(
                    async move {
                        client
                            .set_snapshot_golden(&snap_id, golden)
                            .await
                            .map(|_| String::from("Updated Golden Eval Suite"))
                            .map_err(|e| e.to_string())
                    },
                    Message::ActionDone,
                )
            }
            Message::ActionDone(Ok(note)) => {
                self.state.status_banner = Some(note);
                self.refresh_all()
            }
            Message::ActionDone(Err(e)) => {
                self.state.last_error = Some(e);
                Task::none()
            }
        }
    }

    fn handle_connect_repo(&mut self) -> Task<Message> {
        let path = self.state.connect_repo_path.trim().to_owned();
        if path.is_empty() {
            return Task::none();
        }
        let name = self.state.connect_repo_name.trim().to_owned();
        self.state.connect_repo_open = false;
        self.state.connect_repo_path.clear();
        self.state.connect_repo_name.clear();
        let client = self.client.clone();
        Task::perform(
            async move {
                let opt_name = if name.is_empty() {
                    None
                } else {
                    Some(name.as_str())
                };
                client
                    .register_project(&path, opt_name)
                    .await
                    .map(|_| format!("Connected & indexed repository: {path}"))
                    .map_err(|e| e.to_string())
            },
            Message::ActionDone,
        )
    }

    fn handle_open_editor(&mut self, run_id: String) -> Task<Message> {
        let client = self.client.clone();
        let editor_id = self.state.selected_editor_id.clone();
        let target_file = self
            .state
            .run_diff
            .files
            .get(self.state.diff_file_idx)
            .map(|f| f.path.clone());
        Task::perform(
            async move {
                client
                    .open_in_editor(&run_id, &editor_id, target_file.as_deref())
                    .await
                    .map_err(|e| e.to_string())
            },
            Message::EditorLaunchDone,
        )
    }

    fn handle_send_chief(&mut self) -> Task<Message> {
        let msg = self.state.chief_input.trim().to_owned();
        if msg.is_empty() {
            return Task::none();
        }
        self.state.chief_input.clear();
        let client = self.client.clone();
        let project = if self.state.project == "all" {
            String::from("vascular")
        } else {
            self.state.project.clone()
        };
        Task::perform(
            async move {
                client
                    .send_chief_message(&project, &msg)
                    .await
                    .map(|_| String::from("sent"))
                    .map_err(|e| e.to_string())
            },
            Message::ChiefSent,
        )
    }

    fn handle_send_steer(&mut self) -> Task<Message> {
        let Some(run_id) = self.state.selected_run_id.clone() else {
            return Task::none();
        };
        let msg = self.state.composer_input.trim().to_owned();
        if msg.is_empty() {
            return Task::none();
        }
        self.state.composer_input.clear();
        let client = self.client.clone();
        let mode = self.state.steer_mode;
        Task::perform(
            async move {
                match mode {
                    SteerMode::Guide => client
                        .steer_run(&run_id, &msg)
                        .await
                        .map(|_| String::from("Steer sent (Arteries memory auto-attached)"))
                        .map_err(|e| e.to_string()),
                    SteerMode::Rethink => client
                        .fork_run(&run_id, Some(&msg))
                        .await
                        .map(|_| String::from("Rethink forked from clean base commit"))
                        .map_err(|e| e.to_string()),
                }
            },
            Message::ActionDone,
        )
    }

    pub fn view(&self) -> Element<'_, Message> {
        let p = self.palette();
        let mut shell = row![].height(Length::Fill).width(Length::Fill);

        if !self.state.rail_collapsed {
            shell = shell.push(rail::view_left_rail(&self.state, p));
            shell = shell.push(
                container(Space::new().width(1).height(Length::Fill))
                    .style(theme::divider_style(p)),
            );
        }

        let center = column![
            self.view_top_bar(p),
            self.view_status_strip(p),
            self.view_main_stage(p),
        ]
        .width(Length::Fill)
        .height(Length::Fill);

        shell = shell.push(
            container(center)
                .width(Length::Fill)
                .height(Length::Fill)
                .style(theme::canvas_style(p)),
        );

        if self.state.connect_repo_open {
            return self.view_connect_repo_modal(p);
        }

        shell.into()
    }

    fn view_top_bar(&self, p: Palette) -> Element<'_, Message> {
        let in_task = self.state.selected_run_id.is_some();
        let in_lab = !in_task && self.state.show_lab;
        let both = !in_task && !in_lab && self.state.show_chief && self.state.show_ops;

        // Top-Left: Expand sidebar (if collapsed), [Flask Lab] button (when not in task), or <- Back
        let mut left = row![].spacing(10).align_y(Alignment::Center);
        if self.state.rail_collapsed {
            left = left.push(
                tooltip(
                    button(NavIcon::new(NavGlyph::Sidebar, p.text_muted).view())
                        .on_press(Message::ToggleRailCollapsed)
                        .padding([6, 8])
                        .style(theme::matte_btn(p)),
                    "Expand sidebar",
                    tooltip::Position::Bottom,
                )
                .style(theme::card_style(p)),
            );
        }
        if in_task {
            left = left.push(
                button(text("← Back").size(14).color(p.text_strong))
                    .on_press(Message::BackFromTask)
                    .padding([6, 12])
                    .style(theme::matte_btn(p)),
            );
        } else {
            let lab_fg = if in_lab { p.accent } else { p.text_strong };
            left = left.push(
                button(
                    row![
                        NavIcon::new(NavGlyph::Flask, lab_fg).view(),
                        text("Lab").size(14).color(lab_fg),
                    ]
                    .spacing(6)
                    .align_y(Alignment::Center),
                )
                .on_press(Message::ToggleLabView)
                .padding([6, 12])
                .style(theme::tab_btn(p, in_lab)),
            );
        }
        if self.state.pointer_frozen {
            left = left.push(
                container(text("Pointer Frozen").size(12).color(p.warn))
                    .padding([3, 9])
                    .style(theme::soft_pill_style(p.warn_soft, p.warn_border)),
            );
        }

        // Top-Right (Permanent & Anchored — never moves when collapsing left rail!):
        // Swap (when both open) | [Head | Dashboard] | Sun/Moon
        let mut right = row![].spacing(8).align_y(Alignment::Center);
        if both {
            right = right.push(
                tooltip(
                    button(NavIcon::new(NavGlyph::Swap, p.text_strong).view())
                        .on_press(Message::SwapSplitPanes)
                        .padding([6, 8])
                        .style(theme::matte_btn(p)),
                    "Swap Left / Right panes",
                    tooltip::Position::Bottom,
                )
                .style(theme::card_style(p)),
            );
        }

        let chief_active = !in_task && !in_lab && self.state.show_chief;
        let ops_active = !in_task && !in_lab && self.state.show_ops;
        let chief_color = if chief_active { p.accent } else { p.text_muted };
        let ops_color = if ops_active { p.accent } else { p.text_muted };

        let toggle_group = container(
            row![
                tooltip(
                    button(NavIcon::new(NavGlyph::Head, chief_color).view())
                        .on_press(Message::ToggleChiefPane)
                        .padding([5, 8])
                        .style(theme::tab_btn(p, chief_active)),
                    "Chief of Staff (toggle both for side-by-side split)",
                    tooltip::Position::Bottom,
                )
                .style(theme::card_style(p)),
                tooltip(
                    button(NavIcon::new(NavGlyph::Dashboard, ops_color).view())
                        .on_press(Message::ToggleOpsPane)
                        .padding([5, 8])
                        .style(theme::tab_btn(p, ops_active)),
                    "Operations Dashboard (toggle both for side-by-side split)",
                    tooltip::Position::Bottom,
                )
                .style(theme::card_style(p)),
            ]
            .spacing(4),
        )
        .padding(3)
        .style(theme::elev_card_style(p));

        let theme_btn = tooltip(
            button(ThemeIcon::new(self.state.theme_schedule.active_mode(), p.text_strong).view())
                .on_press(Message::ToggleTheme)
                .padding([6, 8])
                .style(theme::matte_btn(p)),
            self.state.theme_schedule.tooltip_label(),
            tooltip::Position::Bottom,
        )
        .style(theme::card_style(p));

        right = right.push(toggle_group).push(theme_btn);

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

    fn view_status_strip(&self, p: Palette) -> Element<'_, Message> {
        if let Some(err) = &self.state.last_error {
            return container(text(format!("Error: {err}")).size(13).color(p.err))
                .padding([6, 18])
                .width(Length::Fill)
                .style(theme::soft_pill_style(p.err_soft, p.border))
                .into();
        }
        if let Some(note) = &self.state.status_banner {
            return container(text(note).size(13).color(p.ok))
                .padding([6, 18])
                .width(Length::Fill)
                .style(theme::soft_pill_style(p.ok_soft, p.ok_border))
                .into();
        }
        Space::new().height(0).into()
    }

    fn view_main_stage(&self, p: Palette) -> Element<'_, Message> {
        if self.state.selected_run_id.is_some() {
            return task::view_task_workspace(&self.state, p);
        }
        if self.state.show_lab {
            return lab::view_lab(&self.state, p);
        }
        match (self.state.show_chief, self.state.show_ops) {
            (true, true) => {
                let left = if self.state.swap_split {
                    ops::view_ops(&self.state, p)
                } else {
                    chief::view_chief(&self.state, p)
                };
                let right = if self.state.swap_split {
                    chief::view_chief(&self.state, p)
                } else {
                    ops::view_ops(&self.state, p)
                };
                row![
                    container(left)
                        .width(Length::FillPortion(1))
                        .height(Length::Fill),
                    container(Space::new().width(1).height(Length::Fill))
                        .style(theme::divider_style(p)),
                    container(right)
                        .width(Length::FillPortion(1))
                        .height(Length::Fill),
                ]
                .width(Length::Fill)
                .height(Length::Fill)
                .into()
            }
            (true, false) => chief::view_chief(&self.state, p),
            (false, true) => ops::view_ops(&self.state, p),
            (false, false) => chief::view_chief(&self.state, p),
        }
    }

    fn view_connect_repo_modal(&self, p: Palette) -> Element<'_, Message> {
        let card = container(
            column![
                row![
                    text("Connect Repository").size(18).color(p.text_strong),
                    Space::new().width(Length::Fill),
                    button(text("Close").size(13).color(p.text_muted))
                        .on_press(Message::CloseConnectRepo)
                        .padding([4, 10])
                        .style(theme::matte_btn(p)),
                ]
                .align_y(Alignment::Center),
                text("Registers a local repository into Vascular and indexes its files into Arteries hybrid search (zero boilerplate committed into the repo).")
                    .size(14)
                    .color(p.text_muted),
                text("Repository path").size(13).color(p.text_dim),
                text_input("/path/to/your/repo", &self.state.connect_repo_path)
                    .on_input(Message::ConnectRepoPathChanged)
                    .padding(10)
                    .size(15)
                    .style(theme::composer_input_style(p)),
                text("Display name (optional)").size(13).color(p.text_dim),
                text_input("Auto-detected from folder name", &self.state.connect_repo_name)
                    .on_input(Message::ConnectRepoNameChanged)
                    .padding(10)
                    .size(15)
                    .style(theme::composer_input_style(p)),
                row![
                    Space::new().width(Length::Fill),
                    button(text("Cancel").size(14).color(p.text))
                        .on_press(Message::CloseConnectRepo)
                        .padding([8, 14])
                        .style(theme::matte_btn(p)),
                    button(text("Connect & Index").size(14).color(p.primary_fg))
                        .on_press(Message::SubmitConnectRepo)
                        .padding([8, 16])
                        .style(theme::primary_btn(p)),
                ]
                .spacing(10),
            ]
            .spacing(12),
        )
        .padding(22)
        .max_width(540)
        .style(theme::card_style(p));

        container(card)
            .width(Length::Fill)
            .height(Length::Fill)
            .center_x(Length::Fill)
            .center_y(Length::Fill)
            .style(theme::canvas_style(p))
            .into()
    }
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
                    Ok(Ok(())) => String::from("stream closed"),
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
