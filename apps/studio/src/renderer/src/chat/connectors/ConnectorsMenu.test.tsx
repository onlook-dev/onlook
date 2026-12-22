import '../../testing/dom.js';
import { describe, expect, it, mock } from 'bun:test';
import { readFileSync } from 'node:fs';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { COMMAND_PREVIEW_STYLE } from '@studio/chat-ui';
import type { FeaturedConnector, ProjectConnectorDefinition } from '@studio/events';
import { ConnectorsMenu } from './ConnectorsMenu.js';
import { ConnectorsNotice } from './ConnectorsNotice.js';

const commandDefinition = (args: [string, ...string[]], env: Record<string, string> = {}): ProjectConnectorDefinition => ({ kind: 'command', command: args[0], args: args.slice(1), environment: Object.entries(env).map(([name, value]) => ({ name, value })) });

/** What a screen reader hears: a shimmer paints its words twice and hides the copy. */
function spoken(node: Element | null | undefined): string | undefined {
  if (!node) return undefined;
  const copy = node.cloneNode(true) as Element;
  for (const hidden of copy.querySelectorAll('[aria-hidden="true"]')) hidden.remove();
  return copy.textContent ?? '';
}

describe('connectors menu', () => {
  it('keeps a connected project row quiet until its Details disclosure is opened', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const server = { id: 'project-palette', name: 'Palette tools', state: 'connected' as const, project: { fingerprint: 'palette', definition: commandDefinition(['node', 'tools/palette-server.cjs', '--theme=violet'], { PALETTE: 'violet' }), enabled: true, supported: true } };
    try {
      await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers: [server] }} defaultExpanded onAdd={() => {}} onAct={() => {}} />));
      expect(container.querySelector('[inert] [data-testid="chat-project-connector-definition"]')).not.toBeNull();
      const disclosure = container.querySelector<HTMLButtonElement>('[data-testid="chat-project-connector-disclosure"]')!;
      expect(disclosure?.textContent).toContain('Details');
      expect(disclosure.getAttribute('aria-expanded')).toBe('false');
      const chevron = disclosure.lastElementChild as HTMLElement;
      const icon = chevron.querySelector<SVGElement>('svg')!;
      const otherIcon = container.querySelector<SVGElement>('[data-testid="chat-connectors-other"] svg')!;
      expect(disclosure.firstChild?.textContent).toBe('Details');
      expect(icon.innerHTML).toBe(otherIcon.innerHTML);
      expect(icon.style.width).toBe(otherIcon.style.width);
      expect(icon.style.height).toBe(otherIcon.style.height);
      expect(chevron.style.transform).toBe('');
      await act(async () => disclosure.click());
      expect(disclosure.getAttribute('aria-expanded')).toBe('true');
      expect(chevron.style.transform).toBe('rotate(90deg)');
      expect(container.querySelector('[data-testid="chat-project-command"]')?.textContent).toBe('node tools/palette-server.cjs --theme=violet');
      expect(container.textContent).toContain('PALETTE=violet');
      expect(container.textContent).not.toContain('STDIO');
      await act(async () => disclosure.click());
      expect(disclosure.getAttribute('aria-expanded')).toBe('false');
      expect(chevron.style.transform).toBe('');
    } finally { await act(async () => root.unmount()); }
  });

  it('uses the same primary-strength command preview block for Runs and Environment', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const server = { id: 'project-palette', name: 'Palette tools', state: 'off' as const, project: { fingerprint: 'blocks', definition: commandDefinition(['node', 'tools/palette-server.cjs'], { PATH: '/project/bin:/usr/bin' }), enabled: false, supported: true } };
    try {
      await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers: [server] }} defaultExpanded onAdd={() => {}} onAct={() => {}} />));
      const command = container.querySelector<HTMLElement>('[data-testid="chat-project-command"]')!;
      const environment = container.querySelector<HTMLElement>('[data-testid="chat-project-environment"]')!;
      expect(command.getAttribute('style')).toBe(environment.getAttribute('style'));
      for (const block of [command, environment]) {
        for (const [property, value] of Object.entries({ ...COMMAND_PREVIEW_STYLE, fontSize: 'var(--text-supporting-size)', color: 'var(--color-on-dark)' })) {
          expect(block.style[property as keyof CSSStyleDeclaration]).toBe(value === 0 ? '0px' : value);
        }
        expect(block.parentElement?.className).toBe('chat-project-connector-field');
        expect(block.querySelectorAll('wbr').length).toBeGreaterThan(0);
      }
      expect(command.previousElementSibling?.textContent).toBe('Runs');
      expect(environment.previousElementSibling?.textContent).toBe('Environment');
      expect(command.textContent).toBe('node tools/palette-server.cjs');
      expect(environment.textContent).toBe('PATH=/project/bin:/usr/bin');
    } finally { await act(async () => root.unmount()); }
  });

  it('reserves unwrapped project controls and truncates the name at the narrow Showroom width', async () => {
    const container = document.createElement('div');
    container.style.width = '220px';
    const root = createRoot(container);
    const name = 'Palette tools with a long project-specific configuration';
    const stylesheet = readFileSync(new URL('./connectors.css', import.meta.url), 'utf8');
    const nameRules = stylesheet.match(/\.chat-project-connector-name\s*\{([^}]+)\}/u)?.[1] ?? '';
    const actionRules = stylesheet.match(/\.chat-project-connector-actions\s*\{([^}]+)\}/u)?.[1] ?? '';
    expect(nameRules).toContain('min-width: 0');
    expect(nameRules).toContain('overflow: hidden');
    expect(nameRules).toContain('text-overflow: ellipsis');
    expect(nameRules).toContain('white-space: nowrap');
    expect(actionRules).toContain('gap: var(--spacing-2)');
    expect(actionRules).toContain('flex-shrink: 0');
    expect(actionRules).toContain('white-space: nowrap');
    try {
      for (const state of ['off', 'connected', 'starting'] as const) {
        const enabled = state !== 'off';
        const server = { id: 'project-palette', name, state, project: { fingerprint: state, definition: commandDefinition(['node']), enabled, supported: true } };
        await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers: [server] }} defaultExpanded onAdd={() => {}} onAct={() => {}} />));
        const menu = container.querySelector<HTMLElement>('[data-testid="chat-connectors-menu"]')!;
        const row = container.querySelector<HTMLElement>('[data-testid="chat-project-connector"] [data-testid="chat-connectors-row"]')!;
        expect(menu.style.maxWidth).toBe('100%');
        expect(row.querySelector('.chat-project-connector-name')?.textContent).toBe(name);
        expect(row.querySelector('.chat-project-connector-actions [data-testid="chat-connectors-state"]')?.textContent).toBe(state === 'off' ? 'Off' : state === 'connected' ? 'Connected' : 'Starting…');
        expect(row.querySelector('.chat-project-connector-actions button')?.textContent).toBe(enabled ? 'Turn off' : 'Turn on');
      }
    } finally { await act(async () => root.unmount()); }
  });

  it('keeps first-time tools off with ordinary Details and a separate Turn on action', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const actions = mock(() => {});
    try {
      await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers: [{ id: 'project-palette', name: 'Palette tools', state: 'off', project: { fingerprint: 'new', definition: commandDefinition(['node', 'tools/palette-server.cjs']), enabled: false, supported: true } }] }} defaultExpanded onAdd={() => {}} onAct={actions} />));
      const disclosure = container.querySelector<HTMLButtonElement>('[data-testid="chat-project-connector-disclosure"]')!;
      const intent = container.querySelector<HTMLButtonElement>('[data-testid="chat-project-connector-intent"]')!;
      const panel = container.querySelector(`[id="${disclosure.getAttribute('aria-controls')}"]`)!;
      expect(disclosure.textContent).toBe('Details');
      expect(disclosure.getAttribute('aria-expanded')).toBe('false');
      expect(intent.disabled).toBe(false);
      expect(intent.textContent).toBe('Turn on');
      expect(intent.closest('[data-testid="chat-connectors-row"]')).not.toBeNull();
      expect(panel.hasAttribute('inert')).toBe(true);
      expect(container.querySelector('[data-testid="chat-connectors-state"]')?.textContent).toBe('Off');
      expect(container.querySelector('[inert] [data-testid="chat-project-connector-definition"]')).not.toBeNull();
      await act(async () => disclosure.click());
      expect(disclosure.getAttribute('aria-expanded')).toBe('true');
      expect(panel.hasAttribute('inert')).toBe(false);
      expect(panel.firstElementChild?.getAttribute('data-testid')).toBe('chat-project-connector-definition');
      expect(panel.querySelector('button')).toBeNull();
      expect(actions).not.toHaveBeenCalled();
      await act(async () => disclosure.click());
      expect(disclosure.getAttribute('aria-expanded')).toBe('false');
      await act(async () => intent.click());
      expect(actions).toHaveBeenCalledTimes(1);
      expect(actions).toHaveBeenCalledWith('project-palette', { fingerprint: 'new', enabled: true });
      expect(container.textContent).toContain('Runs');
      expect(container.textContent).not.toContain('STDIO');
      expect(container.textContent).not.toContain('Environment');
    } finally { await act(async () => root.unmount()); }
  });

  it('closes details on approval, preserves a chosen disclosure, and flags a changed fingerprint', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const project = { fingerprint: 'first', definition: commandDefinition(['node', 'tools/palette-server.cjs']), enabled: false, supported: true };
    const render = async (enabled: boolean, fingerprint = 'first', generation = 0, reviewed = false) => act(async () => root.render(<ConnectorsMenu key={generation} agent="claude" inventory={{ servers: [{ id: 'project-palette', name: 'Palette tools', state: enabled ? 'connected' : 'off', project: { ...project, enabled, fingerprint } }] }} reviewedProjectDefinitions={reviewed ? new Map([['project-palette', 'first']]) : undefined} defaultExpanded onAdd={() => {}} onAct={() => {}} />));
    const expanded = () => container.querySelector('[data-testid="chat-project-connector-disclosure"]')?.getAttribute('aria-expanded');
    try {
      await render(false);
      expect(expanded()).toBe('false');
      await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="chat-project-connector-disclosure"]')!.click());
      expect(expanded()).toBe('true');
      await render(true);
      expect(expanded()).toBe('false');
      await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="chat-project-connector-disclosure"]')!.click());
      await render(true);
      expect(expanded()).toBe('true');
      await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="chat-project-connector-disclosure"]')!.click());
      await render(false);
      expect(expanded()).toBe('false');
      await render(false, 'first', 1, true);
      expect(expanded()).toBe('false');
      expect(container.querySelector('[data-testid="chat-project-connector-disclosure"]')?.textContent).toBe('Details');
      await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="chat-project-connector-disclosure"]')!.click());
      await render(false, 'changed', 1, true);
      expect(expanded()).toBe('false');
      expect(container.querySelector('[data-testid="chat-project-connector-disclosure"]')?.textContent).toBe('Details');
      expect(container.querySelector('[data-testid="chat-connectors-state"]')?.textContent).toBe('Needs attention');
      const intent = container.querySelector<HTMLButtonElement>('[data-testid="chat-connectors-row"] [data-testid="chat-project-connector-intent"]')!;
      expect(intent.textContent).toBe('Turn on');
      expect(intent.disabled).toBe(false);
    } finally { await act(async () => root.unmount()); }
  });
  it('shows one project sync failure and retries without hiding or failing unrelated rows', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const calls: string[] = [];
    try {
      await act(async () => root.render(<ConnectorsMenu agent="codex" inventory={{ servers: [{ id: 'project-working', name: 'Working tools', state: 'connected' }, { id: 'project-off', name: 'Off tools', state: 'off' }], projectError: { message: 'Couldn’t update project tools.', retryId: 'project-working' } }} defaultExpanded onAdd={() => {}} onAct={(id) => calls.push(id)} />));
      expect(container.querySelectorAll('[data-testid="chat-project-sync-error"]')).toHaveLength(1);
      expect(container.textContent).toContain('Working tools');
      expect(container.textContent).toContain('Connected');
      expect(container.textContent).toContain('Off');
      const retry = [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Retry')!;
      await act(async () => retry.click());
      expect(calls).toEqual(['project-working']);
    } finally { await act(async () => root.unmount()); }
  });

  it('shows a specific missing Node message only under its failed project server', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => root.render(<ConnectorsMenu agent="codex" inventory={{ servers: [{ id: 'project-node', name: 'Palette tools', state: 'failed', error: 'Install Node.js to run this server.', project: { definition: commandDefinition(['node']), fingerprint: 'shown', enabled: true, supported: true } }] }} defaultExpanded onAdd={() => {}} onAct={() => {}} />));
      expect(container.querySelector('[data-testid="chat-project-connector-error"]')?.textContent).toBe('Install Node.js to run this server.');
      expect(container.querySelector('[data-testid="chat-connectors-state"]')?.textContent).toBe('Needs attention');
    } finally { await act(async () => root.unmount()); }
  });
  it('shows the exact project command and sends the displayed definition with an explicit enable action', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const calls: unknown[] = [];
    const server = { id: 'project-palette', name: 'Palette tools', state: 'off' as const, project: { fingerprint: 'shown-definition', definition: commandDefinition(['node', 'palette-server.js', '--theme=violet'], { NODE_OPTIONS: '--require=./tools/bootstrap.js', PATH: '/project/bin:/usr/bin' }), enabled: false, supported: true } };
    try {
      await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers: [server] }} defaultExpanded onAdd={() => {}} onAct={(id, approval) => calls.push({ id, approval })} />));
      expect(container.querySelector('[data-testid="chat-project-command"]')?.textContent).toBe('node palette-server.js --theme=violet');
      expect(container.querySelector('[data-testid="chat-project-environment"]')?.textContent).toBe('NODE_OPTIONS=--require=./tools/bootstrap.js\nPATH=/project/bin:/usr/bin');
      await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="chat-project-connector-disclosure"]')!.click());
      const button = container.querySelector<HTMLButtonElement>('[data-testid="chat-project-connector-intent"]')!;
      expect(button.textContent).toBe('Turn on');
      await act(async () => button.click());
      expect(calls).toEqual([{ id: server.id, approval: { fingerprint: 'shown-definition', enabled: true } }]);
      await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers: [{ ...server, state: 'connected', project: { ...server.project, enabled: true } }] }} defaultExpanded onAdd={() => {}} onAct={(id, approval) => calls.push({ id, approval })} />));
      const turnOff = container.querySelector<HTMLButtonElement>('.chat-project-connector-toggle')!;
      expect(turnOff.textContent).toBe('Turn off');
      await act(async () => turnOff.click());
      expect(calls.at(-1)).toEqual({ id: server.id, approval: { fingerprint: 'shown-definition', enabled: false } });
    } finally { await act(async () => root.unmount()); }
  });

  it('keeps every argument and environment value in a keyboard-scrollable definition without turning scroll keys into menu actions', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const calls: unknown[] = [];
    let dismissed = 0;
    const args = ['node', 'palette-server.js', ...Array.from({ length: 80 }, (_, index) => `--component-${String(index)}=design-system`), '<img src=x onerror=alert(1)>'];
    const env = { NODE_OPTIONS: '--require=./tools/bootstrap.js', PATH: '/project/bin:/usr/bin', PALETTE_THEME: 'violet "dark"' };
    const definition = commandDefinition([args[0]!, ...args.slice(1)], env);
    const server = { id: 'project-palette', name: 'Palette tools with a long project-specific configuration', state: 'off' as const, project: { fingerprint: 'full-definition', definition, enabled: false, supported: true } };
    try {
      await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers: [server] }} defaultExpanded onAdd={() => {}} onAct={(id, approval) => calls.push({ id, approval })} onDismiss={() => { dismissed += 1; }} />));
      const details = container.querySelector<HTMLElement>('[data-testid="chat-project-connector-definition"]')!;
      for (const argument of args) expect(details.textContent).toContain(argument);
      expect(details.textContent).toContain('NODE_OPTIONS=--require=./tools/bootstrap.js');
      expect(details.textContent).toContain('PATH=/project/bin:/usr/bin');
      expect(details.textContent).toContain(`PALETTE_THEME='violet "dark"'`);
      expect(details.querySelector('img')).toBeNull();
      expect(details.getAttribute('role')).toBe('textbox');
      expect(details.getAttribute('aria-readonly')).toBe('true');
      expect(details.getAttribute('aria-multiline')).toBe('true');
      expect(details.getAttribute('aria-label')).toBe('Server configuration');
      expect(details.getAttribute('dir')).toBe('ltr');
      expect(details.tabIndex).toBe(0);
      expect(details.classList.contains('chat-project-connector-definition')).toBe(true);
      expect(container.querySelector('[data-testid="chat-project-connector-host"]')).toBeNull();
      expect(container.querySelector('.chat-project-connector-name')?.textContent).toBe(server.name);
      await act(async () => container.querySelector<HTMLElement>('[data-testid="chat-connectors-other"]')?.focus());
      await act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })); });
      expect(document.activeElement === container.querySelector('[data-testid="chat-project-connector-intent"]')).toBe(true);
      await act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })); });
      expect(document.activeElement === container.querySelector('.chat-project-connector-disclosure')).toBe(true);
      await act(async () => (document.activeElement as HTMLButtonElement).click());
      await act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })); });
      expect(document.activeElement === details).toBe(true);
      for (const key of ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'PageDown', 'PageUp', 'Home', 'End', ' ', 'Enter', 'Tab']) {
        const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
        await act(async () => { details.dispatchEvent(event); });
        expect(event.defaultPrevented).toBe(false);
        expect(document.activeElement).toBe(details);
      }
      expect(calls).toEqual([]);
      const button = container.querySelector<HTMLButtonElement>('[data-testid="chat-project-connector-intent"]')!;
      expect(details.contains(button)).toBe(false);
      await act(async () => button.click());
      expect(calls).toEqual([{ id: server.id, approval: { fingerprint: 'full-definition', enabled: true } }]);
      await act(async () => { details.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
      expect(dismissed).toBe(1);
    } finally { await act(async () => root.unmount()); container.remove(); }
  });

  it('shows the parsed remote host prominently before the full URL and header names for both transports', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const host = 'tools.example.test:8443';
    try {
      for (const transport of ['HTTP', 'SSE']) {
        const definition: ProjectConnectorDefinition = { kind: 'url', url: `https://${host}/mcp?workspace=palette`, headers: ['Authorization', 'X-Workspace'] };
        const server = { id: 'project-palette', name: 'Palette tools', state: 'off' as const, project: { fingerprint: transport, host, definition, enabled: false, supported: true } };
        await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers: [server] }} defaultExpanded onAdd={() => {}} onAct={() => {}} />));
        const shownHost = container.querySelector('[data-testid="chat-project-connector-host"]')!;
        const details = container.querySelector('[data-testid="chat-project-connector-definition"]')!;
        expect(shownHost.tagName).toBe('STRONG');
        expect(shownHost.textContent).toBe(host);
        expect(shownHost.getAttribute('dir')).toBe('ltr');
        const url = details.querySelector('.chat-project-connector-value')!;
        expect(shownHost.compareDocumentPosition(url) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
        expect(url.textContent).toBe(`https://${host}/mcp?workspace=palette`);
        expect(details.textContent).toContain('Authorization\nX-Workspace');
        expect(container.textContent).toContain('Connects to');
        expect(container.textContent).toContain('Headers');
        expect(container.textContent).not.toContain(transport);
      }
    } finally { await act(async () => root.unmount()); }
  });

  it('explains an unsupported project configuration without offering approval or hiding existing connectors', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => root.render(<ConnectorsMenu agent="codex" inventory={{ servers: [{ id: 'existing', name: 'Existing tools', state: 'connected' }, { id: 'project-palette', name: 'Palette tools', state: 'off', project: { fingerprint: 'shown', supported: false, enabled: false } }] }} defaultExpanded onAdd={() => {}} onAct={() => {}} />));
      expect(container.textContent).toContain('This server configuration isn’t supported.');
      expect(container.textContent).toContain('Existing tools');
      expect(container.querySelector('.chat-project-connector-toggle')).toBeNull();
    } finally { await act(async () => root.unmount()); }
  });
  it('keeps account-managed sign-in actionable with supporting-size status and a readable external arrow', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const acted: string[] = [];
    try {
      await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers: [{ id: 'claude.ai Mobbin', name: 'claude.ai Mobbin', featured: 'mobbin', state: 'needs-sign-in', managedExternally: true }] }} onAdd={() => {}} onAct={(id) => acted.push(id)} />));
      const row = container.querySelector<HTMLElement>('[data-featured="mobbin"]')!;
      const status = row.querySelector<HTMLElement>('[data-testid="chat-connectors-state"]')!;
      expect(status.textContent).toBe('Needs sign-in');
      expect(status.style.fontSize).toBe('var(--text-supporting-size)');
      expect(row.querySelector<SVGElement>('svg:not([data-mark])')?.style.width).toBe('14px');
      await act(async () => row.click());
      expect(acted).toEqual(['claude.ai Mobbin']);
    } finally { await act(async () => root.unmount()); }
  });

  it('reads every status and action at the supporting size, in every state the menu can show', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const states = ['connected', 'starting', 'needs-sign-in', 'failed', 'off', 'adding', 'awaiting-sign-in', 'sign-in-failed'] as const;
    /* 'Add' needs an empty featured slot, 'Sign in' a signed-out one, and the loading notice no inventory at all, so no single render shows them together. */
    const renders: { label: string; inventory?: import('@studio/events').ConnectorInventory }[] = [
      { label: 'rows', inventory: { servers: states.map((state) => ({ id: state, name: state, state })) } },
      { label: 'add', inventory: { servers: [] } },
      { label: 'sign-in', inventory: { servers: [{ id: 'figma', name: 'Figma', featured: 'figma', state: 'needs-sign-in' }] } },
      { label: 'unavailable', inventory: { servers: [], unavailable: true } },
      { label: 'loading', inventory: undefined },
    ];
    const seen = new Set<string>();
    try {
      for (const { label, inventory } of renders) {
        await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={inventory} onAdd={() => {}} onAct={() => {}} defaultExpanded />));
        const menu = container.querySelector<HTMLElement>('[data-testid="chat-connectors-menu"]')!;
        const small = [...menu.querySelectorAll<HTMLElement>('[style*="font-size"]')].filter((node) => node.style.fontSize !== 'var(--text-supporting-size)');
        expect({ [label]: small.map((node) => `${node.textContent ?? ''}: ${node.style.fontSize}`) }).toEqual({ [label]: [] });
        for (const node of menu.querySelectorAll<HTMLElement>('[data-testid="chat-connectors-state"], [data-testid="chat-connectors-hint"], [role="status"]')) seen.add(node.textContent ?? '');
        for (const node of menu.querySelectorAll<HTMLElement>('[data-testid="chat-connectors-featured"]')) seen.add(node.textContent ?? '');
      }
      const everything = [...seen].join('|');
      for (const text of ['Connected', 'Starting…', 'Needs sign-in', 'Couldn’t connect', 'Off', 'Adding…', 'In your browser', 'Add', 'Sign in', 'Couldn’t load connectors. Trying again…']) {
        expect({ text, shown: everything.includes(text) }).toEqual({ text, shown: true });
      }
    } finally { await act(async () => root.unmount()); }
  });

  it('says where an account-managed tool is connected while its browser hand-off is open', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const server = { id: 'claude.ai Mobbin', name: 'claude.ai Mobbin', featured: 'mobbin' as const, managedExternally: true };
    try {
      await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers: [{ ...server, state: 'needs-sign-in' }] }} onAdd={() => {}} onAct={() => {}} />));
      expect(container.querySelector('[data-testid="chat-connectors-handoff"]')).toBeNull();
      await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers: [{ ...server, state: 'awaiting-sign-in' }] }} onAdd={() => {}} onAct={() => {}} />));
      const handoff = container.querySelector<HTMLElement>('[data-testid="chat-connectors-handoff"]')!;
      expect(handoff.textContent).toBe('Mobbin is managed in your Claude account. Connect it there, then come back.');
      expect(handoff.style.fontSize).toBe('var(--text-supporting-size)');
      await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers: [{ ...server, state: 'connected' }] }} onAdd={() => {}} onAct={() => {}} />));
      expect(container.querySelector('[data-testid="chat-connectors-handoff"]')).toBeNull();
      /* An ordinary Figma sign-in waits in the browser too, and must not be told to finish in a Claude account. */
      await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers: [{ id: 'figma', name: 'Figma', featured: 'figma', state: 'awaiting-sign-in' }] }} onAdd={() => {}} onAct={() => {}} />));
      expect(container.querySelector('[data-testid="chat-connectors-handoff"]')).toBeNull();
    } finally { await act(async () => root.unmount()); }
  });

  it('hands Escape to whoever opened it, which the list hook consumes otherwise', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let dismissed = 0;
    try {
      await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers: [] }} onAdd={() => {}} onAct={() => {}} onDismiss={() => { dismissed += 1; }} />));
      const menu = container.querySelector<HTMLElement>('[data-testid="chat-connectors-menu"]')!;
      await act(async () => { menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
      expect(dismissed).toBe(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it('names the tool in the hand-off sentence exactly as its row does, and says what is happening on both kinds of row', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const servers = [
      { id: 'claude.ai Mobbin', name: 'claude.ai Mobbin', featured: 'mobbin' as const, state: 'awaiting-sign-in' as const, managedExternally: true },
      { id: 'claude.ai Linear', name: 'claude.ai Linear', state: 'awaiting-sign-in' as const, managedExternally: true },
    ];
    try {
      await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers }} onAdd={() => {}} onAct={() => {}} defaultExpanded />));
      const featured = container.querySelector<HTMLElement>('[data-featured="mobbin"]')!;
      const other = container.querySelector<HTMLElement>('[data-testid="chat-connectors-row"]')!;
      const shown = (row: HTMLElement, part: string): string => spoken(row.querySelector(`[data-testid="chat-connectors-${part}"]`)) ?? '';
      const lines = [...container.querySelectorAll<HTMLElement>('[data-testid="chat-connectors-handoff"]')].map((node) => node.textContent);
      expect(shown(featured, 'name')).toBe('Mobbin');
      expect(shown(other, 'name')).toBe('claude.ai Linear');
      expect(lines).toEqual([
        'Mobbin is managed in your Claude account. Connect it there, then come back.',
        'claude.ai Linear is managed in your Claude account. Connect it there, then come back.',
      ]);
      expect(lines.map((line) => line?.startsWith(`${shown(featured, 'name')} `))).toEqual([true, false]);
      expect(shown(featured, 'state')).toBe(shown(other, 'state'));
      expect(shown(featured, 'state')).toBe('In your browser');
      expect(featured.querySelector<HTMLElement>('[data-testid="chat-connectors-state"]')!.style.fontSize).toBe(other.querySelector<HTMLElement>('[data-testid="chat-connectors-state"]')!.style.fontSize);
    } finally { await act(async () => root.unmount()); }
  });

  it('draws no icon on an Other tools row and acknowledges only recently added tools', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const servers = [{ id: 'docs', name: 'Documentation', state: 'connected' as const }];
    const render = async (recentIds: ReadonlySet<string>) => act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers }} recentIds={recentIds} onAdd={() => {}} onAct={() => {}} defaultExpanded />));
    try {
      await render(new Set(['docs']));
      expect(container.querySelector('button')).toBeNull();
      expect(container.textContent).not.toContain('Docs');
      expect(container.textContent).not.toContain('Frames, styles and variables');
      expect(container.textContent).not.toContain('Real app screens as reference');
      expect(container.querySelector('[data-testid="chat-connectors-row"]')?.getAttribute('data-recent')).toBe('true');
      expect(container.querySelector('[data-testid="chat-connectors-added"]')?.getAttribute('aria-label')).toBe('Added');
      expect(container.querySelectorAll('[data-testid="chat-connectors-row"] svg')).toHaveLength(1);
      await render(new Set());
      expect(container.querySelector('[data-recent="true"]')).toBeNull();
      expect(container.querySelector('[data-testid="chat-connectors-added"]')).toBeNull();
      expect(container.textContent).toContain('Documentation');
    } finally { await act(async () => root.unmount()); }
  });
  it('other rows act by ID, failed featured rows never offer sign-in, and quiet states are inert', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const acted: string[] = [];
    const servers = [
      { id: 'figma', name: 'Figma', featured: 'figma' as const, state: 'failed' as const },
      ...(['needs-sign-in', 'failed', 'connected', 'starting', 'off'] as const).map((state) => ({ id: state, name: state, state })),
    ];
    try {
      await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers }} onAdd={() => {}} onAct={(id) => acted.push(id)} defaultExpanded />));
      const figma = container.querySelector<HTMLElement>('[data-featured="figma"]')!;
      expect(figma.textContent).not.toContain('Sign in');
      await act(async () => figma.click());
      for (const row of container.querySelectorAll<HTMLElement>('[data-testid="chat-connectors-row"]')) await act(async () => row.click());
      expect(acted).toEqual(['figma', 'failed', 'needs-sign-in']);
    } finally { await act(async () => root.unmount()); }
  });

  it('retries a sign-in that did not finish, keeps browser-wait noninteractive, and shows Connected after reopening', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const added: FeaturedConnector[] = [];
    const render = async (state: import('@studio/events').ConnectorState): Promise<void> => {
      await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers: [{ id: 'alias', name: 'Alias', featured: 'figma', state }] }} onAdd={(provider) => added.push(provider)} onAct={(id) => { expect(id).toBe('alias'); added.push('figma'); }} />));
    };
    try {
      await render('awaiting-sign-in');
      const waiting = container.querySelector<HTMLElement>('[data-featured="figma"] [data-testid="chat-connectors-state"]');
      expect(spoken(waiting)).toBe('In your browser');
      /* The words replaced a spinner that announced itself; a state nobody is told about is worse than a slow one. */
      expect(waiting?.getAttribute('role')).toBe('status');
      await act(async () => container.querySelector<HTMLElement>('[data-featured="figma"]')?.click());
      expect(added).toEqual([]);
      await render('sign-in-failed');
      expect(container.querySelector('[data-featured="figma"] [data-testid="chat-connectors-state"]')?.textContent).toBe('Couldn’t connect');
      expect(container.textContent).not.toContain('Sign in');
      await act(async () => container.querySelector<HTMLElement>('[data-featured="figma"]')?.click());
      expect(added).toEqual(['figma']);
      await act(async () => root.render(null));
      await render('connected');
      expect(container.textContent).toContain('Connected');
      await act(async () => container.querySelector<HTMLElement>('[data-featured="figma"]')?.click());
      expect(added).toEqual(['figma']);
    } finally { await act(async () => root.unmount()); }
  });

  it('offers no Add before discovery, then updates an expanded menu in place', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const added: FeaturedConnector[] = [];
    const onAdd = (featured: FeaturedConnector) => { added.push(featured); };
    try {
      await act(async () => root.render(<ConnectorsMenu agent="claude" onAdd={onAdd} onAct={() => {}} />));
      expect(container.textContent).not.toContain('Add');
      expect(container.querySelector('[data-testid="chat-connectors-loading"]')).not.toBeNull();
      const servers = [{ id: 'docs', name: 'Documentation', state: 'starting' as const }];
      await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers }} onAdd={onAdd} onAct={() => {}} />));
      await act(async () => container.querySelector<HTMLElement>('[data-featured="figma"]')?.click());
      expect(added).toEqual(['figma']);
      await act(async () => container.querySelector<HTMLElement>('[data-testid="chat-connectors-other"]')?.click());
      expect(container.querySelector('[data-testid="chat-connectors-row"]')?.textContent).toContain('Starting…');
      await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers: [{ ...servers[0]!, state: 'connected' }] }} onAdd={onAdd} onAct={() => {}} />));
      expect(container.querySelector('[data-testid="chat-connectors-row"]')?.textContent).toContain('Connected');
      await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers: [], unavailable: true }} onAdd={onAdd} onAct={() => {}} />));
      expect(container.textContent).not.toContain('Add');
      expect(container.textContent).toContain('Trying again');
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});

