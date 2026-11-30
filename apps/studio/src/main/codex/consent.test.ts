import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'bun:test';
import { hasCodexSetupConsent, rememberCodexSetupConsent } from './consent.js';
import { markAgentSetupCompleted } from '../telemetry/setup-completion.js';

const originalRoot = process.env['STUDIO_STATE_ROOT'];

afterEach(() => {
  if (originalRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
  else process.env['STUDIO_STATE_ROOT'] = originalRoot;
});

it('persists runtime consent independently of telemetry and the pinned version', () => {
  process.env['STUDIO_STATE_ROOT'] = mkdtempSync(join(tmpdir(), 'codex-consent-'));
  expect(hasCodexSetupConsent()).toBe(false);
  rememberCodexSetupConsent();
  expect(hasCodexSetupConsent()).toBe(true);
});

it('migrates prior completed ChatGPT setup but not another provider', () => {
  process.env['STUDIO_STATE_ROOT'] = mkdtempSync(join(tmpdir(), 'codex-consent-'));
  markAgentSetupCompleted('claude');
  expect(hasCodexSetupConsent()).toBe(false);
  markAgentSetupCompleted('codex');
  expect(hasCodexSetupConsent()).toBe(true);
});

it('does not infer consent from corrupt or future state', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-consent-'));
  process.env['STUDIO_STATE_ROOT'] = root;
  const path = join(root, 'codex-setup-consent.json');
  writeFileSync(path, '{');
  expect(hasCodexSetupConsent()).toBe(false);
  writeFileSync(path, JSON.stringify({ version: 2, data: true }));
  expect(hasCodexSetupConsent()).toBe(false);
  rememberCodexSetupConsent();
  expect(hasCodexSetupConsent()).toBe(true);
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ version: 2, data: true });
});
