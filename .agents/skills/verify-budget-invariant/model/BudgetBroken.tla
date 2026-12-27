-------------------------- MODULE BudgetBroken ------------------------------
EXTENDS BudgetFixed

\* Negative control: check and commit are separate, including for resumes.
VARIABLES checked, checkedCap
brokenVars == <<vars, checked, checkedCap>>
BrokenInit == Init /\ checked = {} /\ checkedCap = [id \in RunnerIds |-> 0]

Check(id, cap) ==
  /\ id \in pending \cup errored
  /\ id \notin checked
  /\ IF id \in pending THEN cap \in CapChoices ELSE cap = capOf[id]
  /\ reserved + cap <= Budget
  /\ checked' = checked \cup {id}
  /\ checkedCap' = [checkedCap EXCEPT ![id] = cap]
  /\ UNCHANGED vars

Reserve(id) ==
  /\ id \in checked
  /\ pending' = pending \ {id}
  /\ errored' = errored \ {id}
  /\ running' = running \cup {id}
  /\ capOf' = [capOf EXCEPT ![id] = checkedCap[id]]
  /\ attemptReservations' = [attemptReservations EXCEPT ![id] = 1]
  /\ liveWorkers' = [liveWorkers EXCEPT ![id] = @ + 1]
  /\ retried' = IF id \in errored THEN retried \cup {id} ELSE retried
  /\ retriedTwice' = IF id \in errored /\ id \in retried THEN retriedTwice \cup {id} ELSE retriedTwice
  /\ reserved' = SumCaps(running', capOf')
  /\ checked' = checked \ {id}
  /\ UNCHANGED <<finished, recovered, rejectedResume, checkedCap>>

BrokenReject(id) == RejectResume(id) /\ UNCHANGED <<checked, checkedCap>>
BrokenFail(id) == Fail(id) /\ UNCHANGED <<checked, checkedCap>>
BrokenFinish(id) == Finish(id) /\ UNCHANGED <<checked, checkedCap>>
BrokenOwnerDies(id) == OwnerDies(id) /\ UNCHANGED <<checked, checkedCap>>
BrokenRecover(id) == Recover(id) /\ UNCHANGED <<checked, checkedCap>>

BrokenNext ==
  \/ \E id \in RunnerIds, cap \in CapChoices : Check(id, cap)
  \/ \E id \in RunnerIds : Reserve(id)
  \/ \E id \in RunnerIds : BrokenReject(id)
  \/ \E id \in RunnerIds : BrokenFail(id)
  \/ \E id \in RunnerIds : BrokenFinish(id)
  \/ \E id \in RunnerIds : BrokenOwnerDies(id)
  \/ \E id \in RunnerIds : BrokenRecover(id)
BrokenSpec == BrokenInit /\ [][BrokenNext]_brokenVars
\* Running caps must also stay within budget when a resume has succeeded.
BudgetAfterResume == retried # {} => reserved <= Budget
=============================================================================
