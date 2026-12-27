---------------------- MODULE BudgetNoPendingGuard -----------------------
EXTENDS BudgetFixed

\* Negative control: omit the status guard for a second reservation of a running id.
\* The cap remains unchanged, so the SQL-style running-cap sum hides the extra launch.
\* The bound of 2 is only a finite witness bound, not an application guard.
Duplicate(id) ==
  /\ id \in running
  /\ attemptReservations[id] < 2
  /\ reserved + capOf[id] <= Budget
  /\ attemptReservations' = [attemptReservations EXCEPT ![id] = @ + 1]
  /\ liveWorkers' = [liveWorkers EXCEPT ![id] = @ + 1]
  /\ UNCHANGED <<pending, running, errored, finished, capOf, recovered, retried, retriedTwice,
                  rejectedResume, reserved>>

DuplicateNext == Next \/ \E id \in RunnerIds : Duplicate(id)
DuplicateSpec == Init /\ [][DuplicateNext]_vars
\* A second reservation must also be impossible in an attempt started by resume.
NoDuplicateAfterResume == \A id \in retried : attemptReservations[id] <= 1
=============================================================================
