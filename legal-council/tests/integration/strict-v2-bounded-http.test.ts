import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import { adaptVerifiedStrictV2History } from '../../src/db/strict-v2-adapter-validated.js';
import { validateStrictV2ActiveHistory } from '../../src/engine/strict-validator-v2.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { freezeStrictV2Pricing } from '../../src/engine/strict-v2-pricing.js';
import { runStrictWorker } from '../../src/engine/strict-worker.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { bindStrictPreparedHttpTransport } from '../../src/services/strict-http-transport.js';
import { deriveStrictProviderCredentialScope } from '../../src/services/strict-provider-credential-scope.js';
import { createStrictV2WorkerStore } from '../../src/services/strict-v2-experimental.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
const lease = { rootId: 'root', epoch: 1 };
const key = 'test-key';

describe('experimental bounded worker dispatch over HTTP', () => {
  it.each(['response', 'midnight', 'cap'] as const)(
    'records the prepared request before sending and handles %s',
    async (scenario) => {
      const directory = mkdtempSync(join(tmpdir(), 'strict-bounded-http-'));
      const path = join(directory, 'history.sqlite');
      const { db, input } = strictV2InitialFixture(path);
      const succeeds = scenario !== 'cap';
      let reader: Database.Database | undefined;
      let reopened: Database.Database | undefined;
      let calls = 0;
      let observed: { body: Buffer; receipt: Buffer | undefined } | undefined;
      const server = http.createServer((request, response) => {
        calls++;
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
          // A call dispatched at 23:59:59 answers after midnight, still inside the window.
          if (scenario === 'midnight') vi.setSystemTime(new Date('2026-11-16T00:00:01Z'));
          observed = {
            body: Buffer.concat(chunks),
            receipt: reader!
              .prepare(
                "SELECT receipt_bytes FROM strict_v2_call_receipts WHERE phase = 'dispatch' ORDER BY rowid DESC LIMIT 1",
              )
              .pluck()
              .get() as Buffer | undefined,
          };
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              model: 'gpt-6-astra',
              choices: [
                { finish_reason: 'stop', message: { role: 'assistant', content: 'answer' } },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            }),
          );
        });
      });
      try {
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing server address');
        vi.setSystemTime(
          new Date(scenario === 'midnight' ? '2026-11-15T23:59:59Z' : '2026-11-15T12:00:00Z'),
        );
        const baseUrl = `http://127.0.0.1:${address.port}/v1`;
        const scope = deriveStrictProviderCredentialScope({
          provider: 'openai',
          baseUrl,
          apiKey: key,
        });
        const policy = freezeStrictV2Pricing({
          provider: 'openai',
          model: 'gpt-6-astra',
          validFrom: '2026-10-25',
          validThrough: '2027-01-23',
          maxInputTokens: 10_000,
          maxOutputTokens: 100,
          cacheMode: 'included-in-input-no-storage',
        });
        if (!policy.ok) throw new Error(policy.reason);
        const pricing = {
          version: 'token-v1' as const,
          inputUsdPerMillion: policy.value.inputUsdPerMillion,
          outputUsdPerMillion: policy.value.outputUsdPerMillion,
          policy: { ...policy.value, sourceUrls: [...policy.value.sourceUrls] },
        };
        input.snapshot.pricing = pricing;
        input.snapshot.run.pricing = pricing;
        input.snapshot.run.root.started_at = '2026-10-25T00:00:00Z';
        input.snapshot.run.children[0].started_at = '2026-10-25T00:00:00Z';
        Object.assign(input.snapshot.run.provider, {
          baseUrl,
          model: 'gpt-6-astra',
          maxTokensField: 'max_completion_tokens',
          credentialScope: scope,
        });
        input.snapshot.run.procedure.phases[0].turns.push({
          actor: 'a',
          act: 'reply',
          when: 'true',
        });
        const machine = createMachineState(
          input.snapshot.run.procedure,
          input.snapshot.run.root.profile,
          [],
        );
        machine.status = 'running';
        input.checkpoints[0].machine = save(machine, 0);
        strictV2Write(db, () => createStrictV2InitialHistory(db, input));
        reader = new Database(path, { readonly: true });
        const { store, writes } = createStrictV2WorkerStore(
          {
            db,
            generation: 1,
            processIdentity: owner.processIdentity,
            handshakeNonceId: owner.handshakeId,
            requireDispatchBound: true,
            ...(scenario === 'cap' ? { costGuard: () => 0.000001 } : {}),
          },
          {
            engineRevision: 'strict-worker-v1',
            pricingVersion: 'token-v1',
            credentialScope: scope,
          },
          owner,
        );
        expect(store.load('root')).toBeTruthy();
        let committed = 0;
        const transports: ReturnType<typeof bindStrictPreparedHttpTransport>[] = [];
        const options = {
          owner,
          lease,
          store,
          writes,
          boundedDispatch: { tokensPerByte: 1, framingTokens: 100 },
          trusted: {
            validate: () => true as const,
            bind: (snapshot: Parameters<typeof bindStrictPreparedHttpTransport>[0]) => {
              const transport = bindStrictPreparedHttpTransport(snapshot, key);
              transports.push(transport);
              return transport;
            },
          },
          onActorCommitted: () => {
            committed++;
          },
        };
        expect((await runStrictWorker(options)).status).toBe(succeeds ? 'completed' : 'error');
        if (scenario === 'cap') expect((await runStrictWorker(options)).status).toBe('error');
        await Promise.all(transports.map((transport) => transport.close()));
        expect(committed).toBe(succeeds ? 2 : 0);

        if (succeeds) {
          expect(calls).toBe(2);
          expect(observed?.receipt).toBeDefined();
          const receipt = JSON.parse(observed!.receipt!.toString()) as {
            bound: { bodySha256: string; requestBytes: number; costUpperBoundUsd: number };
          };
          expect(receipt.bound).toMatchObject({
            version: 'strict-dispatch-bound-v2',
            pricingDate: scenario === 'midnight' ? '2026-11-16' : '2026-11-15',
            bodySha256: createHash('sha256').update(observed!.body).digest('hex'),
            requestBytes: observed!.body.length,
          });
          expect(receipt.bound.costUpperBoundUsd).toBeGreaterThan(0);
          expect(JSON.parse(observed!.body.toString())).toMatchObject({ model: 'gpt-6-astra' });
        } else {
          expect(calls).toBe(0);
        }

        db.close();
        reopened = new Database(path);
        prepareStrictV2Writer(reopened);
        expect(reopened.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(reopened.pragma('foreign_key_check')).toEqual([]);
        expect(
          reopened
            .prepare('SELECT phase FROM strict_v2_call_receipts ORDER BY rowid')
            .pluck()
            .all(),
        ).toEqual(succeeds ? ['dispatch', 'success', 'dispatch', 'success'] : []);
        expect(reopened.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(
          succeeds ? 2 : 0,
        );
        if (succeeds) {
          const dispatched = reopened
            .prepare("SELECT receipt_bytes FROM strict_v2_call_receipts WHERE phase = 'dispatch'")
            .pluck()
            .all() as Buffer[];
          expect(dispatched.map((r) => JSON.parse(r.toString()).bound.pricingDate)).toEqual([
            '2026-11-15',
            scenario === 'midnight' ? '2026-11-16' : '2026-11-15',
          ]);
          expect(
            validateStrictV2ActiveHistory(adaptVerifiedStrictV2History(reopened, 'root'), {
              engineRevision: 'strict-worker-v1',
              pricingVersion: 'token-v1',
              credentialScope: scope,
            }),
          ).toMatchObject({ ok: true });
        }
        if (succeeds) {
          expect(
            reopened.prepare('SELECT cost_usd FROM cost_events').pluck().get(),
          ).toBeGreaterThan(0);
          const success = reopened
            .prepare("SELECT receipt_bytes FROM strict_v2_call_receipts WHERE phase = 'success'")
            .pluck()
            .get() as Buffer;
          expect(JSON.parse(success.toString())).toMatchObject({
            cost: { inputTokens: 10, outputTokens: 5 },
          });
        }
        expect(reopened.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(
          succeeds ? 2 : 0,
        );
        expect(reopened.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(
          succeeds ? 1 : 0,
        );
        const checkpoint = reopened
          .prepare('SELECT checkpoint_bytes FROM strict_v2_checkpoints')
          .pluck()
          .get() as Buffer;
        const saved = JSON.parse(checkpoint.toString());
        if (succeeds) expect(saved.terminal.status).toBe('completed');
        else expect(saved.openTurn.actors[0].progress.state).toBe('pending');
      } finally {
        vi.useRealTimers();
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
        reopened?.close();
        reader?.close();
        if (db.open) db.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
