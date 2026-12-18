import { describe, expect, it } from 'bun:test';
import { agentNameOfSession, appOf, appOfSession, clientVersionOf, guideReaderOf, telemetrySessionId, kindOf, kindOfSession, sessionIdFor, sessionPolicy, shownInSession, telemetryKind, type ClientKind } from './clients.js';

it('names the kind of client from the name it introduced itself with, and any other as other', () => {
  expect(kindOf('claude-code')).toBe('claude-code');
  expect(kindOf('codex-mcp-client')).toBe('codex');
  expect(kindOf('claude-ai')).toBe('claude-desktop');
  expect(kindOf('local-agent-mode-onlook')).toBe('claude-desktop-folder');
  expect(kindOf('antigravity-client')).toBe('gemini');
  expect(kindOf('my-agent')).toBe('other');
  expect(kindOf(undefined)).toBe('other');
});

it('reads the kind of client back from its session id, which outlives a restart, and an id it cannot read as other', () => {
  expect(kindOfSession(sessionIdFor('codex', 'codex', 'shown1'))).toBe('codex');
  expect(kindOfSession(sessionIdFor('claude-code', 'claude-code', 'shown1'))).toBe('claude-code');
  expect(kindOfSession(sessionIdFor('claude-desktop-folder', 'claude', 'shown1'))).toBe('claude-desktop-folder');
  expect(kindOfSession('3f2a-not-ours')).toBe('other');
  expect(kindOfSession(undefined)).toBe('other');
});

it('reads which agent is calling back from its session id, and from the kind for an id made before names were kept', () => {
  expect(agentNameOfSession(sessionIdFor('gemini', 'antigravity'))).toBe('antigravity');
  expect(agentNameOfSession(sessionIdFor('gemini', 'gemini-cli'))).toBe('gemini-cli');
  expect(kindOfSession(sessionIdFor('gemini', 'antigravity'))).toBe('gemini');
  expect(agentNameOfSession('gemini.3f2a-old-id')).toBe('gemini');
  expect(agentNameOfSession('claude-desktop-folder.3f2a-old-id')).toBe('claude');
  expect(agentNameOfSession(undefined)).toBe('other');
});

it('reads back what the client was shown when its session began, and nothing from an id issued before that was recorded', () => {
  expect(shownInSession(sessionIdFor('codex', 'codex', 'Ab_9-x'))).toBe('Ab_9-x');
  expect(shownInSession('codex.0b6c4f0e-8e3a-4d2c-9d0e-6a1f1c2b3d4e')).toBeUndefined();
  expect(shownInSession(undefined)).toBeUndefined();
});

it("reports Claude Desktop's folder mode to telemetry as Claude Desktop", () => {
  expect(telemetryKind('claude-desktop-folder')).toBe('claude-desktop');
  expect(telemetryKind('codex')).toBe('codex');
});

it('sends an app version only when it reads as a release or prerelease number, and nothing when the app gave none (ONL-3729)', () => {
  expect(clientVersionOf('0.178.0')).toBe('0.178.0');
  expect(clientVersionOf('0.179.0-alpha.5.1')).toBe('0.179.0-alpha.5.1');
  expect(clientVersionOf('2.1.347+acme')).toBeUndefined();
  expect(clientVersionOf('v1.0.0')).toBeUndefined();
  expect(clientVersionOf('')).toBeUndefined();
  expect(clientVersionOf(null)).toBeUndefined();
  expect(clientVersionOf(undefined)).toBeUndefined();
});

it('names the apps whose MCP client names are known among those reported as other, and nothing else', () => {
  expect(appOf('Visual Studio Code')).toBe('vscode');
  expect(appOf('Visual Studio Code - Insiders')).toBe('vscode');
  expect(appOf('Zed')).toBe('zed');
  expect(appOf('opencode')).toBe('opencode');
  expect(appOf('hermes-agent')).toBe('hermes-agent');
  expect(appOf('joycode')).toBe('joycode');
  expect(appOf('Roo Code')).toBe('roo-code');
  expect(appOf('kilo')).toBe('kilo-code');
  expect(appOf('continue-client')).toBe('continue');
  expect(appOf('Cline')).toBe('cline');
  expect(appOf('@cline/core')).toBe('cline');
  expect(appOf('gemini-cli-mcp-client')).toBe('gemini-cli');
  expect(kindOf('gemini-cli-mcp-client')).toBe('other');
  expect(appOf('opencode for Acme rebrand')).toBeUndefined();
  expect(appOf('my-agent')).toBeUndefined();
  expect(appOf('claude-code')).toBeUndefined();
  expect(appOf(undefined)).toBeUndefined();
});

