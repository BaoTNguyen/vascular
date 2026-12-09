use crate::models::{FleetSnapshot, GoalRow, QueuedTurn, RunDetail, RunRow};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Lens {
    Constellation,
    Ladder,
    Stage,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FleetFilter {
    All,
    NeedsMe,
}

/// Pure Elm-style application state for the 3-Lens Vascular Management Dashboard.
/// Implements Lapis Studio's **pointer-freeze invariant**: incoming SSE snapshots
/// are buffered while the user hovers or focuses an interactive card and flushed
/// atomically once the pointer leaves, so controls never jump mid-click.
#[derive(Clone, Debug)]
pub struct DashboardState {
    pub project: String,
    pub plexus_url: String,
    pub lens: Lens,
    pub filter: FleetFilter,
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
        self.pointer_frozen = false;
        if let Some(buffered) = self.pending_snapshot.take() {
            self.snapshot = buffered;
        }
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
                FleetFilter::NeedsMe => {
                    matches!(r.status.as_str(), "failed" | "timeout" | "crashed")
                        || r.writer_owner.as_deref() == Some("rex")
                }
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
