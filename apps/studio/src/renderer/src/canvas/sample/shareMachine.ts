import { shareCommands, shareLink, type CanvasShareView, type ShareCommand, type ShareFinding, type ShareSnapshot, type StudioEvent } from '@studio/events';
import { createStore } from 'zustand/vanilla';
import { ignoreRefusal } from '../../refusal.js';
import type { ShareMemory, ShareMemoryKey } from './shareMemory.js';

export const SHARE_COPIED_FOR_MS = 2_000;
export const SHARE_NOTICE_FOR_MS = 4_000;
export const SHARE_STOP_DEADLINE_MS = 5_000;
export const SHARE_POLL_MS = 4_000;
export const SHARE_CLICK_TRAVEL_PX = 4;

export type ShareNotice = 'still-shared';
type ShareSend = ShareCommand | 'copy' | 'copy-url';
export type SharePress = ShareSend | 'resume';

export interface ShareUrlPress {
  x: number;
  y: number;
  dragged: boolean;
}

export function shareUrlDragged(press: ShareUrlPress, point: { x: number; y: number }): boolean {
  return press.dragged || Math.hypot(point.x - press.x, point.y - press.y) > SHARE_CLICK_TRAVEL_PX;
}

export function shareUrlCopies(press: ShareUrlPress | null, selected: boolean): boolean {
  return press !== null && !press.dragged && !selected;
}

type ShareFixState =
  | { phase: 'idle' }
  | { phase: 'submitting'; text: string }
  | { phase: 'fixing'; turnId: string; sessionId: string; messageId?: string };

interface ShareBase {
  nodeId: string;
  requestId: string;
  owner: number;
  sending: { command: ShareSend; allowed: boolean } | null;
  copied: number;
  staleRevision: string | null;
  fix: ShareFixState;
  /** A press back on that outlived its takedown, so the share is still owed once the real outcome lands (ONL-3776). */
  intent: 'on' | null;
}

export type ShareState = ShareBase & (
  | { phase: 'resolving' }
  | { phase: 'remembered'; snapshot: ShareSnapshot }
  | { phase: 'settled'; snapshot: ShareSnapshot; notice: ShareNotice | null }
  | { phase: 'stopping'; desired: boolean; confirmed: ShareSnapshot }
  | { phase: 'superseded' }
);

type ShareEvent =
  | { type: 'reopened'; requestId: string }
  | { type: 'resolved'; view: CanvasShareView | null }
  | { type: 'emitted'; view: CanvasShareView }
  | { type: 'retired' }
  | { type: 'commanded'; command: ShareSend }
  | { type: 'answered'; owner: number; ok: boolean }
  | { type: 'stopped' }
  | { type: 'resumed' }
  | { type: 'deadline'; owner: number }
  | { type: 'observed'; publishedRevision: string; outOfDate: boolean }
  | { type: 'expired'; of: 'copied' | 'notice' }
  | { type: 'fix-submitted'; text: string }
  | { type: 'fix-started'; turnId: string; sessionId: string; messageId?: string }
  | { type: 'fix-ended' };

function shareInitialState(nodeId: string, requestId: string, remembered?: ShareSnapshot): ShareState {
  const rest = { nodeId, requestId, owner: 0, sending: null, copied: 0, staleRevision: null, fix: { phase: 'idle' as const }, intent: null };
  return remembered === undefined ? { ...rest, phase: 'resolving' } : { ...rest, phase: 'remembered', snapshot: remembered };
}

function base(state: ShareState): ShareBase {
  return { nodeId: state.nodeId, requestId: state.requestId, owner: state.owner, sending: state.sending, copied: state.copied, staleRevision: state.staleRevision, fix: state.fix, intent: state.intent };
}

function sent(command: ShareSend): ShareCommand | 'copy' {
  return command === 'copy-url' ? 'copy' : command;
}

