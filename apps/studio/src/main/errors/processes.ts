import electron, { type WebContents } from 'electron';
import { GONE_REASONS, type GoneReason, type ProcessClass } from '@studio/events';
import { STARTER_SERVICE_PREFIX } from '../starter/runner.js';
import { isStudioChromeSender } from '../ipc/roles.js';
import { recordProcessExit } from './index.js';

let installed = false;

function goneReason(reason: string): GoneReason | undefined {
  return (GONE_REASONS as readonly string[]).includes(reason) ? reason as GoneReason : undefined;
}

export function installProcessCrashHooks(target = electron.app): void {
  if (installed) return;
  installed = true;
  const types = new WeakMap<WebContents, ReturnType<WebContents['getType']>>();
  target.on('web-contents-created', (_event, contents) => {
    if (!contents.isDestroyed()) types.set(contents, contents.getType());
  });
  target.on('render-process-gone', (_event, contents, details) => {
    const reason = goneReason(details.reason);
    if (reason === undefined) return;
    const type = types.get(contents) ?? (contents.isDestroyed() ? undefined : contents.getType());
    const processClass: ProcessClass = isStudioChromeSender(contents) ? 'band' : type === 'webview' ? 'frame' : type === undefined ? 'other' : 'tab';
    void recordProcessExit({ process_class: processClass, reason, exit_code: details.exitCode });
  });
  target.on('child-process-gone', (_event, details) => {
    const reason = goneReason(details.reason);
    if (reason === undefined) return;
    const starter = details.name?.startsWith(STARTER_SERVICE_PREFIX) === true;
    if (starter && reason === 'killed') return;
    const processClass: ProcessClass = details.type === 'GPU' ? 'gpu' : starter ? 'dev_server' : details.type === 'Utility' ? 'utility' : 'other';
    void recordProcessExit({ process_class: processClass, reason, exit_code: details.exitCode });
  });
}

export function resetProcessCrashHooksForTesting(): void {
  installed = false;
}
