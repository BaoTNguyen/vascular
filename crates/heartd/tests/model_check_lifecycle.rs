use std::collections::{HashSet, VecDeque};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum PulseState {
    None,
    Running,
    Completed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum CtrState {
    None,
    Running,
    Exited,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct ModelState {
    heartd_up: bool,
    active: [bool; 2],
    pulse: [PulseState; 2],
    container: [CtrState; 2],
    launches: [u8; 2],
}

fn check_invariants(s: &ModelState) {
    // NoDoubleStart: no idempotency key ever launches more than one container.
    for k in 0..2 {
        assert!(
            s.launches[k] <= 1,
            "NoDoubleStart violated for key {k} in state {s:?}"
        );
    }
    // NoOrphanRunningContainer: when heartd is up, every running container is tracked in active + pulse.
    if s.heartd_up {
        for k in 0..2 {
            if s.container[k] == CtrState::Running {
                assert!(
                    s.active[k] && s.pulse[k] == PulseState::Running,
                    "NoOrphanRunningContainer violated for key {k} in state {s:?}"
                );
            }
        }
    }
    // CompletedHasNoContainer: once marked completed in pulse, container is removed.
    for k in 0..2 {
        if s.pulse[k] == PulseState::Completed {
            assert_eq!(
                s.container[k],
                CtrState::None,
                "CompletedHasNoContainer violated for key {k} in state {s:?}"
            );
        }
    }
}

fn next_states(s: &ModelState) -> Vec<ModelState> {
    let mut out = Vec::new();
    for k in 0..2 {
        // StartRun(k)
        if s.heartd_up && !s.active[k] && s.pulse[k] == PulseState::None {
            let mut n = *s;
            n.active[k] = true;
            n.pulse[k] = PulseState::Running;
            n.container[k] = CtrState::Running;
            n.launches[k] += 1;
            out.push(n);
        }
        // ContainerFinish(k)
        if s.container[k] == CtrState::Running {
            let mut n = *s;
            n.container[k] = CtrState::Exited;
            out.push(n);
        }
        // ObserveExit(k)
        if s.heartd_up && s.active[k] && s.container[k] == CtrState::Exited {
            let mut n = *s;
            n.active[k] = false;
            n.pulse[k] = PulseState::Completed;
            n.container[k] = CtrState::None;
            out.push(n);
        }
    }
    // HeartdCrash
    if s.heartd_up {
        let mut n = *s;
        n.heartd_up = false;
        n.active = [false; 2];
        out.push(n);
    } else {
        // HeartdReconcile
        let mut n = *s;
        n.heartd_up = true;
        for k in 0..2 {
            n.active[k] = n.container[k] == CtrState::Running;
            if n.container[k] == CtrState::Exited {
                n.pulse[k] = PulseState::Completed;
                n.container[k] = CtrState::None;
            }
        }
        out.push(n);
    }
    out
}

/// Exhaustively verifies the exact state machine in `specs/tla/HeartdLifecycle.tla`
/// across all reachable states for 2 concurrent idempotency keys and arbitrary daemon crashes.
#[test]
fn stage4_1_tla_heartd_lifecycle_model_has_no_double_start_or_orphans() {
    let init = ModelState {
        heartd_up: true,
        active: [false; 2],
        pulse: [PulseState::None; 2],
        container: [CtrState::None; 2],
        launches: [0; 2],
    };
    let mut visited = HashSet::new();
    let mut queue = VecDeque::new();
    visited.insert(init);
    queue.push_back(init);

    while let Some(state) = queue.pop_front() {
        check_invariants(&state);
        for next in next_states(&state) {
            if visited.insert(next) {
                queue.push_back(next);
            }
        }
    }

    assert!(
        visited.len() > 20,
        "expected non-trivial reachable state space, explored {}",
        visited.len()
    );
}
