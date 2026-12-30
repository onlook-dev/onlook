import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  emptyState,
  type AgentConnection,
  type AgentCommandAcceptance,
  type ResumeMethod,
  type AgentSwitchEntry,
  type AgentSnapshot,
  type ClientCommand,
  type HarnessId,
  type InterruptCause,
  type PromptAttachment,
  type QuestionAnswers,
  type QuestionAnswerInput,
  type SessionState,
  type EffortLevel,
  type MidTurnPolicy,
  type PenView,
  type PermissionMode,
  type StudioEvent,
  type SuggestionSend,
} from '@studio/events';
import { NO_LIVE_ERRORS, recordLiveError, type LiveErrors } from './limitCopy.js';
import { log } from '../log.js';
import { studio } from '../bridge.js';
import { mirror } from '../mirror.js';
import { readBounds } from './readBounds.js';
import { SessionViewModel } from './sessionViewModel.js';
import { visibleBatch } from './visibleBatch.js';

const chatLog = log('chat');

/** How long a transcript read may hold the rows behind it before they are released without it. */
const SNAPSHOT_BOUND_MS = 2_000;

export interface AgentSessionHandle {
  state: SessionState;
  connection: AgentConnection;
  liveErrors: LiveErrors;
  /** Host-announced and live from connect; `state.cwd` fills only at `session.started`, which the SDK withholds until the first prompt (ONL-1881). */
  sessionCwd?: string;
  /** The host's announced session, which changes at the replacement; `state.sessionId` only fills at the first turn. */
  announcedSessionId?: string;
  send: (
    text: string,
    attachments?: PromptAttachment[],
    context?: string,
    options?: { answersQuestion?: boolean; suggestion?: SuggestionSend; resends?: 'suggestion' },
  ) => Promise<AgentCommandAcceptance>;
  interrupt: (cause?: InterruptCause) => void;
  dismissQuestion: () => Promise<AgentCommandAcceptance>;
  resume: (method: ResumeMethod) => Promise<AgentCommandAcceptance>;
  /** This Project's saved chat failed to load; nothing runs until `retryLoad` or `newChat` (ONL-3812). */
  isChatUnloaded: boolean;
  retryLoad: () => Promise<AgentCommandAcceptance>;
  newChat: () => Promise<AgentCommandAcceptance>;
  /** This Project only, through a new chat (ONL-2903). */
  switchAgent: (harness: HarnessId, entry: AgentSwitchEntry) => Promise<AgentCommandAcceptance>;
  respond: (
    requestId: string,
    optionId: string,
    answers?: QuestionAnswers,
    input?: QuestionAnswerInput,
    wentBack?: boolean,
  ) => Promise<AgentCommandAcceptance>;
  startSession: (cwd: string) => void;
  setModel: (model: string) => Promise<AgentCommandAcceptance>;
  setEffort: (effort: EffortLevel | null) => void;
  /** The acceptance is the caller's business: main refuses a mode the backend does not enforce, and an optimistic label has to come back off (ONL-2190). */
  setPermissionMode: (mode: PermissionMode) => Promise<AgentCommandAcceptance>;
}

export interface AgentPause {
  questionParkedSince?: number;
  turnWaitedMs: number;
}

/** Same reference when nothing moved: a plain approval parks and main emits, and a new object there re-renders the panel for nothing (ONL-2295). */
export function samePause(
  previous: AgentPause,
  next: { questionParkedSince?: number; turnWaitedMs?: number },
): AgentPause {
  const turnWaitedMs = next.turnWaitedMs ?? 0;
  if (previous.questionParkedSince === next.questionParkedSince && previous.turnWaitedMs === turnWaitedMs) {
    return previous;
  }
  return { questionParkedSince: next.questionParkedSince, turnWaitedMs };
}

/** Answered from the announced cwd, not from the events: the fold cannot tell a stale conversation from a live one. */
export function isForeignSession(view: {
  expectedCwd?: string;
  sessionCwd?: string;
}): boolean {
  if (view.expectedCwd === undefined || view.sessionCwd === undefined) return false;
  return view.sessionCwd !== view.expectedCwd;
}

/** The facts the state channel owns, laid over a fold that cannot see them. */
export function withLiveFacts(
  folded: SessionState,
  live: {
    isStreaming: boolean;
    midTurn: MidTurnPolicy;
    pen?: PenView;
    pause?: AgentPause;
    isForeign: boolean;
    latestPromptAt?: number;
  },
): SessionState {
  const turnStartedAt = folded.turnStartedAt ?? (!live.isForeign && live.isStreaming ? live.latestPromptAt : undefined);
  return {
    ...folded,
    isStreaming: live.isForeign ? false : live.isStreaming,
    turnStartedAt,
    midTurn: live.midTurn,
    ...(live.isForeign || live.pen === undefined ? {} : { pen: live.pen }),
    ...(live.isForeign || live.pause === undefined ? {} : live.pause),
  };
}

