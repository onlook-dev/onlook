import '../testing/dom.js';
import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ProjectSetupResult, VersionedProjectSetup } from '@studio/events';
import { t } from '@studio/i18n';
import { deferred, installBridge } from '../testing/bridge.js';
import { takeComplaints } from '../testing/dom.js';
import { setupSnapshot } from './fixtures.test-support.js';
import { PreviewUrlEditor } from './PreviewUrlEditor.js';
import { ProjectSetupSection } from './ProjectSetupSection.js';
import { resetProjectSetup, useProjectSetupStore } from './store.js';
import type { PreviewUrlRequest, SavePreviewUrl } from './previewUrlState.js';
import { isControlDisabled } from '../testing/disabled.js';

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  container?.remove();
  root = undefined;
  container = undefined;
  resetProjectSetup();
  expect(takeComplaints()).toEqual([]);
});

async function mount(element: React.ReactNode): Promise<void> {
  if (root === undefined) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => { root!.render(element); });
}

async function render(saved: VersionedProjectSetup, onSave: SavePreviewUrl): Promise<void> {
  await mount(<PreviewUrlEditor saved={saved} serverId="web" onSave={onSave} />);
}

function toggle(): HTMLButtonElement {
  return container!.querySelector<HTMLButtonElement>('[data-testid="project-setup-preview-web"] button[aria-expanded]')!;
}

async function open(): Promise<void> {
  await act(async () => { toggle().click(); });
}

function phase(): string | undefined {
  return container!.querySelector<HTMLElement>('[data-testid="project-setup-preview-web"]')?.dataset.phase;
}

test('the editing field keeps its visible Preview URL label', async () => {
  await render(setupSnapshot().saved!, async () => result(''));
  await open();
  expect(field().labels?.[0]?.textContent).toBe(t('projectSetup.preview.label'));
});

async function key(keyName: string): Promise<void> {
  await act(async () => { field().dispatchEvent(new KeyboardEvent('keydown', { key: keyName, bubbles: true, cancelable: true })); });
}

function field(): HTMLInputElement {
  return container!.querySelector<HTMLInputElement>('[data-testid="project-setup-preview-web"] input')!;
}

function button(): HTMLButtonElement {
  return container!.querySelector<HTMLButtonElement>('[data-testid="project-setup-preview-save-web"]')!;
}

async function edit(value: string): Promise<void> {
  await act(async () => {
    const input = field();
    input.focus();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keyup', { key: 'a', bubbles: true }));
  });
}

async function save(): Promise<void> {
  await act(async () => { button().click(); });
}

function result(previewUrl: string): ProjectSetupResult {
  const snapshot = setupSnapshot();
  snapshot.saved!.revision = 'saved-preview';
  if (previewUrl !== '') snapshot.saved!.definition.servers[0]!.previewUrl = previewUrl;
  return { ok: true, snapshot };
}

test('saves only on an explicit press, disables repeat saves, and acknowledges its broadcast before reply', async () => {
  const answer = deferred<ProjectSetupResult>();
  const calls: PreviewUrlRequest[] = [];
  const onSave: SavePreviewUrl = (request) => { calls.push(request); return answer.promise; };
  await render(setupSnapshot().saved!, onSave);
  expect(phase()).toBe('resting');
  expect(toggle().textContent).toContain('http://localhost:3000');
  expect(field().closest('[inert]')).not.toBeNull();
  await open();
  expect(document.activeElement).toBe(field());
  await edit('https://web.localhost/designs?theme=dark');
  expect(calls).toEqual([]);
  await key('Enter');
  expect(calls).toEqual([{ serverId: 'web', expectedRevision: 'saved-1', preview: { kind: 'manual', url: 'https://web.localhost/designs?theme=dark' } }]);
  expect(isControlDisabled(button())).toBe(true);
  expect(field().readOnly).toBe(true);
  expect(container!.textContent).toContain(t('projectSetup.preview.saving'));
  const setting = calls[0]!.preview;
  const reply = result(setting.kind === 'manual' ? setting.url : '');
  await render(reply.snapshot.saved!, onSave);
  expect(isControlDisabled(button())).toBe(true);
  await act(async () => { answer.settle(reply); });
  expect(phase()).toBe('resting');
  expect(toggle().textContent).toContain('https://web.localhost/designs?theme=dark');
  expect(document.activeElement).toBe(toggle());
});

