use std::collections::BTreeSet;

use crate::models::{
    FleetSnapshot, GoalRow, QueuedTurn, RunDetail, RunDiffReply, RunRow, RunTraceReply,
};
use crate::theme::ThemeSchedule;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Lens {
    Constellation,
    Ladder,
    Stage,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DrawerTab {
    Stage,
    Diff,
    Chat,
    Health,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FleetFilter {
    All,
    NeedsMe,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum LabSubTab {
    Experiments,
    Checkpoints,
    Calibration,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TaskRightTab {
    Logs,
    Diff,
    FlameGraph,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum LogFilter {
    All,
    Model,
    Tool,
    Issues,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SteerMode {
    Guide,
    Rethink,
}

/// Pure Elm-style application state for the Vascular Management Dashboard.
/// Implements Lapis Studio's **pointer-freeze invariant**: incoming SSE snapshots
/// are buffered while the user hovers the left rail and flushed atomically once
/// the pointer leaves, so controls never jump mid-click.
#[derive(Clone, Debug)]
pub struct DashboardState {
    pub project: String,
    pub plexus_url: String,
    pub lens: Lens,
    pub filter: FleetFilter,
    pub theme_schedule: ThemeSchedule,
    pub rail_collapsed: bool,
    pub show_chief: bool,
    pub show_ops: bool,
    pub show_lab: bool,
    pub swap_split: bool,
    pub lab_tab: LabSubTab,
    pub kpi_cost_expanded: bool,
    pub kpi_tokens_expanded: bool,
    pub kpi_success_expanded: bool,
    pub health_table_expanded: bool,
    pub expanded_milestones: BTreeSet<String>,
    pub drawer_open: bool,
    pub drawer_tab: DrawerTab,
    pub landed_expanded: bool,
    pub sse_connected: bool,
    pub chief_open: bool,
    pub briefing_open: bool,
    pub show_code_diffs: bool,
    pub show_tool_details: bool,
    pub pointer_frozen: bool,
    pub snapshot: FleetSnapshot,
    pub pending_snapshot: Option<FleetSnapshot>,
    pub selected_run_id: Option<String>,
    pub run_detail: Option<RunDetail>,
    pub run_queue: Vec<QueuedTurn>,
    pub run_diff: RunDiffReply,
    pub run_trace: RunTraceReply,
    pub selected_span_idx: Option<usize>,
    pub task_right_tab: TaskRightTab,
    pub log_filter: LogFilter,
    pub expanded_log_idx: Option<usize>,
    pub diff_file_idx: usize,
    pub diff_full_context: bool,
    pub steer_mode: SteerMode,
    pub selected_editor_id: String,
    pub connect_repo_open: bool,
    pub connect_repo_path: String,
    pub connect_repo_name: String,
    pub chief_input: String,
    pub composer_input: String,
    pub status_banner: Option<String>,
    pub last_error: Option<String>,
}

impl DashboardState {
    pub fn new(plexus_url: impl Into<String>, project: impl Into<String>) -> Self {
        Self {
            project: project.into(),
            plexus_url: plexus_url.into(),
            lens: Lens::Constellation,
            filter: FleetFilter::All,
            theme_schedule: ThemeSchedule::from_local_clock(),
            rail_collapsed: false,
            show_chief: true,
            show_ops: false,
            show_lab: false,
            swap_split: false,
            lab_tab: LabSubTab::Experiments,
            kpi_cost_expanded: false,
            kpi_tokens_expanded: false,
            kpi_success_expanded: false,
            health_table_expanded: false,
            expanded_milestones: BTreeSet::new(),
            drawer_open: false,
            drawer_tab: DrawerTab::Stage,
            landed_expanded: false,
            sse_connected: false,
            chief_open: true,
            briefing_open: false,
            show_code_diffs: false,
            show_tool_details: false,
            pointer_frozen: false,
            snapshot: FleetSnapshot::default(),
            pending_snapshot: None,
            selected_run_id: None,
            run_detail: None,
            run_queue: Vec::new(),
            run_diff: RunDiffReply::default(),
            run_trace: RunTraceReply::default(),
            selected_span_idx: None,
            task_right_tab: TaskRightTab::Logs,
            log_filter: LogFilter::All,
            expanded_log_idx: None,
            diff_file_idx: 0,
            diff_full_context: false,
            steer_mode: SteerMode::Guide,
            selected_editor_id: String::from("codium"),
            connect_repo_open: false,
            connect_repo_path: String::new(),
            connect_repo_name: String::new(),
            chief_input: String::new(),
            composer_input: String::new(),
            status_banner: None,
            last_error: None,
        }
    }

    pub fn apply_snapshot(&mut self, incoming: FleetSnapshot) {
        if self.pointer_frozen {
            self.pending_snapshot = Some(incoming);
            return;
        }
        self.sync_default_editor(&incoming);
        self.snapshot = incoming;
        self.pending_snapshot = None;
        self.last_error = None;
    }

    fn sync_default_editor(&mut self, incoming: &FleetSnapshot) {
        if incoming.editors.is_empty() {
            return;
        }
        let current_valid = incoming
            .editors
            .iter()
            .any(|e| e.id == self.selected_editor_id && e.available);
        if !current_valid && let Some(first) = incoming.editors.iter().find(|e| e.available) {
            self.selected_editor_id = first.id.clone();
        }
    }

    pub fn set_pointer_frozen(&mut self, frozen: bool) {
        self.pointer_frozen = frozen;
        if !frozen && let Some(buffered) = self.pending_snapshot.take() {
            self.sync_default_editor(&buffered);
            self.snapshot = buffered;
        }
    }

    pub fn toggle_chief(&mut self) {
        if self.selected_run_id.is_some() || self.show_lab {
            self.selected_run_id = None;
            self.show_lab = false;
            self.show_chief = true;
            self.show_ops = false;
            return;
        }
        if self.show_chief && !self.show_ops {
            return;
        }
        self.show_chief = !self.show_chief;
    }

    pub fn toggle_ops(&mut self) {
        if self.selected_run_id.is_some() || self.show_lab {
            self.selected_run_id = None;
            self.show_lab = false;
            self.show_chief = false;
            self.show_ops = true;
            return;
        }
        if self.show_ops && !self.show_chief {
            return;
        }
        self.show_ops = !self.show_ops;
    }

    pub fn toggle_lab(&mut self) {
        self.selected_run_id = None;
        self.show_lab = !self.show_lab;
    }

    pub fn select_run(&mut self, run_id: String, lens: Lens) {
        self.selected_run_id = Some(run_id);
        self.show_lab = false;
        self.lens = lens;
        self.drawer_open = true;
        self.task_right_tab = TaskRightTab::Logs;
        self.expanded_log_idx = None;
        self.selected_span_idx = None;
        self.diff_file_idx = 0;
        self.diff_full_context = false;
        self.drawer_tab = match lens {
            Lens::Ladder => DrawerTab::Chat,
            Lens::Stage | Lens::Constellation => DrawerTab::Stage,
        };
        self.pointer_frozen = false;
        if let Some(buffered) = self.pending_snapshot.take() {
            self.snapshot = buffered;
        }
    }

    pub fn focus_chief_home(&mut self) {
        self.selected_run_id = None;
        self.show_lab = false;
        self.drawer_open = false;
        self.lens = Lens::Constellation;
    }

    pub fn project_matches(&self, project: &str) -> bool {
        self.project == "all" || self.project == project
    }

    pub fn filtered_goals(&self) -> Vec<&GoalRow> {
        self.snapshot
            .goals
            .iter()
            .filter(|g| self.project_matches(&g.project))
            .filter(|g| match self.filter {
                FleetFilter::All => true,
                FleetFilter::NeedsMe => g.status == "awaiting_approval",
            })
            .collect()
    }

    pub fn filtered_runs(&self) -> Vec<&RunRow> {
        self.snapshot
            .runs
            .iter()
            .filter(|r| self.project_matches(&r.project))
            .filter(|r| match self.filter {
                FleetFilter::All => true,
                FleetFilter::NeedsMe => is_needs_you_run(r),
            })
            .collect()
    }

    pub fn needs_you_goals(&self) -> Vec<&GoalRow> {
        self.snapshot
            .goals
            .iter()
            .filter(|g| self.project_matches(&g.project) && g.status == "awaiting_approval")
            .collect()
    }

    pub fn needs_you_runs(&self) -> Vec<&RunRow> {
        self.snapshot
            .runs
            .iter()
            .filter(|r| self.project_matches(&r.project) && is_needs_you_run(r))
            .collect()
    }

    pub fn working_runs(&self) -> Vec<&RunRow> {
        self.snapshot
            .runs
            .iter()
            .filter(|r| {
                self.project_matches(&r.project)
                    && !is_needs_you_run(r)
                    && matches!(
                        r.status.as_str(),
                        "running" | "queued" | "starting" | "pending" | "active"
                    )
            })
            .collect()
    }

    pub fn landed_runs(&self) -> Vec<&RunRow> {
        self.snapshot
            .runs
            .iter()
            .filter(|r| {
                self.project_matches(&r.project)
                    && !is_needs_you_run(r)
                    && !matches!(
                        r.status.as_str(),
                        "running" | "queued" | "starting" | "pending" | "active"
                    )
            })
            .collect()
    }

    pub fn is_selected_locked_in_rex(&self) -> bool {
        self.run_detail
            .as_ref()
            .and_then(|d| d.run.writer_owner.as_deref())
            == Some("rex")
    }

    pub fn is_selected_locked_in_editor(&self) -> bool {
        self.run_detail
            .as_ref()
            .and_then(|d| d.run.writer_owner.as_deref())
            .is_some_and(|o| o.starts_with("editor:"))
    }

    pub fn has_paused_queue(&self) -> bool {
        self.run_queue.iter().any(|q| q.status == "paused")
    }
}

fn is_needs_you_run(r: &RunRow) -> bool {
    matches!(
        r.status.as_str(),
        "failed" | "timeout" | "crashed" | "review" | "ready_for_review"
    ) || r.writer_owner.is_some()
}
