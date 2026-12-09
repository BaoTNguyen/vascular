use crate::models::{FleetSnapshot, GoalRow, QueuedTurn, RunDetail, RunRow};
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
        self.snapshot = incoming;
        self.pending_snapshot = None;
        self.last_error = None;
    }

    pub fn set_pointer_frozen(&mut self, frozen: bool) {
        self.pointer_frozen = frozen;
        if !frozen && let Some(buffered) = self.pending_snapshot.take() {
            self.snapshot = buffered;
        }
    }

    pub fn select_run(&mut self, run_id: String, lens: Lens) {
        self.selected_run_id = Some(run_id);
        self.lens = lens;
        self.drawer_open = true;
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
        self.drawer_open = false;
        self.lens = Lens::Constellation;
    }

    pub fn filtered_goals(&self) -> Vec<&GoalRow> {
        self.snapshot
            .goals
            .iter()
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
            .filter(|r| match self.filter {
                FleetFilter::All => true,
                FleetFilter::NeedsMe => is_needs_you_run(r),
            })
            .collect()
    }

    /// Goals waiting for operator approval on the inline Plan Card.
    pub fn needs_you_goals(&self) -> Vec<&GoalRow> {
        self.snapshot
            .goals
            .iter()
            .filter(|g| g.status == "awaiting_approval")
            .collect()
    }

    /// Runs that failed, timed out, crashed, or are actively locked in Rex.
    pub fn needs_you_runs(&self) -> Vec<&RunRow> {
        self.snapshot
            .runs
            .iter()
            .filter(|r| is_needs_you_run(r))
            .collect()
    }

    /// Active background runs flowing smoothly.
    pub fn working_runs(&self) -> Vec<&RunRow> {
        self.snapshot
            .runs
            .iter()
            .filter(|r| {
                !is_needs_you_run(r)
                    && matches!(
                        r.status.as_str(),
                        "running" | "queued" | "starting" | "pending" | "active"
                    )
            })
            .collect()
    }

    /// Finished/landed runs tucked into the collapsible `Landed Today` section.
    pub fn landed_runs(&self) -> Vec<&RunRow> {
        self.snapshot
            .runs
            .iter()
            .filter(|r| {
                !is_needs_you_run(r)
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

    pub fn has_paused_queue(&self) -> bool {
        self.run_queue.iter().any(|q| q.status == "paused")
    }
}

fn is_needs_you_run(r: &RunRow) -> bool {
    matches!(r.status.as_str(), "failed" | "timeout" | "crashed")
        || r.writer_owner.as_deref() == Some("rex")
}
