------------------------ MODULE BudgetDisabled -----------------------------
EXTENDS BudgetFixed

\* Resume is refused before reservation and provider access by run-launch.ts
\* validateLaunch and reserveAndCreateChildren, and by the engine run guard.
\* A refusal is a stuttering step: no status, reservation or worker changes.
\* Ordinary release and recovery retain BudgetFixed's live-worker assumptions.
DisabledNext ==
  \/ \E id \in RunnerIds, cap \in CapChoices : Launch(id, cap)
  \/ \E id \in RunnerIds : Fail(id)
  \/ \E id \in RunnerIds : Finish(id)
  \/ \E id \in RunnerIds : OwnerDies(id)
  \/ \E id \in RunnerIds : Recover(id)
DisabledSpec == Init /\ [][DisabledNext]_vars
=============================================================================
