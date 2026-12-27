-------------------------- MODULE BudgetStaleRecovery -----------------------
EXTENDS BudgetFixed

\* Negative control: a stale heartbeat releases a live owner's reservation.
\* Limit this faulty action to one live worker per id so the graph remains finite;
\* this bound is not an application guard. The live worker keeps executing.
StaleRecovery(id) ==
  /\ id \in running
  /\ liveWorkers[id] = 1
  /\ running' = running \ {id}
  /\ errored' = errored \cup {id}
  /\ recovered' = recovered \cup {id}
  /\ reserved' = SumCaps(running', capOf)
  /\ UNCHANGED <<pending, finished, capOf, attemptReservations, liveWorkers,
                  retried, retriedTwice, rejectedResume>>
StaleNext == Next \/ \E id \in RunnerIds : StaleRecovery(id)
StaleSpec == Init /\ [][StaleNext]_vars
=============================================================================
