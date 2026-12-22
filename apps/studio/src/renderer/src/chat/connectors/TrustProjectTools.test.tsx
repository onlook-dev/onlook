import '../../testing/dom.js';
import { describe, expect, it, mock } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { TrustProjectTools, type ProjectTool } from './TrustProjectTools.js';
import { isTrustSheetOpen, trustSheetFailed, trustSheetTransition, type TrustSheet } from './trustSheet.js';

function tool(name: string, command: [string, ...string[]], change?: 'new' | 'changed'): ProjectTool {
  const definition: ProjectTool['project']['definition'] = { kind: 'command', command: command[0], args: command.slice(1), environment: [] };
  return { id: `project-${name}`, name, state: 'off', project: { fingerprint: `${name}-1`, definition, enabled: false, supported: true, ...(change === undefined ? {} : { change }) } };
}

async function sheet(props: Partial<Parameters<typeof TrustProjectTools>[0]> = {}) {
  const container = document.createElement('div');
  const root = createRoot(container);
  const onDecide = mock((_trusted: boolean) => {});
  const render = (overrides: Partial<Parameters<typeof TrustProjectTools>[0]> = {}) => act(async () => root.render(
    <TrustProjectTools isOpen isInline project="jade-plover" tools={[tool('palette-tools', ['npx', 'palette-mcp'])]} changedSince={false} onDecide={onDecide} {...props} {...overrides} />,
  ));
  await render();
  return { container, root, onDecide, render };
}