test('empty plus Save clears a configured URL and never fills the field with an invented detection', async () => {
  const calls: PreviewUrlRequest[] = [];
  const saved = result('https://web.localhost/').snapshot.saved!;
  await render(saved, async (request) => { calls.push(request); return result(request.preview.kind === 'manual' ? request.preview.url : ''); });
  await open();
  await edit('');
  expect(calls).toHaveLength(0);
  await save();
  expect(calls[0]).toEqual({ serverId: 'web', expectedRevision: 'saved-preview', preview: { kind: 'port' } });
  expect(phase()).toBe('resting');
  expect(toggle().textContent).toContain('http://localhost:3000');
});

test('invalid and credential-bearing URLs show an accessible error without IPC', async () => {
  let calls = 0;
  await render(setupSnapshot().saved!, async () => { calls += 1; return result(''); });
  await open();
  for (const invalid of ['web.localhost', 'https://person:secret@web.localhost/']) {
    await edit(invalid);
    await save();
    expect(calls).toBe(0);
    expect(field().getAttribute('aria-invalid')).toBe('true');
    expect(container!.querySelector('[role="alert"]')?.textContent).toBe(t('projectSetup.preview.invalid'));
    expect(container!.textContent!.split(t('projectSetup.preview.invalid'))).toHaveLength(2);
  }
  await edit('https://web.localhost/');
  expect(field().getAttribute('aria-invalid')).not.toBe('true');
});

test('main refusals and thrown bridge errors remain visible and retryable', async () => {
  await render(setupSnapshot().saved!, async () => ({ ok: false, snapshot: setupSnapshot(), reason: t('projectSetup.failure.staleRevision') }));
  await open();
  await save();
  expect(container!.querySelector('[role="alert"]')?.textContent).toBe(t('projectSetup.failure.staleRevision'));
  expect(isControlDisabled(button())).toBe(false);
  await render(setupSnapshot().saved!, async () => { throw new Error('IPC unavailable'); });
  await save();
  expect(container!.querySelector('[role="alert"]')?.textContent).toBe(t('projectSetup.preview.unavailable'));
});

test('Escape cancels a pending save and the old acknowledgement cannot close a new edit', async () => {
  const answer = deferred<ProjectSetupResult>();
  await render(setupSnapshot().saved!, () => answer.promise);
  let dialogDismissed = false;
  container!.addEventListener('keydown', (event) => { if (event.key === 'Escape') dialogDismissed = true; });
  await open();
  await edit('https://first.localhost/');
  await save();
  await key('Escape');
  expect(dialogDismissed).toBe(false);
  expect(phase()).toBe('resting');
  expect(document.activeElement).toBe(toggle());
  await open();
  await edit('https://second.localhost/');
  await act(async () => { answer.settle(result('https://first.localhost/')); });
  expect(field().value).toBe('https://second.localhost/');
  expect(phase()).toBe('editing');
  expect(isControlDisabled(button())).toBe(false);
});

test('a competing revision invalidates the request, retains the draft, and becomes the next expected revision', async () => {
  const answer = deferred<ProjectSetupResult>();
  const calls: PreviewUrlRequest[] = [];
  const onSave: SavePreviewUrl = (request) => { calls.push(request); return answer.promise; };
  await render(setupSnapshot().saved!, onSave);
  await open();
  await edit('https://web.localhost/');
  await save();
  const competing = setupSnapshot().saved!;
  competing.revision = 'other-revision';
  competing.definition.prepare = 'bun install';
  await render(competing, onSave);
  await act(async () => { answer.settle(result('https://web.localhost/')); });
  expect(container!.textContent).toContain(t('projectSetup.preview.changed'));
  expect(phase()).toBe('refused');
  expect(field().value).toBe('https://web.localhost/');
  await save();
  expect(calls[1]!.expectedRevision).toBe('other-revision');
});

test('unmount retires a save before its promise resolves', async () => {
  const answer = deferred<ProjectSetupResult>();
  await render(setupSnapshot().saved!, () => answer.promise);
  await open();
  await edit('https://web.localhost/');
  await save();
  await mount(null);
  await act(async () => { answer.settle(result('https://web.localhost/')); });
  expect(container!.textContent).toBe('');
  await render(setupSnapshot().saved!, async () => result(''));
  expect(field().value).toBe('');
  expect(phase()).toBe('resting');
});

