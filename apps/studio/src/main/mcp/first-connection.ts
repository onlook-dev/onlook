import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AGENT_APP_IDS } from '@studio/events';
import { writeAtomicFile } from '../fs-atomic.js';
import { log } from '../log/index.js';
import { kindOf, telemetryKind, type ClientKind } from './clients.js';
import { appOfClient, type Approval } from './local-auth.js';

const logger = log('mcp');

const LAST_WRITE_EVERY_MS = 60_000;
const MAX_SESSIONS = 256;
/** How long after its first recorded connection an app still counts as just set up. */
const JUST_SET_UP_MS = 60 * 60_000;
const ANTIGRAVITY_CLIENT = 'https://antigravity.google/';

export function appKeyOf(kind: ClientKind, clientName?: string): string {
  const shown = telemetryKind(kind);
  if (shown !== 'other') return shown;
  const named = (clientName ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return named === '' ? 'other' : `other:${named}`;
}

export const appKeyOfClient = (clientName: string): string => appKeyOf(kindOf(clientName), clientName);

/** An approval is the app it names: one Onlook knows by its client id, else the name it signed in under, as its connections name it. */
export function appKeyOfApproval(approval: Pick<Approval, 'clientId' | 'label'>): string {
  return appOfClient(approval.clientId) ?? (approval.clientId.startsWith(ANTIGRAVITY_CLIENT) ? 'gemini' : appKeyOf('other', approval.label));
}

interface Seen {
  first: number;
  last: number;
  firstCall?: number;
}

type Apps = Record<string, Seen>;

/** When the record began, and whether every app that ever connected on this Mac is in it. */
interface Began {
  at: number;
  hasEveryApp: boolean;
}

/** `unrecorded`: not in the record, which began after apps could already connect. */
export type Arrival = 'new' | 'unrecorded' | 'returning';

const isSeen = (value: unknown): value is Seen => {
  if (typeof value !== 'object' || value === null) return false;
  const seen = value as Record<string, unknown>;
  return typeof seen['first'] === 'number' && typeof seen['last'] === 'number' && (seen['firstCall'] === undefined || typeof seen['firstCall'] === 'number');
};

const isBegan = (value: unknown): value is Began => typeof value === 'object' && value !== null && typeof (value as Began).at === 'number' && typeof (value as Began).hasEveryApp === 'boolean';

interface Seed {
  keys: readonly string[];
  /** Apps may have connected on this Mac before the record began. */
  wasInUse: boolean;
}

export interface ConnectedAppsOptions {
  store: string;
  now?: () => number;
  seed: () => Seed;
}

export interface ConnectedApps {
  connected: (key: string) => Arrival;
  /** Records the app's first answered call; true when it is that call and the app was just set up. */
  answeredFirstCall: (key: string) => boolean;
  began: () => Began;
  apps: () => Apps;
}

export function createConnectedApps(options: ConnectedAppsOptions): ConnectedApps {
  const now = options.now ?? Date.now;
  let apps: Apps = {};
  let began: Began = { at: now(), hasEveryApp: false };
  let isReadable = true;
  if (existsSync(options.store)) {
    try {
      const read = JSON.parse(readFileSync(options.store, 'utf8')) as { apps?: unknown; began?: unknown };
      if (typeof read.apps === 'object' && read.apps !== null) apps = Object.fromEntries(Object.entries(read.apps).filter((entry): entry is [string, Seen] => isSeen(entry[1])));
      if (isBegan(read.began)) began = read.began;
    } catch {
      isReadable = false;
      logger.warn('mcp connected apps unreadable, left as it is');
    }
  } else {
    const seed = options.seed();
    began = { at: began.at, hasEveryApp: !seed.wasInUse && seed.keys.length === 0 };
    for (const key of seed.keys) apps[key] = { first: began.at, last: began.at, firstCall: began.at };
    persist();
  }

  function persist(): void {
    if (!isReadable) return;
    try {
      writeAtomicFile(options.store, `${JSON.stringify({ began, apps }, null, 2)}\n`, { mode: 0o600 });
    } catch (error) {
      logger.warn('mcp connected apps not written', { error: error instanceof Error ? error.message : 'unknown' });
    }
  }

  return {
    connected: (key) => {
      if (!isReadable) return 'returning';
      const at = now();
      const seen = apps[key];
      if (seen === undefined) {
        apps = { ...apps, [key]: { first: at, last: at } };
        persist();
        return began.hasEveryApp ? 'new' : 'unrecorded';
      }
      if (at - seen.last >= LAST_WRITE_EVERY_MS) {
        apps = { ...apps, [key]: { ...seen, last: at } };
        persist();
      }
      return 'returning';
    },
    answeredFirstCall: (key) => {
      if (!isReadable) return false;
      const at = now();
      const seen = apps[key] ?? { first: at, last: at };
      if (seen.firstCall !== undefined) return false;
      apps = { ...apps, [key]: { ...seen, last: at, firstCall: at } };
      persist();
      return at - seen.first < JUST_SET_UP_MS;
    },
    began: () => ({ ...began }),
    apps: () => structuredClone(apps),
  };
}

export interface RecordPlaces {
  /** Onlook's data folder. */
  root: string;
  /** The local server's connection file, which a launch that served agents left behind. */
  connectionFile: string;
}

/** The record as Onlook keeps it: apps already signed in or set up are seeded, and the record is whole only on a Mac where no agent app could have connected yet. */
export function connectedAppsIn(places: RecordPlaces, read: { approvals: () => readonly Approval[]; hasOnboarded: () => boolean }, now?: () => number): ConnectedApps {
  const records = join(places.root, 'agent-apps');
  return createConnectedApps({
    store: join(places.root, 'mcp-connected-apps.json'),
    ...(now === undefined ? {} : { now }),
    seed: () => {
      const keys = [
        ...read.approvals().map(appKeyOfApproval),
        ...AGENT_APP_IDS.filter((id) => existsSync(join(records, `${id}.json`))).map((id) => (id === 'antigravity' ? 'gemini' : id)),
      ];
      return { keys: [...new Set(keys)], wasInUse: read.hasOnboarded() || existsSync(places.connectionFile) || existsSync(records) };
    },
  });
}

interface SessionApp {
  key: string;
  label: string | undefined;
}

export type Front = { kind: 'onboarding' } | { kind: 'projects'; count: number } | { kind: 'project'; name: string; project: string } | { kind: 'no-window' };

export interface FirstRepliesOptions {
  /** Off: no reply carries the paragraph, and no app's first reply is spent. */
  isOn: () => boolean;
  front: () => Front;
}

export interface FirstReplies {
  connected: (sessionId: string, app: SessionApp) => Arrival;
  seated: (seat: string, app: SessionApp) => void;
  /** The paragraph for this session's reply, once per app and only while the app was just set up; never throws. */
  firstReply: (sessionId: string, mac: string) => string | undefined;
  ended: (sessionId: string) => void;
}

export function createFirstReplies(record: ConnectedApps, options: FirstRepliesOptions): FirstReplies {
  const waiting = new Map<string, SessionApp>();
  const seats = new Set<string>();
  const hold = (sessionId: string, app: SessionApp): void => {
    waiting.set(sessionId, app);
    while (waiting.size > MAX_SESSIONS) waiting.delete(waiting.keys().next().value!);
  };
  const frontOrNone = (): Front | undefined => {
    try {
      return options.front();
    } catch (error) {
      logger.warn('mcp first reply without what is in front', { error: error instanceof Error ? error.message : 'unknown' });
      return undefined;
    }
  };
  return {
    connected: (sessionId, app) => {
      const arrival = record.connected(app.key);
      hold(sessionId, app);
      return arrival;
    },
    seated: (seat, app) => {
      if (seats.has(seat)) return;
      seats.add(seat);
      while (seats.size > MAX_SESSIONS) seats.delete(seats.values().next().value!);
      record.connected(app.key);
      hold(seat, app);
    },
    firstReply: (sessionId, mac) => {
      try {
        if (!options.isOn()) return undefined;
        const app = waiting.get(sessionId);
        if (app === undefined) return undefined;
        waiting.delete(sessionId);
        if (!record.answeredFirstCall(app.key)) return undefined;
        const began = record.began();
        return firstConnectionText({ label: app.label, ...(began.hasEveryApp ? {} : { recordSince: began.at }) }, mac, frontOrNone());
      } catch (error) {
        logger.warn('mcp first reply not given', { error: error instanceof Error ? error.message : 'unknown' });
        return undefined;
      }
    },
    ended: (sessionId) => {
      waiting.delete(sessionId);
    },
  };
}

function localDate(at: number): string {
  const date = new Date(at);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
}

function firstConnectionText(app: { label?: string | undefined; recordSince?: number }, mac: string, front: Front | undefined): string {
  const name = app.label ?? 'this app';
  const opening =
    app.recordSince === undefined
      ? `Onlook has no record of ${name} connecting on ${mac} before, so the person most likely just set you up and is watching Onlook for a sign that you're there.`
      : `Onlook has no record of ${name} connecting on ${mac} since ${localDate(app.recordSince)}, when it began recording connections, so the person may have just set you up and may be watching Onlook for a sign that you're there.`;
  switch (front?.kind) {
    case 'project':
      return `${opening} Onlook is showing the Project "${front.name}" (${front.project}). A call that names it puts your cursor on its first Frame, where they'll see it. point_at adds a short line beside the cursor.`;
    case 'projects':
      return `${opening} Onlook is showing its Projects screen, with ${String(front.count)} ${front.count === 1 ? 'Project' : 'Projects'}. Nothing you do shows there until you open a Project or make one.`;
    case 'onboarding':
      return `${opening} Onlook is still on its first-run setup, which now tells them you're connected.`;
    case 'no-window':
      return `${opening} Onlook has no window open.`;
    case undefined:
      return opening;
  }
}
