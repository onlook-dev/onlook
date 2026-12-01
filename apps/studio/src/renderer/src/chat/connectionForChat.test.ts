import { describe, expect, test } from 'bun:test';
import type { AgentConnection, CodexSetupState } from '@studio/events';
import { connectionForChat } from './connectionForChat.js';

const missing: AgentConnection = { status: 'cli_missing', harness: 'codex' };

describe('chat setup connection', () => {
  test.each(['failed', 'broken', 'outdated', 'unsupported'] as const)('%s exposes its safe setup reason on the existing setup remedy', (status) => {
    expect(connectionForChat(missing, { status, message: 'Download failed. Try again.' })).toEqual({
      ...missing,
      detail: 'Download failed. Try again.',
    });
  });

  test('the setup failure reason takes precedence over an older connection detail', () => {
    expect(connectionForChat({ ...missing, detail: 'Previous failure' }, { status: 'failed', message: 'Download failed.' }).detail).toBe('Download failed.');
  });

  test('first-install idle strips filesystem paths from the raw probe detail', () => {
    const connection = { ...missing, detail: 'No Codex binary at /private/tmp/onlook/codex' };
    const result = connectionForChat(connection, { status: 'idle' });
    expect(result).toEqual(missing);
    expect(result).not.toHaveProperty('detail');
    expect(connection.detail).toBe('No Codex binary at /private/tmp/onlook/codex');
  });

  test.each<CodexSetupState>([
    { status: 'idle' },
    { status: 'checking' },
    { status: 'downloading', percent: 20, message: 'Downloading' },
    { status: 'validating' },
    { status: 'ready' },
    { status: 'signed-out', message: 'Sign in first.' },
    { status: 'signing-in' },
    { status: 'failed' },
    { status: 'failed', message: '' },
    { status: 'broken' },
    { status: 'outdated', message: '' },
    { status: 'unsupported', message: '' },
  ])('$status strips raw probe details without a safe terminal setup reason', (setup) => {
    expect(connectionForChat({ ...missing, detail: 'No Codex binary at /private/tmp/onlook/codex' }, setup)).toEqual(missing);
  });

  test.each<AgentConnection>([
    { status: 'cli_missing' },
    { status: 'cli_missing', harness: 'claude' },
    { status: 'ok', harness: 'codex' },
    { status: 'unknown', harness: 'codex' },
    { status: 'unauthenticated', harness: 'codex' },
    { status: 'error', harness: 'codex', detail: 'Connection failed' },
  ])('$harness $status is not replaced by a setup failure', (connection) => {
    expect(connectionForChat(connection, { status: 'failed', message: 'Download failed.' })).toBe(connection);
  });
});