test('Project settings injects only the Preview URL bridge operation and leaves Ask unchanged', async () => {
  const calls: PreviewUrlRequest[] = [];
  installBridge({ projectSetupPreviewUrl: async (request) => { calls.push(request); return result(request.preview.kind === 'manual' ? request.preview.url : ''); } });
  useProjectSetupStore.setState({ read: { kind: 'ready', snapshot: setupSnapshot() }, ask: 'sent' });
  await mount(<ProjectSetupSection />);
  await open();
  await edit('https://web.localhost/start?mode=design');
  await save();
  expect(calls).toEqual([{ serverId: 'web', expectedRevision: 'saved-1', preview: { kind: 'manual', url: 'https://web.localhost/start?mode=design' } }]);
  expect(useProjectSetupStore.getState().ask).toBe('sent');
  expect(phase()).toBe('resting');
  expect(toggle().textContent).toContain('https://web.localhost/start?mode=design');
});

test('shows a resolved detected URL with its label, outside the manual field, without saving it', async () => {
  const calls: PreviewUrlRequest[] = [];
  installBridge({ projectSetupPreviewUrl: async (request) => {
    calls.push(request);
    const cleared = result('');
    cleared.snapshot.previews = { web: { kind: 'detected', port: 3000, url: 'https://web.localhost/updated' } };
    return cleared;
  } });
  const snapshot = setupSnapshot();
  snapshot.previews = { web: { kind: 'detected', port: 3000, url: 'https://web.localhost/design?mode=dark' } };
  useProjectSetupStore.setState({ read: { kind: 'ready', snapshot }, ask: 'idle' });
  await mount(<ProjectSetupSection />);
  const detected = container!.querySelector('[data-preview-source="detected"]');
  expect(detected?.textContent).toContain(t('projectSetup.preview.detected'));
  expect(detected?.textContent).toContain('https://web.localhost/design?mode=dark');
  expect(field().value).toBe('');
  expect(calls).toEqual([]);
  await open();
  await edit('https://manual.localhost/draft');
  await act(async () => {
    useProjectSetupStore.setState({ read: { kind: 'ready', snapshot: {
      ...snapshot, previews: { web: { kind: 'detected', port: 3000, url: 'https://web.localhost/updated' } },
    } } });
  });
  expect(field().value).toBe('https://manual.localhost/draft');
  expect(toggle().textContent).toContain('https://web.localhost/updated');
  expect(calls).toEqual([]);
  await edit('');
  await save();
  expect(calls).toEqual([{ serverId: 'web', expectedRevision: 'saved-1', preview: { kind: 'port' } }]);
  expect(phase()).toBe('resting');
  expect(toggle().textContent).toContain('https://web.localhost/updated');
});

test('does not tag a manual or numeric-port claim as detected', async () => {
  for (const preview of [{ kind: 'manual', port: 3000, url: 'https://web.localhost/' }, { kind: 'port', port: 3000 }] as const) {
    await mount(<PreviewUrlEditor saved={setupSnapshot().saved!} serverId="web" preview={preview} onSave={async () => result('')} />);
    expect(container!.querySelector('[data-preview-source="detected"]')).toBeNull();
  }
});

for (const heldBy of ['another-project', 'api-server']) for (const manual of [false, true]) test(`shows a conflicted URL without exposing ${heldBy} until the next snapshot resolves it (manual: ${String(manual)})`, async () => {
  const snapshot = setupSnapshot();
  const url = 'https://preview.example.test/design?mode=dark';
  if (manual) snapshot.saved!.definition.servers[0]!.previewUrl = url;
  snapshot.previews = { web: { kind: 'conflict', port: 3000, url, heldBy } };
  useProjectSetupStore.setState({ read: { kind: 'ready', snapshot }, ask: 'idle' });
  await mount(<ProjectSetupSection />);
  const conflict = () => container!.querySelector('[data-testid="project-setup-preview-conflict-web"]');
  expect(conflict()?.textContent).toContain(url);
  const note = t(heldBy === 'another-project' ? 'projectSetup.preview.runningConflict' : 'projectSetup.preview.serverConflict', { url });
  expect(conflict()?.textContent).toContain(note);
  expect(conflict()?.textContent).not.toContain(heldBy);
  expect(toggle().textContent).toContain('http://localhost:3000');
  expect(container!.querySelector('[data-preview-source="detected"]')).toBeNull();
  await open();
  expect(field().value).toBe(manual ? url : '');
  await edit('https://draft.example.test/');
  expect(conflict()).not.toBeNull();
  await act(async () => {
    useProjectSetupStore.setState({ read: { kind: 'ready', snapshot: {
      ...snapshot, previews: { web: { kind: manual ? 'manual' : 'detected', port: 3000, url } },
    } } });
  });
  expect(conflict()).toBeNull();
  expect(container!.textContent).not.toContain(note);
  expect(field().value).toBe('https://draft.example.test/');
});
