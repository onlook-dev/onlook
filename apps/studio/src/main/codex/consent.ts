import { join } from 'node:path';
import { readStateFile, writeStateFile } from '../state/file.js';
import { stateRoot } from '../state/root.js';
import { hasCompletedAgentSetup } from '../telemetry/setup-completion.js';

let observed: { path: string; consent: 'granted' } | undefined;

function consentPath(): string {
  return join(stateRoot(), 'codex-setup-consent.json');
}

function savedConsent(): boolean {
  try {
    const saved = readStateFile(consentPath(), 1);
    if (saved.kind === 'data' && saved.data === true) return true;
  } catch {}
  return false;
}

export function hasCodexSetupConsent(): boolean {
  return observed?.path === consentPath() || savedConsent() || hasCompletedAgentSetup('codex');
}

export function rememberCodexSetupConsent(): void {
  observed = { path: consentPath(), consent: 'granted' };
  if (savedConsent()) return;
  try {
    writeStateFile(consentPath(), 1, true);
  } catch {}
}