function allows(snapshot: ShareSnapshot, command: ShareSend): boolean {
  return shareCommands(snapshot.phase).some((value) => value === sent(command));
}

/** A failed stop carries no link of its own, so on its own it reads "still shared" over "No link yet"; the link it means is the last one known (ONL-3776). */
function keepLink(snapshot: ShareSnapshot, held: ShareSnapshot | undefined): ShareSnapshot {
  if (snapshot.phase !== 'failed' || snapshot.issue !== 'stop') return snapshot;
  const live = held === undefined ? undefined : shareLink(held);
  return live === undefined ? snapshot : { phase: 'shared', ...live, issue: 'stop' };
}

function settleStop(state: ShareState & { phase: 'stopping' }, snapshot: ShareSnapshot): ShareState {
  const gone = snapshot.phase === 'taken-down' || snapshot.phase === 'disabled' || snapshot.phase === 'not-shared';
  return { ...base(state), sending: null, intent: state.desired ? 'on' : null, phase: 'settled', snapshot: keepLink(snapshot, state.confirmed), notice: gone || state.desired ? null : 'still-shared' };
}

function shareReducer(state: ShareState, event: ShareEvent): ShareState {
  switch (event.type) {
    case 'reopened':
      return { ...base(state), requestId: event.requestId, owner: state.owner + 1, sending: null, copied: 0, staleRevision: null, intent: null, fix: { phase: 'idle' }, phase: 'resolving' };
    case 'retired':
      return { ...base(state), sending: null, copied: 0, intent: null, fix: { phase: 'idle' }, phase: 'superseded' };
    case 'resolved': {
      if (state.phase !== 'resolving' && state.phase !== 'remembered') return state;
      if (event.view === null) return { ...base(state), phase: 'settled', snapshot: { phase: 'failed', issue: 'publish' }, notice: null };
      const seed = state.phase === 'remembered' ? state.snapshot : undefined;
      return event.view.requestId !== state.requestId ? state : { ...base(state), phase: 'settled', snapshot: keepLink(event.view.snapshot, seed), notice: null };
    }
    case 'emitted': {
      if (event.view.requestId !== state.requestId || state.phase === 'superseded') return state;
      const snapshot = event.view.snapshot;
      if (state.phase === 'stopping') return snapshot.phase === 'taking-down' ? state : settleStop(state, snapshot);
      if (state.phase === 'settled' && state.snapshot === snapshot) return state;
      const held = state.phase === 'settled' || state.phase === 'remembered' ? state.snapshot : undefined;
      return { ...base(state), phase: 'settled', snapshot: keepLink(snapshot, held), notice: null };
    }
    case 'commanded': {
      /** Cancel is the one press issued while another command is in flight: it is all a sign-in offers (ONL-3776). */
      if (state.phase !== 'settled' || (state.sending !== null && event.command !== 'cancel')) return state;
      const allowed = allows(state.snapshot, event.command);
      if (!allowed && sent(event.command) !== 'copy') return state;
      return { ...state, owner: state.owner + 1, copied: 0, intent: null, sending: { command: event.command, allowed } };
    }
    case 'answered': {
      if (event.owner !== state.owner) return state;
      if (state.phase === 'stopping') return settleStop(state, state.confirmed);
      if (state.sending === null) return state;
      if (event.ok) return { ...state, sending: null, copied: state.sending.command === 'copy' ? state.copied + 1 : state.copied };
      return state.sending.allowed ? { ...base(state), sending: null, phase: 'superseded' } : { ...state, sending: null };
    }
    case 'stopped': {
      if (state.phase === 'stopping') return state.desired ? { ...state, desired: false } : state;
      if (state.phase !== 'settled' || state.sending !== null || !allows(state.snapshot, 'stop')) return state;
      return { ...base(state), owner: state.owner + 1, copied: 0, sending: { command: 'stop', allowed: true }, phase: 'stopping', desired: false, confirmed: state.snapshot };
    }
    case 'resumed':
      return state.phase === 'stopping' && !state.desired ? { ...state, desired: true } : state;
    case 'deadline':
      return state.phase === 'stopping' && event.owner === state.owner ? settleStop(state, state.confirmed) : state;
    case 'observed': {
      if (state.phase !== 'settled' || state.snapshot.phase !== 'shared' || state.snapshot.publishedRevision !== event.publishedRevision) return state;
      const staleRevision = event.outOfDate ? event.publishedRevision : null;
      return staleRevision === state.staleRevision ? state : { ...state, staleRevision };
    }
    case 'expired':
      if (event.of === 'copied') return state.copied === 0 ? state : { ...state, copied: 0 };
      return state.phase === 'settled' && state.notice !== null ? { ...state, notice: null } : state;
    case 'fix-submitted':
      return state.phase === 'settled' && state.snapshot.phase === 'needs-review' && state.snapshot.findings.length > 0 && state.fix.phase === 'idle'
        ? { ...state, fix: { phase: 'submitting', text: event.text } }
        : state;
    case 'fix-started':
      return state.fix.phase === 'submitting'
        ? { ...state, fix: { phase: 'fixing', turnId: event.turnId, sessionId: event.sessionId, messageId: event.messageId } }
        : state;
    case 'fix-ended':
      return state.fix.phase === 'idle' ? state : { ...state, fix: { phase: 'idle' } };
  }
}

