import { join } from 'node:path';
import { readStateFile, writeStateFile } from '../state/file.js';
import { stateRoot } from '../state/root.js';
import { hasCompletedAgentSetup } from '../telemetry/setup-completion.js';

function consentPath(): string {
  return join(stateRoot(), 'codex-setup-consent.json');
}

export function readCodexSetupConsent(): boolean {
  try {
    const saved = readStateFile(consentPath(), 1);
    if (saved.kind === 'data' && saved.data === true) return true;
  } catch {}
  return hasCompletedAgentSetup('codex');
}

/** Best effort: a state root that refuses the write leaves the grant to the setup model, which holds it for this launch. */
export function writeCodexSetupConsent(): void {
  try {
    writeStateFile(consentPath(), 1, true);
  } catch {}
}
