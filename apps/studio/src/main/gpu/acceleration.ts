import { join } from 'node:path';
import { isRecord } from '@studio/events';
import { ownsUserState } from '../env/dev-switches.js';
import { isWindows } from '../env/platform.js';
import { readStateFile, writeStateFile } from '../state/file.js';
import { stateRoot } from '../state/root.js';

const RECORD_VERSION = 1;

export type AccelerationMode = 'hardware' | 'software';

export type StoredAcceleration =
  | { kind: 'none' }
  | { kind: 'unreadable' }
  | { kind: 'software'; appVersion: string };

export interface AccelerationDecision {
  mode: AccelerationMode;
  canEscalate: boolean;
}

function accelerationRecordPath(): string {
  return join(stateRoot(), 'gpu-acceleration');
}

export function decideAcceleration(stored: StoredAcceleration, platform: NodeJS.Platform, appVersion: string): AccelerationDecision {
  // An unreadable record may already hold one escalation, and escalating over it relaunches every launch.
  if (stored.kind === 'unreadable') return { mode: 'hardware', canEscalate: false };
  if (stored.kind === 'software' && stored.appVersion === appVersion) return { mode: 'software', canEscalate: false };
  return { mode: 'hardware', canEscalate: isWindows(platform) };
}

export function readStoredAcceleration(path = accelerationRecordPath(), env?: NodeJS.ProcessEnv): StoredAcceleration {
  if (!ownsUserState(env)) return { kind: 'unreadable' };
  try {
    const file = readStateFile(path, RECORD_VERSION);
    if (file.kind === 'missing') return { kind: 'none' };
    if (file.kind !== 'data' || !isRecord(file.data)) return { kind: 'unreadable' };
    const { mode, appVersion } = file.data;
    if (mode !== 'software' || typeof appVersion !== 'string' || appVersion.length === 0 || appVersion.length > 80) return { kind: 'unreadable' };
    return { kind: 'software', appVersion };
  } catch {
    return { kind: 'unreadable' };
  }
}

export function rememberSoftwareAcceleration(appVersion: string, path = accelerationRecordPath(), env?: NodeJS.ProcessEnv): boolean {
  if (!ownsUserState(env)) return false;
  try {
    return writeStateFile(path, RECORD_VERSION, { mode: 'software', appVersion });
  } catch {
    return false;
  }
}
