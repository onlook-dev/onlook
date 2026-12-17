import { describe, expect, it } from 'bun:test';
import type { HarnessId, ProjectSetupSnapshot, StartHold, StudioEvent } from '@studio/events';
import { createAppServerTurnState, handleAppServerFrame } from '../agent-host/appserver/translate.js';
import { EventLog } from '../agent-host/event-log.js';
import { createStartHoldRoute, createStartHolds, setupUsable, shownHold } from './start-hold.js';

const SNAPSHOT: ProjectSetupSnapshot = { saved: null, verified: null, state: 'idle', failure: null };
const SIGNED_OUT: StartHold = { harness: 'claude', reason: 'signed-out', hasLocalAgentApp: false };

describe('the hold a Project’s views are told (ONL-3732)', () => {
  it('rides every snapshot a view reads or is sent, and is sent again only when it changed', () => {
    let hold: StartHold | null = SIGNED_OUT;
    const sent: { cwd: string; snapshot: ProjectSetupSnapshot }[] = [];
    const route = createStartHoldRoute({
      hold: () => hold,
      send: (cwd, snapshot) => sent.push({ cwd, snapshot }),
      open: () => ['/workspaces/a'],
      read: () => SNAPSHOT,
    });
    expect(route.dress('/workspaces/a', SNAPSHOT)).toEqual({ ...SNAPSHOT, startHold: SIGNED_OUT });
    route.factsChanged();
    expect(sent).toEqual([]);
    hold = null;
    route.factsChanged();
    route.factsChanged();
    expect(sent).toEqual([{ cwd: '/workspaces/a', snapshot: { ...SNAPSHOT, startHold: null } }]);
    route.changed('/workspaces/a', { ...SNAPSHOT, state: 'running' });
    expect(sent.at(-1)).toEqual({ cwd: '/workspaces/a', snapshot: { ...SNAPSHOT, state: 'running', startHold: null } });
  });

  it('tells nothing to a view whose Project the registry no longer holds', () => {
    const sent: string[] = [];
    const route = createStartHoldRoute({ hold: () => SIGNED_OUT, send: (cwd) => sent.push(cwd), open: () => ['/workspaces/gone'], read: () => undefined });
    route.factsChanged();
    expect(sent).toEqual([]);
  });
});

const A = '/workspaces/a';
const B = '/workspaces/b';
type Row = Partial<StudioEvent> & Pick<StudioEvent, 'type'>;
const row = (cwd: string, event: Row): StudioEvent =>
  ({ sessionId: 's', cwd, eventId: 'e', seq: 1, ts: 0, ...event }) as StudioEvent;
const failed = (cwd: string, code: string): StudioEvent => row(cwd, { type: 'session.error', message: '', code } as Row);
const ended = (cwd: string, isError: boolean, stopReason = 'success', turnId = 't1'): StudioEvent => row(cwd, { type: 'turn.ended', turnId, isError, stopReason } as Row);
const said = (cwd: string, turnId: string, origin: 'user' | 'studio', hidden?: true): StudioEvent =>
  row(cwd, { type: 'message.user', turnId, text: 'x', origin, ...(hidden === undefined ? {} : { hidden }) } as Row);

