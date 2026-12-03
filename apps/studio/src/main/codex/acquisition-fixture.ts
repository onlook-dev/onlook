import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isRecord } from '@studio/events';
import { proofSwitchOn } from '../diagnostics/gate.js';
import { devSwitches } from '../env/dev-switches.js';
import type { AcquireOptions, AcquireResult } from './acquire.js';
import { codexInstallRoot } from './paths.js';

interface AcquisitionControl {
  sourceRoot: string;
  journalPath: string;
  release: boolean;
  failuresRemaining: number;
  failureMessage?: string;
}

type ProofGlobal = typeof globalThis & { __studioCodexAcquireProof?: boolean };

function readControl(path: string): AcquisitionControl {
  const control: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!isRecord(control)
    || typeof control.sourceRoot !== 'string' || !isAbsolute(control.sourceRoot)
    || typeof control.journalPath !== 'string' || !isAbsolute(control.journalPath)
    || typeof control.release !== 'boolean'
    || typeof control.failuresRemaining !== 'number' || !Number.isSafeInteger(control.failuresRemaining) || control.failuresRemaining < 0
    || (control.failureMessage !== undefined && typeof control.failureMessage !== 'string')) {
    throw new Error('Invalid Codex acquisition fixture control');
  }
  return {
    sourceRoot: control.sourceRoot,
    journalPath: control.journalPath,
    release: control.release,
    failuresRemaining: control.failuresRemaining,
    ...(control.failureMessage === undefined ? {} : { failureMessage: control.failureMessage }),
  };
}

async function acquireFromFixture(controlPath: string, options: AcquireOptions): Promise<AcquireResult> {
  const root = codexInstallRoot(options.version, options.cacheRoot);
  const signal = options.signal;
  signal?.throwIfAborted();
  let control = readControl(controlPath);
  const journalPath = control.journalPath;
  const note = (kind: 'start' | 'failed' | 'restored'): void => {
    appendFileSync(journalPath, `${JSON.stringify({ kind, at: Date.now(), root })}\n`);
  };
  note('start');
  while (!control.release) {
    await delay(50, undefined, { signal });
    control = readControl(controlPath);
  }
  signal?.throwIfAborted();
  if (control.failuresRemaining > 0) {
    const next = `${controlPath}.next`;
    writeFileSync(next, JSON.stringify({ ...control, failuresRemaining: control.failuresRemaining - 1 }));
    renameSync(next, controlPath);
    note('failed');
    return { outcome: 'failed', failure: 'download', message: control.failureMessage ?? 'synthetic download failure' };
  }
  await mkdir(options.cacheRoot, { recursive: true });
  signal?.throwIfAborted();
  const staging = await mkdtemp(join(options.cacheRoot, '.codex-fixture-'));
  try {
    await cp(control.sourceRoot, staging, {
      recursive: true,
      filter: () => {
        signal?.throwIfAborted();
        return true;
      },
    });
    signal?.throwIfAborted();
    await rm(root, { recursive: true, force: true });
    signal?.throwIfAborted();
    renameSync(staging, root);
    note('restored');
    return { outcome: 'ok', root, bin: join(root, 'codex'), downloaded: true };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export function codexAcquisitionFixture(): ((options: AcquireOptions) => Promise<AcquireResult>) | undefined {
  delete (globalThis as ProofGlobal).__studioCodexAcquireProof;
  if (!proofSwitchOn('STUDIO_SETUP_PROOF')) return undefined;
  const controlPath = devSwitches.codexAcquireFixture;
  if (controlPath === undefined) return undefined;
  if (!isAbsolute(controlPath)) throw new Error('Codex acquisition fixture control path must be absolute');
  readControl(controlPath);
  (globalThis as ProofGlobal).__studioCodexAcquireProof = true;
  return (options) => acquireFromFixture(controlPath, options);
}
