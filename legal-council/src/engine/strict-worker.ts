import { randomUUID } from 'node:crypto';
import type {
  ChildCheckpoint,
  ChildStatus,
  Lease,
  LoadedRun,
  OpenTurn,
  RunSnapshot,
} from '../types/run-store.js';
import {
  validWorkerContext,
  StrictRequestUnpriced,
  UndrainedTransport,
  type StrictWorkerIdentity,
  type StrictWorkerOptions,
  type StrictTransportResult,
  type StrictWorkerResult,
} from './strict-worker-contract.js';
export type {
  StrictWorkerOptions,
  StrictWorkerResult,
  StrictTransportResult,
  StrictTrustedService,
} from './strict-worker-contract.js';
import { PricingDayChanged } from '../types/pricing-day.js';
import { advanceTurn, completeTurn, turnKey, type MachineState } from './state-machine.js';
import { resolveTurn } from './turn-resolution.js';
import type { AgentProvider } from './providers/types.js';
import { strictCostComplete, strictCostRecord } from './strict-worker-cost.js';
import {
  openStrictTurn,
  prepareStrictFinish,
  priorActsForStrictTurn,
} from './strict-worker-turn.js';
import {
  CapRefused,
  acceptStrictDispatch,
  callStrictWorkerRequest,
  prepareStrictWorkerRequest,
  withPricingDayRetry,
} from './strict-worker-prepared.js';
import {
  bindWorkerTransport,
  checkDispatchAllowed,
  checkWorkerView,
  handshakeWorker,
  signalWorkerDrain,
  workerFailure,
  workerStatus,
} from './strict-worker-preflight.js';
import {
  Failure,
  STRICT_TURN_LIMIT,
  CleanCheckpointInterruption,
  check,
  freeze,
  ensureUnambiguous,
  activeWorkerRoots,
  strictWorkerWrite,
  toMachine,
  save,
} from './strict-worker-state.js';