describe('a Project held by what its agent’s start turn showed (ONL-3732)', () => {
  const holds = (isWsl: (cwd: string) => boolean = () => false) => {
    const store = createStartHolds({ isWsl });
    let told = 0;
    store.subscribe(() => { told += 1; });
    /** What `studioPrompt` does: the start prompt's own row lands while the send is under way. */
    const start = (cwd: string, harness: HarnessId, turnId = 't1'): void => {
      const sent = store.beginStart(cwd);
      store.observe(cwd, harness, said(cwd, turnId, 'studio'));
      sent();
    };
    return { store, start, told: () => told };
  };

  it.each([
    ['unauthenticated', 'signed-out'],
    ['cli_missing', 'not-installed'],
  ] as const)('holds a Project whose start turn failed with %s', (code, reason) => {
    const { store, start, told } = holds();
    start(A, 'claude');
    store.observe(A, 'claude', failed(A, code));
    expect(store.read(A, 'claude')).toEqual({ harness: 'claude', reason });
    expect(store.read(B, 'claude')).toBeNull();
    expect(told()).toBe(1);
  });

  it('holds when Claude’s failed turn ends before its error is logged, as its catch path does', () => {
    const { store, start } = holds();
    start(A, 'claude');
    store.observe(A, 'claude', ended(A, true, 'provider_error'));
    store.observe(A, 'claude', failed(A, 'unauthenticated'));
    expect(store.read(A, 'claude')).toEqual({ harness: 'claude', reason: 'signed-out' });
  });

  it('holds when Codex refuses the start turn: the error lands before the turn’s end', () => {
    const { store } = holds();
    const events: StudioEvent[] = [];
    const log = new EventLog({ sessionId: 's', cwd: A, emit: (event) => { events.push(event); store.observe(A, 'codex', event); } });
    const sent = store.beginStart(A);
    log.beginTurn('studio');
    log.push({ type: 'message.user', turnId: log.turnId, messageId: 'm', text: 'start', origin: 'studio' });
    sent();
    handleAppServerFrame(log, { method: 'turn/started', params: { turn: { id: 't1' } } }, createAppServerTurnState(), {});
    handleAppServerFrame(log, {
      method: 'turn/completed',
      params: { turn: { id: 't1', status: 'failed', error: { message: 'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header', codexErrorInfo: 'other' } } },
    }, createAppServerTurnState(), {});
    expect(events.filter((event) => event.type === 'session.error' || event.type === 'turn.ended').map((event) => event.type)).toEqual(['session.error', 'turn.ended']);
    expect(store.read(A, 'codex')).toEqual({ harness: 'codex', reason: 'signed-out' });
  });

  it('never holds for an agent that crashed: spawn_failed says nothing about whether it can run', () => {
    const { store, start, told } = holds();
    start(A, 'claude');
    store.observe(A, 'claude', failed(A, 'spawn_failed'));
    store.observe(A, 'claude', ended(A, true, 'provider_error'));
    expect(store.read(A, 'claude')).toBeNull();
    expect(told()).toBe(0);
  });

  it.each(['credential_rejected', 'billing_error', 'usage_limit_exceeded', 'api_error', 'unknown'])('never holds for %s: signing in would not start it', (code) => {
    const { store, start, told } = holds();
    start(A, 'claude');
    store.observe(A, 'claude', failed(A, code));
    expect(store.read(A, 'claude')).toBeNull();
    expect(told()).toBe(0);
  });

  it('never holds for a sign-out in a chat turn, which keeps the usual sign-in notices', () => {
    const { store, start } = holds();
    store.observe(A, 'claude', said(A, 't1', 'user'));
    store.observe(A, 'claude', failed(A, 'unauthenticated'));
    expect(store.read(A, 'claude')).toBeNull();
    start(B, 'claude');
    store.observe(B, 'claude', ended(B, false));
    store.observe(B, 'claude', said(B, 't2', 'user'));
    store.observe(B, 'claude', failed(B, 'unauthenticated'));
    expect(store.read(B, 'claude')).toBeNull();
    const C = '/workspaces/c';
    start(C, 'claude');
    store.observe(C, 'claude', failed(C, 'api_error'));
    store.observe(C, 'claude', ended(C, true, 'provider_error'));
    store.observe(C, 'claude', said(C, 't2', 'user'));
    store.observe(C, 'claude', failed(C, 'unauthenticated'));
    expect(store.read(C, 'claude')).toBeNull();
  });

  it('never holds for a chat turn in a new session that reuses the failed start turn’s id', () => {
    const { store, start } = holds();
    start(A, 'claude');
    store.observe(A, 'claude', failed(A, 'api_error'));
    store.observe(A, 'claude', ended(A, true, 'provider_error'));
    const next = (event: StudioEvent): StudioEvent => ({ ...event, sessionId: 's2' });
    store.observe(A, 'codex', next(said(A, 't1', 'user')));
    store.observe(A, 'codex', next(failed(A, 'unauthenticated')));
    store.observe(A, 'codex', next(ended(A, true, 'provider_error')));
    expect(store.read(A, 'codex')).toBeNull();
  });

  it('never holds for an error no start turn sent: one with no turn, and Studio’s other prompts', () => {
    const { store } = holds();
    store.observe(A, 'claude', failed(A, 'unauthenticated'));
    expect(store.read(A, 'claude')).toBeNull();
    store.beginStart(B)();
    store.observe(B, 'claude', said(B, 't1', 'studio'));
    store.observe(B, 'claude', failed(B, 'unauthenticated'));
    expect(store.read(B, 'claude')).toBeNull();
  });

  it('never holds for an error after the start turn ended well, with no turn since', () => {
    const { store, start } = holds();
    start(A, 'claude');
    store.observe(A, 'claude', ended(A, false));
    store.observe(A, 'claude', failed(A, 'unauthenticated'));
    expect(store.read(A, 'claude')).toBeNull();
  });

  it('never holds a Project inside WSL, whose agent Settings cannot sign in', () => {
    const { store, start } = holds((cwd) => cwd === A);
    start(A, 'codex');
    start(B, 'codex');
    store.observe(A, 'codex', failed(A, 'unauthenticated'));
    store.observe(B, 'codex', failed(B, 'unauthenticated'));
    expect(store.read(A, 'codex')).toBeNull();
    expect(store.read(B, 'codex')).toEqual({ harness: 'codex', reason: 'signed-out' });
  });

  it('shows a hold only while the Project still runs the agent that was held', () => {
    const { store, start } = holds();
    start(A, 'codex');
    store.observe(A, 'codex', failed(A, 'unauthenticated'));
    expect(store.read(A, 'claude')).toBeNull();
    expect(store.read(A, 'codex')).not.toBeNull();
  });

  it('lets go once a turn in the Project ends without an error, but not on a Stop or a failure', () => {
    const { store, start, told } = holds();
    start(A, 'claude');
    store.observe(A, 'claude', failed(A, 'unauthenticated'));
    store.observe(A, 'claude', ended(A, true, 'provider_error'));
    store.observe(A, 'claude', ended(A, false, 'interrupted'));
    expect(store.read(A, 'claude')).not.toBeNull();
    store.observe(A, 'claude', ended(A, false));
    expect(store.read(A, 'claude')).toBeNull();
    expect(told()).toBe(2);
  });

  it('lets go when a new start is sent, so a later failure is never read as held', () => {
    const { store, start, told } = holds();
    start(A, 'claude');
    store.observe(A, 'claude', failed(A, 'unauthenticated'));
    store.beginStart(A)();
    expect(store.read(A, 'claude')).not.toBeNull();
    start(A, 'claude', 't2');
    expect(store.read(A, 'claude')).toBeNull();
    expect(told()).toBe(2);
    store.observe(A, 'claude', failed(A, 'api_error'));
    expect(store.read(A, 'claude')).toBeNull();
  });

  it('lets go of every Project its agent held on any usable verdict, the first one heard included', () => {
    const { store, start } = holds();
    start(A, 'claude');
    start(B, 'codex');
    store.observe(A, 'claude', failed(A, 'unauthenticated'));
    store.observe(B, 'codex', failed(B, 'unauthenticated'));
    store.setupSettled('codex', false);
    expect(store.read(B, 'codex')).not.toBeNull();
    store.setupSettled('claude', true);
    expect(store.read(A, 'claude')).toBeNull();
    expect(store.read(B, 'codex')).not.toBeNull();
    store.setupSettled('codex', true);
    store.setupSettled('codex', true);
    expect(store.read(B, 'codex')).toBeNull();
  });

  it('never sets a hold from a setup verdict', () => {
    const { store, told } = holds();
    store.setupSettled('codex', true);
    store.setupSettled('codex', false);
    expect(store.read(A, 'codex')).toBeNull();
    expect(told()).toBe(0);
  });
});

