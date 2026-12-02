import electron from 'electron';
import { GONE_REASONS, type GoneReason, type ProcessClass, type ProcessGone } from '@studio/events';
import { STARTER_SERVICE_PREFIX } from '../starter/runner.js';
import { tabHost } from '../tabs/host.js';
import { recordProcessExit } from './index.js';

let installed = false;

function goneReason(reason: string): GoneReason | undefined {
  return (GONE_REASONS as readonly string[]).includes(reason) ? reason as GoneReason : undefined;
}

function utilityService(...names: (string | undefined)[]): NonNullable<ProcessGone['utility_service']> {
  for (const name of names) {
    if (name?.startsWith(STARTER_SERVICE_PREFIX) === true) return 'dev_server';
    switch (name) {
      case 'onlook-machine-check': return 'machine_check';
      case 'network.mojom.NetworkService': return 'network';
      case 'audio.mojom.AudioService': return 'audio';
      case 'video_capture.mojom.VideoCaptureService': return 'video_capture';
      case 'storage.mojom.StorageService': return 'storage';
    }
  }
  return 'unknown';
}

export function installProcessCrashHooks(target = electron.app, defersStartupCrash = (id: number) => tabHost()?.defersStartupCrash(id) === true): void {
  if (installed) return;
  installed = true;
  target.on('render-process-gone', (_event, contents, details) => {
    const reason = goneReason(details.reason);
    if (reason === undefined) return;
    const processClass: ProcessClass = contents.getType() === 'webview' ? 'frame' : tabHost()?.isBandContents(contents.id) === true ? 'band' : 'tab';
    void recordProcessExit({ process_class: processClass, reason, exit_code: details.exitCode }, processClass === 'tab' && reason === 'crashed' && defersStartupCrash(contents.id));
  });
  target.on('child-process-gone', (_event, details) => {
    const reason = goneReason(details.reason);
    if (reason === undefined) return;
    const service = details.type === 'Utility' ? utilityService(details.name, details.serviceName) : undefined;
    const starter = service === 'dev_server';
    if (starter && reason === 'killed') return;
    const processClass: ProcessClass = details.type === 'GPU' ? 'gpu' : starter ? 'dev_server' : details.type === 'Utility' ? 'utility' : 'other';
    void recordProcessExit({
      process_class: processClass, reason, exit_code: details.exitCode,
      ...(service === undefined ? {} : { utility_service: service }),
    });
  });
}

export function resetProcessCrashHooksForTesting(): void {
  installed = false;
}
