import { afterEach, expect, test } from 'bun:test';
import { NO_FOCUS_TO_RETURN, takeComplaints } from '../testing/dom.js';
import { act, memo } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { installBridge } from '../testing/bridge.js';
import { t } from '@studio/i18n';
import { ConnectFlowProvider } from './ConnectFlow.js';
import { useConnectFlow } from './connectFlowContext.js';

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  container?.remove();
  root = undefined;
  container = undefined;
  expect(takeComplaints()).toEqual([]);
});

test('a parent render does not notify project connection consumers', async () => {
  installBridge({ onWorkspaceCreated: () => () => {} });
  let renders = 0;
  const Consumer = memo(function Consumer() {
    useConnectFlow();
    renders += 1;
    return null;
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<ConnectFlowProvider><Consumer /></ConnectFlowProvider>); });
  const mounted = renders;
  for (let move = 0; move < 10; move += 1) {
    await act(async () => { root!.render(<ConnectFlowProvider><Consumer /></ConnectFlowProvider>); });
  }
  expect(renders).toBe(mounted);
});

test('the Canvas refusal is named by its single focused heading and Close dismisses it', async () => {
  installBridge({ onWorkspaceCreated: () => () => {} });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <ConnectFlowProvider creating={{ kind: 'refused', sourceRepoName: 'Lemonade', reason: 'no-base-ref' }}>
        <div>Canvas</div>
      </ConnectFlowProvider>,
    );
  });
  const dialog = document.querySelector<HTMLDialogElement>('[data-testid="connect-dialog"]')!;
  const heading = dialog.querySelector('h2')!;
  expect(dialog.open).toBe(true);
  expect(dialog.querySelectorAll('h1,h2,h3,h4,h5,h6')).toHaveLength(1);
  expect(heading.textContent).toBe(t('workspace.refused.noBaseRef.title'));
  expect(dialog.getAttribute('aria-labelledby')).toBe(heading.id);
  expect(document.getElementById(dialog.getAttribute('aria-describedby') ?? '')?.textContent).toBe(t('workspace.refused.noBaseRef.body'));
  expect(document.activeElement).toBe(heading);
  expect(dialog.querySelector('[data-testid="workspace-start-blank"]')).toBeNull();
  await act(async () => { dialog.querySelector<HTMLButtonElement>('[data-testid="workspace-refused-dismiss"]')!.click(); });
  expect(dialog.open).toBe(false);
  expect(takeComplaints()).toEqual([expect.stringMatching(NO_FOCUS_TO_RETURN)]);
});