export const STRICT_ENGINE_REVISION = 'strict-worker-v1';
export async function runStrictWorker(options: StrictWorkerOptions): Promise<StrictWorkerResult> {
  if (!validWorkerContext(options))
    return { status: 'error', reason: 'Invalid worker lease or execution context' };
  const guardKey = JSON.stringify([options.executionScope ?? null, options.lease.rootId]);
  if (activeWorkerRoots.has(guardKey)) return { status: 'error', reason: 'Worker already active' };

  activeWorkerRoots.add(guardKey);
  let worker: Worker | undefined;
  let retainGuard = false;
  try {
    worker = new Worker(options);
    return await worker.run();
  } catch (error) {
    const failure = workerFailure(error, worker?.hasOutstanding() === true, () =>
      worker?.confirmInterruption(),
    );
    retainGuard = failure.retainGuard;
    return failure.result;
  } finally {
    if (!retainGuard) activeWorkerRoots.delete(guardKey);
  }
}
class Worker {
  private readonly lease: Lease;
  private owner: StrictWorkerIdentity;
  private snapshot!: RunSnapshot;
  private fingerprint = '';
  private transport!: ReturnType<StrictWorkerOptions['trusted']['bind']>;
  private cp!: ChildCheckpoint;
  private state!: MachineState;
  private outstanding = false;
  private checkpointInterruption = false;
  private capRefused = false;
  private unpricedStop: string | undefined;
  hasOutstanding(): boolean {
    return this.outstanding;
  }
  confirmInterruption(): void {
    signalWorkerDrain(this.options, this.owner, this.lease);
  }
  constructor(private readonly options: StrictWorkerOptions) {
    this.lease = structuredClone(options.lease);
    this.owner = Object.freeze(structuredClone(options.owner));
  }
  private load(): LoadedRun {
    try {
      const view = this.options.store.load(this.lease.rootId);
      check(view, 'Run not found');
      return structuredClone(view);
    } catch (error) {
      if (error instanceof Failure) throw error;
      throw new Failure('uncertain', 'Store read outcome unknown');
    }
  }
  private mutate<T>(operation: () => T): T {
    try {
      return operation();
    } catch (error) {
      // The store rolled this dispatch back before recording it.
      if (error instanceof PricingDayChanged) throw error;
      throw new Failure('uncertain', 'Store mutation outcome unknown');
    }
  }
  private write() {
    return strictWorkerWrite(this.lease, this.cp);
  }
  private preflight(): LoadedRun {
    try {
      this.options.writes.verifyLease(this.owner, this.lease);
    } catch {
      throw new Failure('uncertain', 'Worker lease verification failed');
    }
    this.owner = handshakeWorker(this.options, this.owner, this.lease);
    const view = this.load();
    const snapshot = view.snapshot;
    checkWorkerView(view, this.lease, STRICT_ENGINE_REVISION);
    // Trusted validation must include semantic replay and atomic actor/cost/transcript correspondence.
    freeze(view);
    freeze(this.lease);
    try {
      if (this.options.trusted.validate(view, this.lease) !== true)
        throw new Error('Validation did not confirm');
    } catch {
      throw new Failure('error', 'Snapshot or checkpoint validation failed');
    }
    ensureUnambiguous(view);
    this.snapshot = snapshot;
    this.fingerprint = JSON.stringify(snapshot);
    check(
      view.capRefused === undefined || typeof view.capRefused === 'boolean',
      'Invalid cap refusal evidence',
    );
    this.capRefused = view.capRefused === true;
    if (!this.capRefused && view.children.some((child) => !child.terminal))
      this.transport = bindWorkerTransport(this.options, snapshot);
    return view;
  }
  private stopReason(): 'stopped' | 'stopped_at_cap' | null {
    const latest = this.load();
    check(
      JSON.stringify(latest.snapshot) === this.fingerprint &&
        Number.isFinite(latest.recordedSpendUsd) &&
        latest.recordedSpendUsd >= 0,
      'Inconsistent store view',
    );
    ensureUnambiguous(latest);
    if (this.capRefused) return 'stopped_at_cap';
    if (
      this.snapshot.root.cost_cap_usd > 0 &&
      latest.recordedSpendUsd >= this.snapshot.root.cost_cap_usd
    )
      return 'stopped_at_cap';
    return this.options.signal?.aborted || this.options.stopRequested?.() ? 'stopped' : null;
  }
  private finish(status: ChildStatus): void {
    const { machine, terminal } = prepareStrictFinish(this.state, this.cp, status);
    this.cp = this.mutate(() =>
      this.options.writes.finishChild(this.owner, this.write(), machine, terminal),
    );
  }
  private select(): void {
    const reason = this.stopReason();
    // Completion wins over stop/cap at the exact end of the procedure.
    const probe = structuredClone(this.state);
    const next = advanceTurn(probe);
    if (!next) {
      Object.assign(this.state, probe);
      this.finish('completed');
      return;
    }
    if (reason) {
      this.finish(reason);
      return;
    }
    if (this.checkpointInterruption) throw new CleanCheckpointInterruption();
    check(this.cp.machine.turnsTaken < STRICT_TURN_LIMIT, 'Turn limit exceeded');
    Object.assign(this.state, probe);
    const turn = openStrictTurn(next, () => this.cp.machine.turnsTaken + 1);
    const machine = save(this.state, turn.ordinal);
    this.cp = this.mutate(() =>
      this.options.writes.openTurn(this.owner, this.write(), machine, turn),
    );
  }
  private acceptDispatch(
    dispatched: ReturnType<StrictWorkerOptions['writes']['dispatchActor']>,
  ): void {
    try {
      this.cp = acceptStrictDispatch(this.cp, dispatched);
      this.outstanding = true;
    } catch (error) {
      if (error instanceof CapRefused) [this.cp, this.capRefused] = [error.checkpoint, true];
      throw error;
    }
  }
  private async resolveActor(turn: OpenTurn, i: number): Promise<void> {
    let callId: string | null = null;
    let raw: StrictTransportResult | undefined;
    let failedCall: unknown;
    const provider: AgentProvider = {
      getName: () => this.snapshot.provider.provider,
      close: () => {},
      callAgent: async (params) => {
        check(callId === null, 'Multiple provider calls forbidden');
        checkDispatchAllowed(this.options, this.lease);
        const prepared = withPricingDayRetry(() => {
          const request = prepareStrictWorkerRequest(
            this.transport,
            this.options.boundedDispatch,
            params,
          );
          const id = randomUUID();
          this.acceptDispatch(
            this.mutate(() =>
              this.options.writes.dispatchActor(this.owner, this.write(), i, id, request.bound),
            ),
          );
          callId = id;
          return request.prepared;
        });
        try {
          raw = await callStrictWorkerRequest(this.transport, prepared, params);
          return raw;
        } catch (error) {
          failedCall = error;
          throw error;
        }
      },
    };
    let resolution: Awaited<ReturnType<typeof resolveTurn>>;
    try {
      resolution = await this.resolve(turn, i, provider);
      check(
        typeof resolution.content === 'string' && typeof resolution.isAiGenerated === 'boolean',
        'Invalid provider result',
      );
    } catch (error) {
      return this.actorFailure(error, i, callId, raw ?? failedCall);
    }
    check(callId !== null && raw, 'Provider was not called');
    this.commitActor(i, callId, raw, resolution);
  }
  /** Settles a failed actor: a cap or unpriced stop, an error, or a recorded uncertain call. */
  private actorFailure(error: unknown, i: number, callId: string | null, evidence: unknown): void {
    if (error instanceof UndrainedTransport) throw error;
    if (error instanceof CapRefused) return this.finish('stopped_at_cap');
    if (error instanceof Failure && callId !== null && !this.outstanding) throw error;
    if (error instanceof Failure && error.kind === 'uncertain') throw error;
    // Nothing was sent: only an unpriceable request stops cleanly; other failures are errors.
    if (callId === null && !(error instanceof StrictRequestUnpriced)) throw error;
    if (callId === null) {
      this.unpricedStop = (error as Error).message;
      return this.finish('stopped');
    }
    this.mutate(() =>
      this.options.writes.actorFailed(
        this.owner,
        this.write(),
        i,
        callId,
        'Provider or resolution failed; outcome uncertain',
        strictCostRecord(this.snapshot, this.cp.childId, callId, evidence),
      ),
    );
    throw new Failure('uncertain', 'Provider call outcome uncertain');
  }
  private resolve(turn: OpenTurn, i: number, provider: AgentProvider) {
    const child = this.snapshot.children.find((c) => c.id === this.cp.childId)!;
    const phase = this.snapshot.procedure.phases[this.state.position.phaseIndex];
    return resolveTurn({
      procedure: this.snapshot.procedure,
      profile: child.profile,
      axes: child.axes,
      dossier: this.snapshot.dossier,
      statePosition: this.state.position,
      turn: { ...turn.turn, actor: turn.actors[i].actorId },
      priorActs: priorActsForStrictTurn(this.options.store, this.state, this.cp.childId, turn),
      turnRoundInfo: turn.roundIndex === null ? undefined : phase.rounds?.[turn.roundIndex],
      provider,
    });
  }
  private commitActor(
    i: number,
    callId: string,
    raw: StrictTransportResult,
    resolution: Awaited<ReturnType<typeof resolveTurn>>,
  ): void {
    const cost = strictCostRecord(this.snapshot, this.cp.childId, callId, raw);
    const complete = strictCostComplete(raw, cost);
    const committed = this.mutate(() =>
      this.options.writes.actorSucceeded(
        this.owner,
        this.write(),
        i,
        callId,
        {
          content: resolution.content,
          actType: resolution.actType,
          isAiGenerated: resolution.isAiGenerated,
        },
        cost,
        complete,
      ),
    );
    this.cp = committed.checkpoint;
    this.outstanding = false;
    try {
      this.options.onActorCommitted?.({
        childId: this.cp.childId,
        cost,
        transcript: committed.transcript,
      });
    } catch {
      /* observers cannot affect committed work */
    }
    if (!complete) throw new Failure('uncertain', 'Provider cost incomplete');
  }
  private async actors(): Promise<void> {
    const turn = this.cp.openTurn;
    check(turn, 'Missing open turn');
    for (let i = 0; i < turn.actors.length; i++) {
      const progress = this.cp.openTurn!.actors[i].progress;
      if (progress.state === 'succeeded' && progress.costComplete) continue;
      if (progress.state !== 'pending')
        throw new Failure('uncertain', 'Ambiguous actor blocks execution');
      const reason = this.stopReason();
      if (reason) {
        this.finish(reason);
        return;
      }
      await this.resolveActor(turn, i);
      if (this.cp.terminal) return;
    }
    const done = this.cp.openTurn!;
    check(
      done.actors.every(({ progress }) => progress.state === 'succeeded' && progress.costComplete),
      'Incomplete turn',
    );
    if (done.visible)
      completeTurn(
        this.state,
        done.phaseId,
        turnKey(done.turn.act, done.roundIndex ?? undefined),
        done.actors
          .map(({ progress }) => (progress.state === 'succeeded' ? progress.result.content : ''))
          .join('\n\n'),
      );
    const machine = save(this.state, this.cp.machine.turnsTaken);
    this.cp = this.mutate(() =>
      this.options.writes.checkpointTurn(this.owner, this.write(), machine),
    );
    if (this.options.interruptAfterCheckpoint?.(structuredClone(this.cp)) === true)
      this.checkpointInterruption = true;
  }
  async run(): Promise<StrictWorkerResult> {
    const view = this.preflight();
    const children: ChildCheckpoint[] = [];
    for (const initial of view.children) {
      if (initial.terminal) {
        children.push(structuredClone(initial));
        continue;
      }
      this.cp = structuredClone(initial);
      this.state = toMachine(this.snapshot, this.cp);
      while (!this.cp.terminal) {
        if (!this.cp.openTurn) this.select();
        if (!this.cp.terminal) await this.actors();
      }
      children.push(this.cp);
    }
    // All child calls have drained; never mark the entire process as drained.
    signalWorkerDrain(this.options, this.owner, this.lease);
    const status = workerStatus(children);
    const reason = status === 'stopped' ? this.unpricedStop : undefined;
    return reason ? { status, children, reason } : { status, children };
  }
}
