import '../../testing/dom.js';
import { describe, expect, it } from 'bun:test';
import { act, startTransition, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import type { AgentConnector, ConnectorInventory } from '@studio/events';
import { reviewedProjectConnectors, useReviewedProjectConnectors } from './useReviewedProjectConnectors.js';

const projectServer = (enabled: boolean, fingerprint = 'definition-a', id = 'project-tools'): AgentConnector => ({
  id,
  name: 'Example tools',
  state: enabled ? 'connected' : 'off',
  project: { enabled, fingerprint, definition: { kind: 'command', command: 'example-tool', args: [], environment: [] }, supported: true },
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

  it('keeps the last approved fingerprint when the current definition changes', () => {
    const approved = observe(initial(), inventory(projectServer(true)));
    const changed = observe(approved, inventory(projectServer(false, 'definition-b')));
    expect(changed).toBe(approved);
    expect([...approved.definitions]).toEqual([['project-tools', 'definition-a']]);
    expect(observe(changed, inventory(projectServer(false)))).toBe(approved);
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

  it('returns current inventory memory on every render across definition, workspace and inventory changes', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const renders: (ReadonlyMap<string, string> | undefined)[] = [];
    function Surface({ scope = 'workspace-a', value }: { scope?: string; value: ConnectorInventory | undefined }): React.JSX.Element {
      const reviewed = useReviewedProjectConnectors(scope, value);
      renders.push(reviewed);
      return <div>{JSON.stringify([...(reviewed ?? [])])}</div>;
    }
    async function renderCurrent(value: ConnectorInventory | undefined, expected: [string, string][], scope = 'workspace-a'): Promise<void> {
      renders.length = 0;
      await act(async () => root.render(<Surface scope={scope} value={value} />));
      expect(renders.length).toBeGreaterThan(0);
      for (const reviewed of renders) {
        expect(reviewed).toBeDefined();
        expect([...(reviewed ?? [])]).toEqual(expected);
      }
      expect(container.textContent).toBe(JSON.stringify(expected));
    }
    try {
      await renderCurrent(inventory(projectServer(true)), [['project-tools', 'definition-a']]);
      await renderCurrent(undefined, [['project-tools', 'definition-a']]);
      await renderCurrent(inventory(projectServer(false, 'definition-b')), [['project-tools', 'definition-a']]);
      await renderCurrent(inventory(projectServer(false)), [['project-tools', 'definition-a']]);
      await renderCurrent(inventory(projectServer(true)), [['project-tools', 'definition-a']]);
      await renderCurrent(inventory(projectServer(false)), [], 'workspace-b');
      await renderCurrent(inventory(projectServer(false)), []);
      await renderCurrent(inventory(projectServer(true)), [['project-tools', 'definition-a']], 'workspace-b');
      await renderCurrent(undefined, []);
      for (const missing of [inventory(), { servers: [], unavailable: true }]) {
        await renderCurrent(inventory(projectServer(true)), [['project-tools', 'definition-a']]);
        await renderCurrent(missing, []);
        await renderCurrent(inventory(projectServer(false)), []);
      }
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('does not schedule extra renders for unchanged inventory or unchanged reviewed memory', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const renders: (ReadonlyMap<string, string> | undefined)[] = [];
    const approved = inventory(projectServer(true));
    function Surface({ value }: { value: ConnectorInventory | undefined }): React.JSX.Element {
      const reviewed = useReviewedProjectConnectors('workspace-a', value);
      renders.push(reviewed);
      return <div>{JSON.stringify([...(reviewed ?? [])])}</div>;
    }
    try {
      await act(async () => root.render(<Surface value={approved} />));
      const remembered = renders.at(-1);
      for (const value of [approved, inventory(projectServer(true)), inventory(projectServer(false)), undefined]) {
        renders.length = 0;
        await act(async () => root.render(<Surface value={value} />));
        expect(renders).toHaveLength(1);
        expect(renders[0]).toBe(remembered);
        expect(container.textContent).toBe('[["project-tools","definition-a"]]');
      }
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('does not retain memory changes from a superseded workspace render', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const pending = new Promise<void>(() => {});
    const renders: { scope: string; reviewed: ReadonlyMap<string, string> | undefined }[] = [];
    function Surface({ scope, value, suspend = false }: { scope: string; value: ConnectorInventory; suspend?: boolean }): React.JSX.Element {
      const reviewed = useReviewedProjectConnectors(scope, value);
      renders.push({ scope, reviewed });
      if (suspend) throw pending;
      return <div>{JSON.stringify([...(reviewed ?? [])])}</div>;
    }
    try {
      await act(async () => root.render(<Suspense fallback="pending"><Surface scope="workspace-a" value={inventory(projectServer(true))} /></Suspense>));
      renders.length = 0;
      await act(async () => {
        startTransition(() => root.render(<Suspense fallback="pending"><Surface scope="workspace-b" value={inventory(projectServer(false))} suspend /></Suspense>));
      });
      expect(renders.length).toBeGreaterThan(0);
      for (const render of renders) {
        expect(render.scope).toBe('workspace-b');
        expect([...(render.reviewed ?? [])]).toEqual([]);
      }
      expect(container.textContent).toBe('[["project-tools","definition-a"]]');
      renders.length = 0;
      await act(async () => root.render(<Suspense fallback="pending"><Surface scope="workspace-a" value={inventory(projectServer(false))} /></Suspense>));
      expect(renders.length).toBeGreaterThan(0);
      for (const render of renders) {
        expect(render.scope).toBe('workspace-a');
        expect([...(render.reviewed ?? [])]).toEqual([['project-tools', 'definition-a']]);
      }
      expect(container.textContent).toBe('[["project-tools","definition-a"]]');
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