export function useAgentSession(expectedCwd?: string): AgentSessionHandle {
  const liveErrors = useRef<LiveErrors>(NO_LIVE_ERRORS);
  const openedAt = useRef(Date.now());
  const [view, setView] = useState<{ state: SessionState; sessionId?: string; latestPromptAt?: number }>({ state: emptyState });
  const [connection, setConnection] = useState<AgentConnection>({ status: 'unknown' });
  // Host-owned, not derived from the fold: only the host knows it asked to stop and suppresses the straggler `stream_event`s after an interrupt.
  const [isStreaming, setIsStreaming] = useState(false);
  const [midTurn, setMidTurn] = useState<MidTurnPolicy>('steer');
  // Host-owned for the same reason: only main knows a question is parked, and the fold cannot see it (ONL-2295).
  const [pause, setPause] = useState<AgentPause>({ turnWaitedMs: 0 });
  // Host-owned too: no event names the waiting prompt, so the fold cannot produce it (ONL-2294).
  const [pen, setPen] = useState<PenView | undefined>(undefined);
  const [sessionCwd, setSessionCwd] = useState<string | undefined>(undefined);
  const [unloadedChatCwd, setUnloadedChatCwd] = useState<string | undefined>(undefined);

  useEffect(() => {
    // Shown until main says otherwise: a refused or slow presence read must leave the transcript flushing, never frozen.
    let presence: 'shown' | 'hidden' | 'disposed' = 'shown';
    const model = new SessionViewModel();
    const pending: StudioEvent[] = [];
    const answers: (() => void)[] = [];
    const reads = new Map<number, Promise<AgentSnapshot | undefined>>();
    const bounds = readBounds({
      delay: (callback, ms) => setTimeout(callback, ms),
      clear: (id) => clearTimeout(id),
    }, SNAPSHOT_BOUND_MS);
    const publish = (): void => {
      setView((previous) => previous.state === model.state && previous.sessionId === model.sessionId
        ? previous
        : { state: model.state, sessionId: model.sessionId, latestPromptAt: model.latestPromptAt });
    };
    const flush = (): void => {
      const batch = pending.splice(0, pending.length);
      const gap = model.append(batch);
      if (gap !== undefined) {
        // A session whose first delivered event is not its first reads its prefix the same way, but it is no hole: `transcript_gap` counts only events main had and the renderer lost (ONL-2353).
        if (gap.sinceSeq > 0) {
          chatLog.warn('transcript skipped events; resyncing', { agent_session_id: model.sessionId, from_seq: gap.sinceSeq });
          studio().telemetryEvent({ event: 'transcript_gap', properties: { agent_session_id: model.sessionId ?? '', from_seq: gap.sinceSeq, to_seq: batch.at(-1)?.seq ?? gap.sinceSeq } });
        }
        void read(gap);
      }
      for (const answer of answers.splice(0)) answer();
      publish();
    };
    const scheduler = visibleBatch({
      hidden: () => presence !== 'shown' || document.hidden,
      request: (callback) => requestAnimationFrame(callback),
      cancel: (id) => cancelAnimationFrame(id),
      delay: (callback) => setTimeout(callback, 50),
      clear: (id) => clearTimeout(id),
    }, flush);
    document.addEventListener('visibilitychange', scheduler.visibilityChanged);
    const onScreen = mirror({
      name: ['chat', 'tab presence read'],
      read: async () => await studio().tabOnScreen(),
      subscribe: (listener) => studio().onTabOnScreen(listener),
      // `isShown`, not `isOnScreen`: an unfocused window still draws its Tab, and a transcript that stopped there would freeze in view (ONL-3440).
      apply: ({ isShown }) => {
        if (presence === 'disposed') return;
        const next = isShown ? 'shown' : 'hidden';
        if (presence === next) return;
        presence = next;
        scheduler.visibilityChanged();
      },
    });
    const read = (request: ReturnType<SessionViewModel['read']>): Promise<AgentSnapshot | undefined> => {
      const held = reads.get(request.id);
      if (held !== undefined) return held;
      // Armed beside the call, never in front of it, so an answered read is applied on its own tick (ONL-3440).
      bounds.arm(request.id, () => {
        if (disposed || !reads.has(request.id)) return;
        reads.delete(request.id);
        answers.push(() => { model.finish(request); });
        scheduler.schedule();
      });
      const promise = (async (): Promise<AgentSnapshot | undefined> => {
      try {
        const snapshot = await studio().agentSnapshot({ sinceSeq: request.sinceSeq });
        bounds.settle(request.id);
        if (disposed) return undefined;
        answers.push(() => {
          reads.delete(request.id);
          const completed = model.finish(request, snapshot);
          if (completed.phase === 'reading') void read(completed.request);
        });
        scheduler.schedule();
        return snapshot;
      } catch {
        bounds.settle(request.id);
        if (!disposed) {
          answers.push(() => { reads.delete(request.id); model.finish(request); });
          scheduler.schedule();
        }
        return undefined;
      }
      })();
      reads.set(request.id, promise);
      return promise;
    };

    const offEvent = studio().onAgentEvent((event) => {
      liveErrors.current = recordLiveError(liveErrors.current, event, openedAt.current);
      pending.push(event);
      scheduler.schedule();
    });
    // `disposed`: StrictMode reruns this effect on the same instance, so a dead pass's late snapshot would write through still-live setters.
    const heard = { streaming: false, connection: false, session: false };
    let disposed = false;
    let announcementRevision = 0;
    let connectionRevision = 0;
    /** Holds the mount snapshot and probe off only while an announced read can still answer; a read that cannot hands them back (ONL-2958). */
    let announcedConnectionPending = false;

    const offState = studio().onAgentState(
      ({ isStreaming: streaming, midTurn: policy, questionParkedSince, turnWaitedMs, pen: waiting, unloadedChatCwd: unloaded }) => {
        heard.streaming = true;
        setIsStreaming(streaming);
        setMidTurn(policy);
        setPause((previous) => samePause(previous, { questionParkedSince, turnWaitedMs }));
        setPen(waiting);
        setUnloadedChatCwd(unloaded);
      },
    );
    const offConnection = studio().onAgentConnection((next) => {
      heard.connection = true;
      connectionRevision += 1;
      setConnection(next);
    });
    const offSession = studio().onAgentSession(({ sessionId, cwd }) => {
      heard.session = true;
      const announcement = ++announcementRevision;
      const connectionAtRead = connectionRevision;
      if (model.sessionId !== sessionId) { pending.length = 0; reads.clear(); }
      model.reset(sessionId);
      scheduler.schedule();
      setSessionCwd(cwd);
      announcedConnectionPending = sessionId !== undefined;
      if (sessionId === undefined) return;
      // A live session re-announced after the mount read sends no rows of its own (ONL-2456).
      void read(model.read()).then((snapshot) => {
        if (snapshot && !disposed && announcement === announcementRevision && connectionAtRead === connectionRevision && snapshot.sessionId === sessionId) {
          heard.connection = true;
          setConnection(snapshot.connection);
        }
        if (announcement === announcementRevision) announcedConnectionPending = false;
      });
    });

    void read(model.read())
      .then((snapshot) => {
        if (disposed || snapshot === undefined) return;
        if (!heard.streaming && announcementRevision === 0) {
          setIsStreaming(snapshot.isStreaming);
          setMidTurn(snapshot.midTurn);
          setPause((previous) =>
            samePause(previous, {
              questionParkedSince: snapshot.questionParkedSince,
              turnWaitedMs: snapshot.turnWaitedMs,
            }),
          );
          setPen(snapshot.pen);
          setUnloadedChatCwd(snapshot.unloadedChatCwd);
        }
        if (!heard.connection && !announcedConnectionPending) setConnection(snapshot.connection);
        if (!heard.session) setSessionCwd(snapshot.cwd);
      });

    void studio().agentProbe().then((next) => {
      if (disposed || heard.connection || announcedConnectionPending) return;
      setConnection(next);
    });

    return () => {
      disposed = true;
      offEvent();
      offState();
      offConnection();
      offSession();
      presence = 'disposed';
      onScreen.stop();
      scheduler.dispose();
      document.removeEventListener('visibilitychange', scheduler.visibilityChanged);
      pending.length = 0;
      answers.length = 0;
      reads.clear();
      bounds.dispose();
    };
  }, []);

  const command = useCallback(
    (payload: ClientCommand): Promise<AgentCommandAcceptance> =>
      studio().agentCommand(payload),
    [],
  );

  const isForeign = isForeignSession({ expectedCwd, sessionCwd });
  const foldedState = isForeign ? emptyState : view.state;

  const reportedUnknown = useRef<{ sessionId: string | undefined; types: Set<string> }>({ sessionId: undefined, types: new Set() });
  useEffect(() => {
    const types = foldedState.unknownEventTypes;
    if (types === undefined || foldedState.sessionId === undefined) return;
    const seen = reportedUnknown.current;
    if (seen.sessionId !== foldedState.sessionId) {
      seen.sessionId = foldedState.sessionId;
      seen.types = new Set();
    }
    for (const type of types) {
      if (seen.types.has(type)) continue;
      seen.types.add(type);
      chatLog.warn('transcript received an unknown event type', { agent_session_id: foldedState.sessionId, event_type: type });
      studio().telemetryEvent({ event: 'transcript_unknown_event', properties: { agent_session_id: foldedState.sessionId, event_type: type } });
    }
  }, [foldedState.unknownEventTypes, foldedState.sessionId]);

  const state = useMemo<SessionState>(
    () => withLiveFacts(foldedState, { isStreaming, midTurn, pen, pause, isForeign, latestPromptAt: view.latestPromptAt }),
    [foldedState, isStreaming, midTurn, pen, pause, isForeign, view.latestPromptAt],
  );

  const send = useCallback(
    (text: string, attachments?: PromptAttachment[], context?: string, options?: { answersQuestion?: boolean; suggestion?: SuggestionSend; resends?: 'suggestion' }) =>
      command({
        type: 'prompt',
        text,
        ...(attachments?.length ? { attachments } : {}),
        ...(context !== undefined && context !== '' ? { context } : {}),
        ...(options?.answersQuestion === true ? { answersQuestion: true } : {}),
        ...(options?.suggestion === undefined ? {} : { suggestion: options.suggestion }),
        ...(options?.resends === undefined ? {} : { resends: options.resends }),
      }),
    [command],
  );
  const interrupt = useCallback(
    (cause?: InterruptCause) => void command({ type: 'interrupt', ...(cause === undefined ? {} : { cause }) }),
    [command],
  );
  const resume = useCallback((method: ResumeMethod) => command({ type: 'turn.resume', method }), [command]);
  const dismissQuestion = useCallback(() => command({ type: 'question.dismiss' }), [command]);
  const isChatUnloaded = unloadedChatCwd !== undefined && unloadedChatCwd === expectedCwd;
  const retryLoad = useCallback(
    (): Promise<AgentCommandAcceptance> => expectedCwd === undefined ? Promise.resolve({ accepted: false }) : command({ type: 'session.start', cwd: expectedCwd }),
    [command, expectedCwd],
  );
  const newChat = useCallback(() => command({ type: 'session.newChat' }), [command]);
  const switchAgent = useCallback((harness: HarnessId, entry: AgentSwitchEntry) => command({ type: 'session.switchHarness', harness, entry }), [command]);
  // The acceptance is returned, not swallowed: a refusal the renderer drops looks like a click that did nothing (ONL-2190).
  const respond = useCallback(
    (requestId: string, optionId: string, answers?: QuestionAnswers, input?: QuestionAnswerInput, wentBack?: boolean) =>
      command({
        type: 'permission.respond',
        requestId,
        optionId,
        answers,
        ...(input === undefined ? {} : { input }),
        ...(wentBack === true ? { wentBack } : {}),
        ...(sessionCwd === undefined ? {} : { cwd: sessionCwd }),
      }),
    [command, sessionCwd],
  );
  const startSession = useCallback(
    (cwd: string) => void command({ type: 'session.start', cwd }),
    [command],
  );
  const setModel = useCallback(
    (model: string) => command({ type: 'session.setModel', model }),
    [command],
  );
  const setEffort = useCallback(
    (effort: EffortLevel | null) => void command({ type: 'session.setEffort', effort }),
    [command],
  );
  const setPermissionMode = useCallback(
    (mode: PermissionMode) => command({ type: 'session.setPermissionMode', mode }),
    [command],
  );

  return useMemo(
    () => ({
      state,
      connection,
      liveErrors: liveErrors.current,
      sessionCwd,
      ...(view.sessionId === undefined ? {} : { announcedSessionId: view.sessionId }),
      send,
      interrupt,
      dismissQuestion,
      resume,
      isChatUnloaded,
      retryLoad,
      newChat,
      switchAgent,
      respond,
      startSession,
      setModel,
      setEffort,
      setPermissionMode,
    }),
    [state, connection, sessionCwd, view.sessionId, send, interrupt, resume, isChatUnloaded, retryLoad, newChat, switchAgent, respond, startSession, setModel, setEffort, setPermissionMode],
  );
}
