import '../../testing/dom.js';
import { describe, expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { AgentConnector, ConnectorInventory } from '@studio/events';
import { reviewedProjectConnectors, useReviewedProjectConnectors } from './useReviewedProjectConnectors.js';

const projectServer = (enabled: boolean, fingerprint = 'definition-a', id = 'project-tools'): AgentConnector => ({
  id,
  name: 'Example tools',
  state: enabled ? 'connected' : 'off',
  project: { enabled, fingerprint, definition: 'STDIO\n"example-tool"', supported: true },
});
const inventory = (...servers: AgentConnector[]): ConnectorInventory => ({ servers });
const initial = (): ReturnType<typeof reviewedProjectConnectors> => ({ scope: 'workspace-a', definitions: new Map() });
const observe = (previous: ReturnType<typeof reviewedProjectConnectors>, value: ConnectorInventory | undefined, scope = 'workspace-a'): ReturnType<typeof reviewedProjectConnectors> => reviewedProjectConnectors(previous, { scope, inventory: value });

describe('reviewed project connector memory', () => {
  it('remembers only approved project definitions, independently of connection state', () => {
    const state = initial();
    const approved = { ...projectServer(true), state: 'failed' as const };
    const next = observe(state, inventory(
      approved,
      { ...projectServer(false, 'definition-b', 'unapproved'), state: 'connected' },
      { id: 'external', name: 'External tools', state: 'connected' },
    ));
    expect([...next.definitions]).toEqual([['project-tools', 'definition-a']]);
    expect(state.definitions.size).toBe(0);
  });

  it('retains the approved fingerprint when turned off and reuses unchanged state on refresh', () => {
    const approved = observe(initial(), inventory(projectServer(true)));
    const off = observe(approved, inventory(projectServer(false)));
    expect([...off.definitions]).toEqual([['project-tools', 'definition-a']]);
    expect(off).toBe(approved);
    expect(observe(off, inventory(projectServer(false)))).toBe(off);
    expect(observe(off, inventory(projectServer(true)))).toBe(off);
  });

  it('forgets a changed fingerprint until the new definition is approved', () => {
    const approved = observe(initial(), inventory(projectServer(true)));
    const changed = observe(approved, inventory(projectServer(false, 'definition-b')));
    expect(changed.definitions.size).toBe(0);
    expect([...approved.definitions]).toEqual([['project-tools', 'definition-a']]);
    expect(observe(changed, inventory(projectServer(false))).definitions.size).toBe(0);
    expect([...observe(changed, inventory(projectServer(true, 'definition-b'))).definitions]).toEqual([['project-tools', 'definition-b']]);
    expect([...observe(approved, inventory(projectServer(true, 'definition-b'))).definitions]).toEqual([['project-tools', 'definition-b']]);
  });

  it('does not carry remembered approval between workspaces or restore it when switching back', () => {
    const approved = observe(initial(), inventory(projectServer(true)));
    const elsewhere = observe(approved, inventory(projectServer(false)), 'workspace-b');
    expect(elsewhere.scope).toBe('workspace-b');
    expect(elsewhere.definitions.size).toBe(0);
    expect(observe(elsewhere, inventory(projectServer(false))).definitions.size).toBe(0);
    expect([...observe(approved, inventory(projectServer(true)), 'workspace-b').definitions]).toEqual([['project-tools', 'definition-a']]);
  });

  it('drops only removed connector ids and does not approve a replacement with the same fingerprint', () => {
    const approved = observe(initial(), inventory(projectServer(true), projectServer(true, 'definition-b', 'other-tools')));
    const removed = observe(approved, inventory(projectServer(false, 'definition-b', 'other-tools')));
    expect([...removed.definitions]).toEqual([['other-tools', 'definition-b']]);
    expect([...observe(removed, inventory(projectServer(false), projectServer(false, 'definition-b', 'other-tools'))).definitions]).toEqual([['other-tools', 'definition-b']]);
    expect(observe(approved, inventory(projectServer(false, 'definition-a', 'replacement'))).definitions.size).toBe(0);
    expect(observe(approved, inventory({ id: 'project-tools', name: 'External tools', state: 'connected' })).definitions.size).toBe(0);
  });

  it('retains display memory through a runtime inventory reset without carrying it to another workspace', () => {
    const approved = observe(initial(), inventory(projectServer(true)));
    const off = observe(approved, inventory(projectServer(false)));
    expect(observe(off, undefined)).toBe(off);
    expect(observe(observe(off, undefined), inventory(projectServer(false)))).toBe(off);
    expect(observe(off, undefined, 'workspace-b').definitions.size).toBe(0);
  });

  it('clears remembered definitions when a known inventory no longer contains them', () => {
    const approved = observe(initial(), inventory(projectServer(true)));
    for (const missing of [inventory(), { servers: [], unavailable: true }]) {
      const cleared = observe(approved, missing);
      expect(cleared.definitions.size).toBe(0);
      expect(observe(cleared, inventory(projectServer(false))).definitions.size).toBe(0);
    }
  });
});

describe('useReviewedProjectConnectors', () => {
  it('remembers approval across turning off and closing and reopening the menu', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const approved = inventory(projectServer(true));
    const off = inventory(projectServer(false));
    function Surface({ value, menuOpen = true }: { value: ConnectorInventory | undefined; menuOpen?: boolean }): React.JSX.Element {
      const reviewed = useReviewedProjectConnectors('workspace-a', value);
      return <div>{menuOpen ? JSON.stringify([...(reviewed ?? [])]) : 'closed'}</div>;
    }
    try {
      await act(async () => root.render(<Surface value={off} />));
      expect(container.textContent).toBe('[]');
      await act(async () => root.render(<Surface value={approved} />));
      expect(container.textContent).toBe('[["project-tools","definition-a"]]');
      await act(async () => root.render(<Surface value={approved} menuOpen={false} />));
      expect(container.textContent).toBe('closed');
      await act(async () => root.render(<Surface value={off} menuOpen={false} />));
      await act(async () => root.render(<Surface value={undefined} menuOpen={false} />));
      await act(async () => root.render(<Surface value={off} />));
      expect(container.textContent).toBe('[["project-tools","definition-a"]]');
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('clears memory on definition, workspace and inventory removal and hides stale workspace state immediately', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const renders: (ReadonlyMap<string, string> | undefined)[] = [];
    function Surface({ scope = 'workspace-a', value }: { scope?: string; value: ConnectorInventory | undefined }): React.JSX.Element {
      const reviewed = useReviewedProjectConnectors(scope, value);
      renders.push(reviewed);
      return <div>{JSON.stringify([...(reviewed ?? [])])}</div>;
    }
    try {
      await act(async () => root.render(<Surface value={inventory(projectServer(true))} />));
      expect(container.textContent).toBe('[["project-tools","definition-a"]]');
      await act(async () => root.render(<Surface value={inventory(projectServer(false, 'definition-b'))} />));
      expect(container.textContent).toBe('[]');
      await act(async () => root.render(<Surface value={inventory(projectServer(false))} />));
      expect(container.textContent).toBe('[]');
      await act(async () => root.render(<Surface value={inventory(projectServer(true))} />));
      renders.length = 0;
      await act(async () => root.render(<Surface scope="workspace-b" value={inventory(projectServer(false))} />));
      expect(renders[0]).toBeUndefined();
      expect(container.textContent).toBe('[]');
      await act(async () => root.render(<Surface value={inventory(projectServer(false))} />));
      expect(container.textContent).toBe('[]');
      for (const missing of [inventory(), { servers: [], unavailable: true }]) {
        await act(async () => root.render(<Surface value={inventory(projectServer(true))} />));
        expect(container.textContent).toBe('[["project-tools","definition-a"]]');
        await act(async () => root.render(<Surface value={missing} />));
        expect(container.textContent).toBe('[]');
        await act(async () => root.render(<Surface value={inventory(projectServer(false))} />));
        expect(container.textContent).toBe('[]');
      }
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