export interface ShareView {
  snapshot: ShareSnapshot | undefined;
  interactive: boolean;
  stopping: boolean;
  pending: boolean;
  copied: boolean;
  outOfDate: boolean;
  notice: ShareNotice | null;
  fixing: boolean;
  /** A share the run has not answered yet still reads as on, so the switch does not snap back under the press (ONL-3776). */
  turningOn: boolean;
  /** Only a settled panel with nothing in flight takes a copy press, so the controls that send one go with it (ONL-3776). */
  copies: boolean;
}

export function shareView(state: ShareState): ShareView {
  const snapshot = state.phase === 'remembered' || state.phase === 'settled' ? state.snapshot
    : state.phase === 'stopping' && state.desired ? state.confirmed
      : undefined;
  return {
    snapshot,
    interactive: state.phase === 'settled' || state.phase === 'stopping',
    stopping: state.phase === 'stopping',
    pending: (state.sending !== null && snapshot?.phase !== 'signing-in') || state.fix.phase === 'submitting',
    copied: state.copied > 0,
    outOfDate: snapshot?.phase === 'shared' && snapshot.publishedRevision === state.staleRevision,
    notice: state.phase === 'settled' ? state.notice : null,
    fixing: state.fix.phase === 'fixing',
    turningOn: state.sending !== null && state.sending.allowed && (state.sending.command === 'share' || state.sending.command === 'share-again'),
    copies: state.phase === 'settled' && state.sending === null,
  };
}

export function pollWhileVisible(read: () => void, every: number): () => void {
  let timer: ReturnType<typeof setInterval> | undefined;
  const follow = (): void => {
    if (document.visibilityState !== 'visible') {
      clearInterval(timer);
      timer = undefined;
      return;
    }
    if (timer !== undefined) return;
    read();
    timer = setInterval(read, every);
  };
  follow();
  document.addEventListener('visibilitychange', follow);
  return () => {
    clearInterval(timer);
    document.removeEventListener('visibilitychange', follow);
  };
}

function heldShareCommand(snapshot: ShareSnapshot): ShareCommand | undefined {
  if (snapshot.phase === 'taken-down') return 'share-again';
  return snapshot.phase === 'not-shared' ? 'share' : undefined;
}