describe('trust project tools sheet', () => {
  it('names the project, counts its tools and shows what each one runs', async () => {
    const given = await sheet({ tools: [tool('palette-tools', ['npx', 'palette-mcp']), tool('design-db', ['node', 'scripts/db-mcp.js'])] });
    try {
      expect(given.container.textContent).toContain('Trust tools in “jade-plover”?');
      expect(given.container.textContent).toContain('This project adds 2 tools from its .mcp.json file.');
      expect(given.container.textContent).toContain('You can change this later in Other tools.');
      const runs = [...given.container.querySelectorAll('[data-testid="chat-project-trust-runs"]')].map((node) => node.textContent);
      expect(runs).toEqual(['npx palette-mcp', 'node scripts/db-mcp.js']);
      expect(given.container.querySelector('[data-testid="chat-project-trust"]')?.getAttribute('role')).toBe('alertdialog');
    } finally { await act(async () => given.root.unmount()); }
  });

  it('counts one tool in its own words', async () => {
    const given = await sheet();
    try {
      expect(given.container.textContent).toContain('This project adds one tool from its .mcp.json file.');
    } finally { await act(async () => given.root.unmount()); }
  });

  it('tags what is new or changed when the file changed after an answer', async () => {
    const given = await sheet({ changedSince: true, tools: [tool('palette-tools', ['npx', 'palette-mcp', '--write'], 'changed'), tool('deploy', ['node', 'deploy.js'], 'new'), tool('design-db', ['node', 'scripts/db-mcp.js'])] });
    try {
      expect(given.container.textContent).toContain('Tools in “jade-plover” changed');
      expect(given.container.textContent).toContain('New and changed tools stay off until you choose.');
      expect(given.container.textContent).not.toContain('You can change this later');
      const names = [...given.container.querySelectorAll('[data-testid="chat-project-trust-name"]')].map((node) => node.textContent);
      expect(names).toEqual(['palette-toolsChanged', 'deployNew', 'design-db']);
    } finally { await act(async () => given.root.unmount()); }
  });

  it('gives the command its own line and breaks it after a path separator', async () => {
    const command = ['node', 'tools/design-system/palette/server/palette-server.cjs', '--theme=violet'] as [string, ...string[]];
    const given = await sheet({ tools: [tool('palette-tools', command)] });
    try {
      const line = given.container.querySelector('[data-testid="chat-project-trust-runs"]')!;
      expect(line.textContent).toBe(command.join(' '));
      expect(line.previousElementSibling?.getAttribute('data-testid')).toBe('chat-project-trust-name');
      expect(line.querySelectorAll('wbr').length).toBeGreaterThan(5);
    } finally { await act(async () => given.root.unmount()); }
  });

  it('answers trust or refusal from its two buttons', async () => {
    const given = await sheet();
    try {
      await act(async () => given.container.querySelector<HTMLButtonElement>('[data-testid="chat-project-trust-decline"]')!.click());
      expect(given.onDecide).toHaveBeenLastCalledWith(false);
      await act(async () => given.container.querySelector<HTMLButtonElement>('[data-testid="chat-project-trust-accept"]')!.click());
      expect(given.onDecide).toHaveBeenLastCalledWith(true);
    } finally { await act(async () => given.root.unmount()); }
  });

  it('takes no second answer while one is on its way, Escape included', async () => {
    const given = await sheet({ answering: 'trust' });
    try {
      const decline = given.container.querySelector<HTMLButtonElement>('[data-testid="chat-project-trust-decline"]')!;
      expect(decline.disabled).toBe(true);
      expect(given.container.querySelector<HTMLButtonElement>('[data-testid="chat-project-trust-accept"]')!.disabled).toBe(true);
      await act(async () => decline.click());
      await act(async () => { given.container.querySelector('[data-testid="chat-project-trust"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
      expect(given.onDecide).not.toHaveBeenCalled();
    } finally { await act(async () => given.root.unmount()); }
  });

  it('says the answer did not stick instead of the note when the host refused it', async () => {
    const given = await sheet({ hasFailed: true });
    try {
      expect(given.container.querySelector('[data-testid="chat-project-trust-failed"]')?.textContent).toContain('Couldn’t update project tools.');
      expect(given.container.textContent).not.toContain('You can change this later');
    } finally { await act(async () => given.root.unmount()); }
  });
});

describe('when the sheet asks', () => {
  const file = { fingerprint: 'file-1', decided: false };

  it('asks for an unanswered file and stops asking once the answer is in flight', () => {
    const closed: TrustSheet = { phase: 'closed' };
    expect(isTrustSheetOpen(closed, file)).toBe(true);
    expect(isTrustSheetOpen(closed, { ...file, decided: true })).toBe(false);
    expect(isTrustSheetOpen(closed, undefined)).toBe(false);
    const sending = trustSheetTransition({ phase: 'open', fingerprint: file.fingerprint }, { type: 'decide', trusted: false });
    expect(sending).toEqual({ phase: 'sending', fingerprint: file.fingerprint, trusted: false });
    const answered = trustSheetTransition(sending, { type: 'answered', accepted: true });
    expect(answered).toEqual({ phase: 'closed', answered: file.fingerprint });
    expect(isTrustSheetOpen(answered, file)).toBe(false);
    expect(isTrustSheetOpen(answered, { fingerprint: 'file-2', decided: false })).toBe(true);
  });

  it('asks again when the person reopens it, and keeps asking when the answer was refused', () => {
    const decided = { fingerprint: 'file-1', decided: true };
    const reopened = trustSheetTransition({ phase: 'closed' }, { type: 'ask', fingerprint: decided.fingerprint });
    expect(isTrustSheetOpen(reopened, decided)).toBe(true);
    expect(isTrustSheetOpen(reopened, { fingerprint: 'file-2', decided: true })).toBe(false);
    const sending = trustSheetTransition(reopened, { type: 'decide', trusted: true });
    expect(trustSheetTransition(sending, { type: 'ask', fingerprint: 'file-2' })).toBe(sending);
    const refused = trustSheetTransition(sending, { type: 'answered', accepted: false });
    expect(refused).toEqual({ phase: 'open', fingerprint: decided.fingerprint, failed: true });
    expect(trustSheetFailed(refused, decided)).toBe(true);
    expect(trustSheetTransition({ phase: 'closed' }, { type: 'answered', accepted: true })).toEqual({ phase: 'closed' });
  });

  it('asks about the file that is there now rather than reporting a failure against the one that moved on', () => {
    const refused = trustSheetTransition(trustSheetTransition({ phase: 'closed' }, { type: 'ask', fingerprint: 'file-1' }), { type: 'decide', trusted: true });
    const stale = trustSheetTransition(refused, { type: 'answered', accepted: false });
    const moved = { fingerprint: 'file-2', decided: false };
    expect(trustSheetFailed(stale, moved)).toBe(false);
    expect(isTrustSheetOpen(stale, moved)).toBe(true);
    expect(isTrustSheetOpen(stale, { fingerprint: 'file-2', decided: true })).toBe(false);
  });
});
