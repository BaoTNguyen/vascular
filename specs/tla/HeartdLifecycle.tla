--------------------------- MODULE HeartdLifecycle ---------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS Keys

VARIABLES
    heartdUp,          \* BOOLEAN: whether heartd daemon is running
    activeByKey,       \* [Keys -> {"none", "running"}] in-memory daemon table
    pulseStatus,       \* [Keys -> {"none", "queued", "running", "completed"}] in Postgres
    containerState,    \* [Keys -> {"none", "running", "exited"}] in Docker
    launchCount        \* [Keys -> Nat] total containers ever started for key

vars == <<heartdUp, activeByKey, pulseStatus, containerState, launchCount>>

Init ==
    /\ heartdUp = TRUE
    /\ activeByKey = [k \in Keys |-> "none"]
    /\ pulseStatus = [k \in Keys |-> "none"]
    /\ containerState = [k \in Keys |-> "none"]
    /\ launchCount = [k \in Keys |-> 0]

\* Idempotent start_run(k): checks both activeByKey AND Postgres pulseStatus before launching.
StartRun(k) ==
    /\ heartdUp = TRUE
    /\ IF activeByKey[k] = "none" /\ pulseStatus[k] = "none"
       THEN /\ activeByKey' = [activeByKey EXCEPT ![k] = "running"]
            /\ pulseStatus' = [pulseStatus EXCEPT ![k] = "running"]
            /\ containerState' = [containerState EXCEPT ![k] = "running"]
            /\ launchCount' = [launchCount EXCEPT ![k] = @ + 1]
            /\ UNCHANGED heartdUp
       ELSE \* Idempotent no-op: returns existing run without launching a second container.
            UNCHANGED vars

\* Container finishes execution inside Docker (independent of whether heartd is up or crashed).
ContainerFinish(k) ==
    /\ containerState[k] = "running"
    /\ containerState' = [containerState EXCEPT ![k] = "exited"]
    /\ UNCHANGED <<heartdUp, activeByKey, pulseStatus, launchCount>>

\* Running heartd observes container completion, updates pulse, and removes container.
ObserveExit(k) ==
    /\ heartdUp = TRUE
    /\ activeByKey[k] = "running"
    /\ containerState[k] = "exited"
    /\ activeByKey' = [activeByKey EXCEPT ![k] = "none"]
    /\ pulseStatus' = [pulseStatus EXCEPT ![k] = "completed"]
    /\ containerState' = [containerState EXCEPT ![k] = "none"]
    /\ UNCHANGED <<heartdUp, launchCount>>

\* heartd crashes (SIGKILL): loses in-memory activeByKey; Postgres and Docker survive.
HeartdCrash ==
    /\ heartdUp = TRUE
    /\ heartdUp' = FALSE
    /\ activeByKey' = [k \in Keys |-> "none"]
    /\ UNCHANGED <<pulseStatus, containerState, launchCount>>

\* heartd restarts and reconciles Docker labels against Postgres pulse.runs BEFORE serving RPCs.
HeartdReconcile ==
    /\ heartdUp = FALSE
    /\ heartdUp' = TRUE
    /\ activeByKey' = [k \in Keys |-> IF containerState[k] = "running" THEN "running" ELSE "none"]
    /\ pulseStatus' = [k \in Keys |-> IF containerState[k] = "exited" THEN "completed" ELSE pulseStatus[k]]
    /\ containerState' = [k \in Keys |-> IF containerState[k] = "exited" THEN "none" ELSE containerState[k]]
    /\ UNCHANGED launchCount

Next ==
    \/ \E k \in Keys : StartRun(k) \/ ContainerFinish(k) \/ ObserveExit(k)
    \/ HeartdCrash
    \/ HeartdReconcile

Spec == Init /\ [][Next]_vars

\* Safety Invariant 1: No idempotency key EVER launches more than one container.
NoDoubleStart == \A k \in Keys : launchCount[k] <= 1

\* Safety Invariant 2: While heartd is up, no running container is orphaned from activeByKey or pulse.
NoOrphanRunningContainer ==
    heartdUp => \A k \in Keys :
        containerState[k] = "running" => (activeByKey[k] = "running" /\ pulseStatus[k] = "running")

\* Safety Invariant 3: Once completed in pulse, no container remains active.
CompletedHasNoContainer ==
    \A k \in Keys : pulseStatus[k] = "completed" => containerState[k] = "none"

=============================================================================