export interface ShareRunner {
  requestId(): string;
  open(request: { nodeId: string; requestId: string }): Promise<CanvasShareView | null>;
  command(request: { requestId: string; command: ShareCommand | 'close' | 'copy' | 'refresh' }): Promise<boolean>;
  onState(listener: (view: CanvasShareView) => void): () => void;
  onAgentEvent(listener: (event: StudioEvent) => void): () => void;
  submitFix(text: string): Promise<boolean>;
}

export interface ShareController {
  getSnapshot(): ShareState;
  subscribe(listener: () => void): () => void;
  start(): () => void;
  reopen(): void;
  command(press: SharePress): Promise<void>;
  fix(): void;
  refresh(): Promise<void>;
}

export function createShareController({ key, memory, runner, fixPrompt, onFixDone, onViewChat, onUrlCopied }: {
  key(): ShareMemoryKey;
  memory: ShareMemory;
  runner: ShareRunner;
  fixPrompt(findings: readonly ShareFinding[]): string;
  onFixDone(): void;
  onViewChat(): void;
  onUrlCopied(): void;
}): ShareController {
  const store = createStore<ShareState>()(() => shareInitialState(key().nodeId, runner.requestId(), memory.peek(key())));
  const timers: Partial<Record<'copied' | 'notice' | 'deadline', ReturnType<typeof setTimeout>>> = {};
  let running = false;
  let opening = 0;
  let reading = false;

  const drop = (name: 'copied' | 'notice' | 'deadline'): void => {
    clearTimeout(timers[name]);
    delete timers[name];
  };

  function schedule(before: ShareState, after: ShareState): void {
    if (after.copied !== before.copied) {
      drop('copied');
      if (after.copied > 0) timers.copied = setTimeout(() => dispatch({ type: 'expired', of: 'copied' }), SHARE_COPIED_FOR_MS);
    }
    const notice = after.phase === 'settled' ? after.notice : null;
    if (notice !== (before.phase === 'settled' ? before.notice : null)) {
      drop('notice');
      if (notice !== null) timers.notice = setTimeout(() => dispatch({ type: 'expired', of: 'notice' }), SHARE_NOTICE_FOR_MS);
    }
    if ((after.phase === 'stopping') !== (before.phase === 'stopping')) {
      drop('deadline');
      if (after.phase === 'stopping') {
        const owner = after.owner;
        timers.deadline = setTimeout(() => dispatch({ type: 'deadline', owner }), SHARE_STOP_DEADLINE_MS);
      }
    }
  }

  function dispatch(event: ShareEvent): void {
    const before = store.getState();
    store.setState((state) => shareReducer(state, event), true);
    const after = store.getState();
    if (after === before) return;
    schedule(before, after);
    if (after.phase !== 'settled' || after.intent !== 'on') return;
    const held = heldShareCommand(after.snapshot);
    if (held !== undefined) void command(held);
  }

  function remember(): void {
    const state = store.getState();
    if (state.phase === 'settled') memory.confirm(key(), state.snapshot);
  }

  function openRun(): void {
    const token = ++opening;
    const requestId = store.getState().requestId;
    const current = (): boolean => running && opening === token && store.getState().requestId === requestId;
    void runner.open({ nodeId: key().nodeId, requestId }).then((view) => {
      if (!current()) return;
      dispatch({ type: 'resolved', view });
      if (view !== null) remember();
    }, () => {
      if (current()) dispatch({ type: 'resolved', view: null });
    });
  }

  async function send(command: ShareSend, owner: number): Promise<void> {
    const ok = await runner.command({ requestId: store.getState().requestId, command: sent(command) })
      .catch((error: unknown) => { ignoreRefusal('canvas', `share ${sent(command)}`)(error); return false; });
    if (!running) return;
    const before = store.getState();
    const held = before.owner === owner && before.sending?.command === command;
    dispatch({ type: 'answered', owner, ok });
    if (ok && held && command === 'copy-url') onUrlCopied();
  }

  async function command(press: SharePress): Promise<void> {
    if (!running) return;
    if (press === 'resume') {
      dispatch({ type: 'resumed' });
      return;
    }
    if (press === 'stop') {
      const held = store.getState().phase === 'stopping';
      dispatch({ type: 'stopped' });
      const state = store.getState();
      if (held || state.phase !== 'stopping') return;
      memory.forget(key());
      await send('stop', state.owner);
      return;
    }
    dispatch({ type: 'commanded', command: press });
    const state = store.getState();
    if (state.sending?.command !== press) return;
    await send(press, state.owner);
  }

  function holdsFix(requestId: string, text: string): boolean {
    const state = store.getState();
    return running && state.requestId === requestId && state.fix.phase === 'submitting' && state.fix.text === text;
  }

  function fix(): void {
    const state = store.getState();
    if (!running || state.phase !== 'settled' || state.snapshot.phase !== 'needs-review' || state.snapshot.findings.length === 0) return;
    const text = fixPrompt(state.snapshot.findings);
    const requestId = state.requestId;
    dispatch({ type: 'fix-submitted', text });
    if (!holdsFix(requestId, text)) return;
    void runner.submitFix(text).then((accepted) => {
      if (accepted || !holdsFix(requestId, text)) return;
      dispatch({ type: 'fix-ended' });
      onViewChat();
    }, () => {
      if (holdsFix(requestId, text)) dispatch({ type: 'fix-ended' });
    });
  }

  function watchFix(event: StudioEvent): void {
    const state = store.getState();
    const held = state.fix;
    if (!running || held.phase === 'idle') return;
    if (held.phase === 'submitting') {
      if (event.type === 'message.user' && event.text.split('\n\n').includes(held.text)) {
        dispatch({ type: 'fix-started', turnId: event.turnId, sessionId: event.sessionId, messageId: event.messageId });
      }
      return;
    }
    if (event.sessionId !== held.sessionId) return;
    const ended = event.type === 'turn.ended' && event.turnId === held.turnId;
    const notDelivered = event.type === 'message.delivery' && event.messageId === held.messageId && event.outcome !== 'delivered';
    if (!ended && !notDelivered) return;
    const requestId = state.requestId;
    dispatch({ type: 'fix-ended' });
    if (!ended || event.isError) {
      onFixDone();
      return;
    }
    void command('recheck').then(() => {
      if (store.getState().requestId === requestId) onFixDone();
    });
  }

  async function refresh(): Promise<void> {
    const state = store.getState();
    if (!running || reading || state.phase !== 'settled' || state.snapshot.phase !== 'shared') return;
    const requestId = state.requestId;
    const publishedRevision = state.snapshot.publishedRevision;
    reading = true;
    const outOfDate = await runner.command({ requestId, command: 'refresh' })
      .catch((error: unknown) => { ignoreRefusal('canvas', 'share refresh')(error); return false; });
    reading = false;
    if (running && store.getState().requestId === requestId) dispatch({ type: 'observed', publishedRevision, outOfDate });
  }

  return {
    getSnapshot: store.getState,
    subscribe(listener: () => void) {
      return store.subscribe(listener);
    },
    reopen() {
      if (!running) return;
      dispatch({ type: 'reopened', requestId: runner.requestId() });
      openRun();
    },
    start() {
      running = true;
      const offState = runner.onState((view) => {
        if (!running || view.requestId !== store.getState().requestId) return;
        if (view.retired === true) {
          dispatch({ type: 'retired' });
          return;
        }
        dispatch({ type: 'emitted', view });
        remember();
      });
      const offAgent = runner.onAgentEvent(watchFix);
      openRun();
      return () => {
        const requestId = store.getState().requestId;
        running = false;
        offState();
        offAgent();
        drop('copied');
        drop('notice');
        drop('deadline');
        void runner.command({ requestId, command: 'close' }).catch(ignoreRefusal('canvas', 'share close'));
      };
    },
    command,
    fix,
    refresh,
  };
}
