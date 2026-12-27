-------------------------- MODULE BudgetFixed -------------------------------
EXTENDS Integers, FiniteSets, TLC

CONSTANT Budget, RunnerIds, CapChoices
VARIABLES pending, running, errored, finished, capOf, attemptReservations,
          liveWorkers, recovered, retried, retriedTwice, rejectedResume, reserved
vars == <<pending, running, errored, finished, capOf, attemptReservations,
          liveWorkers, recovered, retried, retriedTwice, rejectedResume, reserved>>

RECURSIVE SumCaps(_, _)
SumCaps(ids, caps) ==
  IF ids = {} THEN 0
  ELSE LET id == CHOOSE x \in ids : TRUE
       IN caps[id] + SumCaps(ids \ {id}, caps)

Init ==
  /\ pending = RunnerIds
  /\ running = {}
  /\ errored = {}
  /\ finished = {}
  /\ capOf = [id \in RunnerIds |-> 0]
  /\ attemptReservations = [id \in RunnerIds |-> 0]
  /\ liveWorkers = [id \in RunnerIds |-> 0]
  /\ recovered = {}
  /\ retried = {}
  /\ retriedTwice = {}
  /\ rejectedResume = {}
  /\ reserved = 0

\* Target: check status and budget and reserve in one immediate transaction.
\* Initial launch and resume: legal-council/src/services/run-launch.ts:149-215.
Launch(id, cap) ==
  /\ id \in pending                 \* run-launch.ts:159-167
  /\ cap \in CapChoices              \* finite abstraction of valid caps
  /\ reserved + cap <= Budget       \* run-launch.ts:185,200-215
  /\ pending' = pending \ {id}
  /\ running' = running \cup {id}
  /\ capOf' = [capOf EXCEPT ![id] = cap]
  /\ attemptReservations' = [attemptReservations EXCEPT ![id] = @ + 1]
  /\ liveWorkers' = [liveWorkers EXCEPT ![id] = @ + 1]
  /\ reserved' = SumCaps(running', capOf')
  /\ UNCHANGED <<errored, finished, recovered, retried, retriedTwice, rejectedResume>>

\* A new attempt starts only after error and reserves the entire stored cap, not remaining spend.
Resume(id) ==
  /\ id \in errored                 \* run-launch.ts:159-167
  /\ reserved + capOf[id] <= Budget \* run-launch.ts:170,185,200-215
  /\ errored' = errored \ {id}
  /\ running' = running \cup {id}
  /\ attemptReservations' = [attemptReservations EXCEPT ![id] = 1]
  /\ liveWorkers' = [liveWorkers EXCEPT ![id] = @ + 1]
  /\ retried' = retried \cup {id}
  /\ retriedTwice' = IF id \in retried THEN retriedTwice \cup {id} ELSE retriedTwice
  /\ reserved' = SumCaps(running', capOf)
  /\ UNCHANGED <<pending, finished, capOf, recovered, rejectedResume>>

\* Observes a budget_exceeded response without changing reservation or status.
RejectResume(id) ==
  /\ id \in errored                 \* run-launch.ts:159-167
  /\ reserved + capOf[id] > Budget  \* run-launch.ts:185,200-215
  /\ rejectedResume' = rejectedResume \cup {id}
  /\ UNCHANGED <<pending, running, errored, finished, capOf, attemptReservations,
                  liveWorkers, recovered, retried, retriedTwice, reserved>>

\* An ordinary error or completion ends the old execution before it releases the cap.
\* This is an execution-lease assumption, not a proof about unfenced workers.
Fail(id) ==
  /\ id \in running
  /\ liveWorkers[id] > 0
  /\ running' = running \ {id}
  /\ errored' = errored \cup {id}
  /\ liveWorkers' = [liveWorkers EXCEPT ![id] = 0]
  /\ reserved' = SumCaps(running', capOf)
  /\ UNCHANGED <<pending, finished, capOf, attemptReservations, recovered, retried, retriedTwice, rejectedResume>>

Finish(id) ==
  /\ id \in running
  /\ liveWorkers[id] > 0
  /\ running' = running \ {id}
  /\ finished' = finished \cup {id}
  /\ liveWorkers' = [liveWorkers EXCEPT ![id] = 0]
  /\ reserved' = SumCaps(running', capOf)
  /\ UNCHANGED <<pending, errored, capOf, attemptReservations, recovered, retried, retriedTwice, rejectedResume>>

\* A dead owner stops executing, but its cap stays reserved until recovery.
OwnerDies(id) ==
  /\ id \in running
  /\ liveWorkers[id] > 0
  /\ liveWorkers' = [liveWorkers EXCEPT ![id] = 0]
  /\ UNCHANGED <<pending, running, errored, finished, capOf, attemptReservations,
                  recovered, retried, retriedTwice, rejectedResume, reserved>>

\* Target conservative recovery: never release merely because a live owner is stale.
\* run-recovery.ts:30-37 checks the PID; db/run-recovery.ts:20-38 conditionally writes.
Recover(id) ==
  /\ id \in running
  /\ liveWorkers[id] = 0
  /\ running' = running \ {id}
  /\ errored' = errored \cup {id}
  /\ recovered' = recovered \cup {id}
  /\ reserved' = SumCaps(running', capOf)
  /\ UNCHANGED <<pending, finished, capOf, attemptReservations, liveWorkers,
                  retried, retriedTwice, rejectedResume>>

Next ==
  \/ \E id \in RunnerIds, cap \in CapChoices : Launch(id, cap)
  \/ \E id \in RunnerIds : Resume(id)
  \/ \E id \in RunnerIds : RejectResume(id)
  \/ \E id \in RunnerIds : Fail(id)
  \/ \E id \in RunnerIds : Finish(id)
  \/ \E id \in RunnerIds : OwnerDies(id)
  \/ \E id \in RunnerIds : Recover(id)
Spec == Init /\ [][Next]_vars

\* Running caps never exceed the global budget.
Invariant == reserved <= Budget
\* Each attempt is reserved at most once, including after a retry.
AtMostOneReservationPerAttempt == \A id \in RunnerIds : attemptReservations[id] <= 1
\* The recorded total equals the sum of top-level running caps.
ReservedMatchesActiveRuns == reserved = SumCaps(running, capOf)
\* Each id has exactly one status and a launched id retains a valid full cap.
StatusAndCapConsistency ==
  /\ pending \cup running \cup errored \cup finished = RunnerIds
  /\ \A id \in RunnerIds :
       /\ Cardinality({s \in {pending, running, errored, finished} : id \in s}) = 1
       /\ IF id \in pending THEN capOf[id] = 0 ELSE capOf[id] \in CapChoices
       /\ IF id \in pending THEN attemptReservations[id] = 0 ELSE attemptReservations[id] >= 1
\* No live worker outlives its reservation; no id has concurrent workers.
LiveWorkerHasReservation == \A id \in RunnerIds : liveWorkers[id] > 0 => id \in running
AtMostOneLiveWorker == \A id \in RunnerIds : liveWorkers[id] <= 1
\* Goal: a retry can reach running after an error (expected to fail).
NeverResumed == retried = {}
\* Goal: the same id can resume after two distinct errors (expected to fail).
NeverResumedTwice == retriedTwice = {}
\* Goal: a dead owner can be recovered (expected to fail).
NeverRecovered == recovered = {}
\* Goal: an over-budget retry can be rejected (expected to fail).
NeverRejectedResume == rejectedResume = {}
=============================================================================