describe('connectors menu labels and order', () => {
  it('names the agent whose connectors it lists', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      for (const [agent, heading] of [['claude', 'Claude connectors'], ['codex', 'ChatGPT connectors']] as const) {
        await act(async () => root.render(<ConnectorsMenu agent={agent} inventory={{ servers: [] }} onAdd={() => {}} onAct={() => {}} />));
        expect(container.querySelector('[data-testid="chat-connectors-menu"]')?.getAttribute('aria-label')).toBe(heading);
        expect(container.textContent).toContain(heading);
      }
    } finally { await act(async () => root.unmount()); }
  });

  it('counts the tools the Other tools hint leaves out', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const servers = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `tool-${String(index)}`, name: `Tool ${String(index)}`, state: 'connected' as const }));
    try {
      await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers: servers(3) }} onAdd={() => {}} onAct={() => {}} />));
      expect(container.querySelector('[data-testid="chat-connectors-more"]')).toBeNull();
      await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers: servers(6) }} onAdd={() => {}} onAct={() => {}} />));
      expect(container.querySelector('[data-testid="chat-connectors-hint"]')?.textContent).toBe('Tool 0, Tool 1, Tool 2');
      expect(container.querySelector('[data-testid="chat-connectors-more"]')?.textContent).toBe('+3');
    } finally { await act(async () => root.unmount()); }
  });

  it('draws a row that asks for something in the same ink as one that only reports', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const servers = (['needs-sign-in', 'failed', 'sign-in-failed', 'connected', 'starting', 'off'] as const).map((state) => ({ id: state, name: state, state }));
    try {
      await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers }} onAdd={() => {}} onAct={() => {}} />));
      const other = container.querySelector<HTMLElement>('[data-testid="chat-connectors-other-label"]')!;
      const names = [...container.querySelectorAll<HTMLElement>('[data-testid="chat-connectors-name"]'), other].map((node) => node.style.color);
      expect(names.length).toBe(9);
      expect(new Set(names)).toEqual(new Set([other.style.color]));
    } finally { await act(async () => root.unmount()); }
  });
});

