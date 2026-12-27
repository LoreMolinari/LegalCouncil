/**
 * Disclaimer module — first-launch disclaimer flow, version checking,
 * and provider change detection.
 */

import { createHash } from 'node:crypto';
import { formatDisclaimer } from './format.js';
import { openDb } from '../db/connection.js';
import * as settings from '../services/settings.js';
import { VERSION } from '../version.js';

export type { DisclaimerState } from '../services/settings.js';
type DisclaimerStateValue = settings.DisclaimerState;

// ─── Disclaimer Text ─────────────────────────────────────────────────────────

const DISCLAIMER_TEXT = `Questa è una simulazione processuale generata da intelligenza artificiale.
Non costituisce parere legale, consulenza giuridica, né sostituisce in alcun
modo l'assistenza di un avvocato.

Le sentenze prodotte sono esplicitamente etichettate come "simulata" e non
hanno valore legale.

Continuare implica l'accettazione di quanto sopra.`;

// ─── State Persistence ───────────────────────────────────────────────────────

function disclaimerTextHash(): string {
  return createHash('sha256').update(DISCLAIMER_TEXT).digest('hex').slice(0, 12);
}

/** Acknowledgement state is stored in the local database (app_state). */
export function loadDisclaimerState(): DisclaimerStateValue | undefined {
  return settings.loadDisclaimerState(openDb());
}

export function saveDisclaimerState(state: DisclaimerStateValue): void {
  settings.saveDisclaimerState(openDb(), state);
}

// ─── Change Detection ────────────────────────────────────────────────────────

export function needsDisclaimerShow(
  provider: string,
  currentState: DisclaimerStateValue | undefined = loadDisclaimerState(),
): boolean {
  const currentHash = disclaimerTextHash();

  if (!currentState) return true;
  if (currentState.version !== VERSION) return true;
  if (currentState.provider !== provider) return true;
  if (currentState.textHash !== currentHash) return true;

  return false;
}

export function markDisclaimerShown(provider: string): DisclaimerStateValue {
  const state: DisclaimerStateValue = {
    version: VERSION,
    provider,
    textHash: disclaimerTextHash(),
    lastShown: new Date().toISOString(),
  };

  saveDisclaimerState(state);
  return state;
}

// ─── Disclaimer Display ──────────────────────────────────────────────────────

export function showDisclaimer(provider: string): string {
  const text = formatDisclaimer(VERSION, provider);
  process.stderr.write(`${text}\n`);
  return text;
}