it('reads the name and what the client was shown from every id format a running bridge may still present', () => {
  expect(agentNameOfSession('codex.codex.Ab_9-xYz01234.0b6c4f0e-8e3a-4d2c-9d0e-6a1f1c2b3d4e')).toBe('codex');
  expect(shownInSession('codex.codex.Ab_9-xYz01234.0b6c4f0e-8e3a-4d2c-9d0e-6a1f1c2b3d4e')).toBe('Ab_9-xYz01234');
  expect(agentNameOfSession('codex.Ab_9-xYz01234.0b6c4f0e-8e3a-4d2c-9d0e-6a1f1c2b3d4e')).toBe('codex');
  expect(shownInSession('codex.Ab_9-xYz01234.0b6c4f0e-8e3a-4d2c-9d0e-6a1f1c2b3d4e')).toBe('Ab_9-xYz01234');
  expect(agentNameOfSession('gemini.antigravity.0b6c4f0e-8e3a-4d2c-9d0e-6a1f1c2b3d4e')).toBe('antigravity');
  expect(shownInSession('gemini.antigravity.0b6c4f0e-8e3a-4d2c-9d0e-6a1f1c2b3d4e')).toBeUndefined();
});

it('a session keeps the app it connected as, and every other reader of its id reads it as before', async () => {
  const policy = sessionPolicy(() => Promise.resolve('now'));
  const id = await policy.sessionIdFor({ name: 'opencode' }, { reinitializes: true });
  expect(appOfSession(id)).toBe('opencode');
  expect(appOfSession(await policy.sessionIdFor({ name: 'gemini-cli-mcp-client' }, { reinitializes: false }))).toBe('gemini-cli');
  expect([kindOfSession(id), agentNameOfSession(id), shownInSession(id)]).toEqual(['other', 'other', 'now']);
  expect(appOfSession(await policy.sessionIdFor({ name: 'Acme rebrand review' }, { reinitializes: false }))).toBeUndefined();
  expect(appOfSession('other.other.0b6c4f0e-8e3a-4d2c-9d0e-6a1f1c2b3d4e')).toBeUndefined();
});

it('reports only the random part of a session id, and nothing of one a client made up', () => {
  const random = '0b6c4f0e-8e3a-4d2c-9d0e-6a1f1c2b3d4e';
  expect(telemetrySessionId(`codex.codex.Ab_9-xYz01234.${random}`)).toBe(random);
  expect(telemetrySessionId(`other.other.opencode_${random}`)).toBe(random);
  for (const made of ['acme-rebrand', `other.other.acme_${random}`, `other.other.${random}/srv/acme-rebrand`, `other.${random}.acme`, undefined]) expect(telemetrySessionId(made)).toBeUndefined();
  expect(appOfSession(`other.other.acme_${random}`)).toBeUndefined();
});

describe('which sessions can go stale (ONL-3481)', () => {
  const policy = (shown: string) => sessionPolicy((_kind: ClientKind) => Promise.resolve(shown));
  const plain = { reinitializes: false };

  it('keeps the name the client introduced itself with beside what it was shown', async () => {
    const id = await policy('now').sessionIdFor({ name: 'antigravity-client' }, { reinitializes: true });
    expect([kindOfSession(id), agentNameOfSession(id), shownInSession(id)]).toEqual(['gemini', 'antigravity', 'now']);
  });

  it('records what Claude Code and Codex were shown, since both initialize again on a 404', async () => {
    expect(shownInSession(await policy('now').sessionIdFor({ name: 'claude-code' }, plain))).toBe('now');
    expect(shownInSession(await policy('now').sessionIdFor({ name: 'codex-mcp-client' }, plain))).toBe('now');
  });

  it("records it for Claude Desktop only through a bridge that says it initializes again, not one from an older build", async () => {
    expect(shownInSession(await policy('now').sessionIdFor({ name: 'claude-ai' }, { reinitializes: true }))).toBe('now');
    expect(shownInSession(await policy('now').sessionIdFor({ name: 'claude-ai' }, plain))).toBeUndefined();
    expect(shownInSession(await policy('now').sessionIdFor({ name: 'local-agent-mode-onlook' }, plain))).toBeUndefined();
  });

  it('never records it for a client not known to recover from a 404', async () => {
    expect(shownInSession(await policy('now').sessionIdFor({ name: 'gemini-cli' }, plain))).toBeUndefined();
    expect(shownInSession(await policy('now').sessionIdFor({ name: 'Visual Studio Code' }, plain))).toBeUndefined();
  });

  it('serves an id issued before anything was recorded whatever changed, and a recorded one only while it still matches', async () => {
    const before = await policy('before').sessionIdFor({ name: 'claude-code' }, plain);
    expect(await policy('after').isCurrentSession('claude-desktop.0b6c4f0e-8e3a-4d2c-9d0e-6a1f1c2b3d4e')).toBe(true);
    expect(await policy('after').isCurrentSession(await policy('after').sessionIdFor({ name: 'gemini-cli' }, plain))).toBe(true);
    expect(await policy('before').isCurrentSession(before)).toBe(true);
    expect(await policy('after').isCurrentSession(before)).toBe(false);
  });
});

it('names what read the setup guide from its User-Agent, and anything unrecognised as other', () => {
  expect(guideReaderOf('Mozilla/5.0 (Windows NT; Windows NT 10.0; en-US) WindowsPowerShell/5.1.26100.4202')).toBe('powershell');
  expect(guideReaderOf('python-requests/2.32.3')).toBe('python');
  expect(guideReaderOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36')).toBe('browser');
  expect(guideReaderOf('Acme rebrand review/1.0')).toBe('other');
  expect(guideReaderOf(undefined)).toBe('none');
});