describe('project tools nobody has trusted', () => {
  const tools = [
    { id: 'project-palette', name: 'Palette tools', state: 'off' as const, project: { fingerprint: 'palette', definition: commandDefinition(['npx', 'palette-mcp']), enabled: false, supported: true } },
    { id: 'project-db', name: 'design-db', state: 'off' as const, project: { fingerprint: 'db', definition: commandDefinition(['node', 'scripts/db-mcp.js']), enabled: false, supported: true } },
  ];

  it('offers one row for the whole file, with no way to turn a single tool on', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const onReview = mock(() => {});
    try {
      await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers: tools, projectTrust: { fingerprint: 'file', decided: true, trusted: false, changedSince: false } }} defaultExpanded onAdd={() => {}} onAct={() => {}} onReview={onReview} />));
      const summary = container.querySelector('[data-testid="chat-project-trust-summary"]')!;
      expect(summary.textContent).toContain('From .mcp.json');
      expect(summary.textContent).toContain('Not trusted');
      expect(summary.textContent).toContain('2 tools are off');
      expect(container.querySelector('[data-testid="chat-project-connector"]')).toBeNull();
      expect(container.querySelector('[data-testid="chat-project-connector-intent"]')).toBeNull();
      expect(container.textContent).not.toContain('Palette tools');
      await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="chat-project-trust-review"]')!.click());
      expect(onReview).toHaveBeenCalledTimes(1);
    } finally { await act(async () => root.unmount()); }
  });

  it('counts a tool the refusal has not stopped yet in that row, and leaves the person’s own connectors alone', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const running = { id: 'project-running', name: 'Still running', state: 'connected' as const, project: { fingerprint: 'running', definition: commandDefinition(['node', 'run.js']), enabled: true, supported: true } };
    const own = { id: 'figma', name: 'Figma', featured: 'figma' as const, state: 'connected' as const };
    try {
      await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers: [own, ...tools, running], projectTrust: { fingerprint: 'file', decided: true, trusted: false, changedSince: false } }} defaultExpanded onAdd={() => {}} onAct={() => {}} onReview={() => {}} />));
      expect(container.querySelector('[data-testid="chat-project-trust-summary"]')!.textContent).toContain('3 tools are off');
      expect(container.textContent).not.toContain('Still running');
      expect(container.textContent).toContain('Figma');
    } finally { await act(async () => root.unmount()); }
  });

  it('shows each tool again once the project is trusted', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => root.render(<ConnectorsMenu agent="claude" inventory={{ servers: tools, projectTrust: { fingerprint: 'file', decided: true, trusted: true, changedSince: false } }} defaultExpanded onAdd={() => {}} onAct={() => {}} onReview={() => {}} />));
      expect(container.querySelector('[data-testid="chat-project-trust-summary"]')).toBeNull();
      expect(container.querySelectorAll('[data-testid="chat-project-connector"]')).toHaveLength(2);
      expect(container.textContent).toContain('Palette tools');
    } finally { await act(async () => root.unmount()); }
  });
});

describe('connectors notice', () => {
  it('keeps opening and dismiss-only actions separate', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    let opened = 0;
    let dismissed = 0;
    try {
      await act(async () => root.render(<ConnectorsNotice onOpen={() => { opened += 1; }} onDismiss={() => { dismissed += 1; }} />));
      const buttons = container.querySelectorAll<HTMLButtonElement>('button');
      await act(async () => buttons[1]?.click());
      expect(dismissed).toBe(1);
      expect(opened).toBe(0);
      await act(async () => buttons[0]?.click());
      expect(opened).toBe(1);
      expect(dismissed).toBe(1);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