describe('where a hold shows: only where a Start asks the Project’s own agent (ONL-3732)', () => {
  const held = { harness: 'claude', reason: 'signed-out', hasLocalAgentApp: false } as const;
  const none = { hasSavedSetup: false, isStarterServed: false, isShownInPlace: false };

  it('shows the hold on a Project its agent starts', () => {
    expect(shownHold(none, () => held)).toEqual(held);
  });

  it.each([
    ['a saved setup', { ...none, hasSavedSetup: true }],
    ['Onlook’s starter', { ...none, isStarterServed: true }],
    ['a folder shown in place', { ...none, isShownInPlace: true }],
  ])('shows none where %s starts without the agent', (_label, facts) => {
    expect(shownHold(facts, () => held)).toBeNull();
  });
});

describe('which setup verdicts count as settled and usable (ONL-3732)', () => {
  it('reads Claude signed in as usable, a settled refusal as not, and a check under way as nothing yet', () => {
    expect(setupUsable('claude', 'signed-in')).toBe(true);
    for (const status of ['signed-out', 'failed', 'verification-failed'] as const) expect(setupUsable('claude', status)).toBe(false);
    for (const status of ['idle', 'checking', 'verifying', 'signing-in', 'awaiting-code'] as const) expect(setupUsable('claude', status)).toBeUndefined();
  });

  it('reads Codex ready as usable, a settled refusal as not, and work under way as nothing yet', () => {
    expect(setupUsable('codex', 'ready')).toBe(true);
    for (const status of ['signed-out', 'failed', 'broken', 'unsupported', 'outdated'] as const) expect(setupUsable('codex', status)).toBe(false);
    for (const status of ['idle', 'checking', 'validating', 'downloading', 'signing-in'] as const) expect(setupUsable('codex', status)).toBeUndefined();
  });
});
