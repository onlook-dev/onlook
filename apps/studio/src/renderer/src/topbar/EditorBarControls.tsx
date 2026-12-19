import { useEffect, useMemo } from 'react';
import type { ChromeSlots, TabStatus } from '@studio/events';
import { pillStateOf } from '@studio/git-ui/derive';
import type { GitDropdownOption } from '@studio/git-ui';

import { canSubmitPrompt, subscribeToAgent, useAgentStore, type AgentUiState } from '../agent/store.js';
import { isRailHidden, useCanvasStore } from '../canvas/store.js';
import {
  actionFor,
  isNoPrOption,
  isReadyOption,
  pickFor,
  promptKeyFor,
  type GitClickResult,
} from '../git-status/press.js';
import { noteBrowserOpen, noteNoActionPress, publishingAction, queuedActionFor, takeBackFor, useGitStatusStore, type GitPillAction } from '../git-status/store.js';
import { t } from '@studio/i18n';
import { abandonProject } from '../workspace/session.js';
import { projectChatOff, sessionCovered, useIsInPlace, useWorkspaceStore } from '../workspace/store.js';
import { useFlag } from '../flags/store.js';
import { folderDecision } from './folderAction.js';
import { useFillWindowBar } from './slots.js';
import { studio } from '../bridge.js';
import { githubProjectPress, githubProjectRoute, useGithubProject } from './useGithubProject.js';
import { publishingState } from '../git-status/publishing.js';

/** Mid-turn the pen holds the press rather than folding it into the running turn, so the turn is no longer part of this question (ONL-2379). */
export function pillCanSubmit(state: Pick<AgentUiState, 'hasSession' | 'connection'>): boolean {
  return canSubmitPrompt(state);
}

/** No `done`: every end of streaming publishes it, a dead turn included, so it would report success for failed work (ONL-2455). */
export function railStatusFor(state: {
  isRightRailHidden: boolean;
  isTurnRunning: boolean;
  needsAttention: boolean;
}): TabStatus | undefined {
  if (!state.isRightRailHidden) return undefined;
  if (state.needsAttention) return 'waiting';
  return state.isTurnRunning ? 'working' : undefined;
}

export function EditorBarSlot({
  onExitToProjects, onConnectGithub, isExportOpen = false,
}: {
  onExitToProjects: () => void;
  onConnectGithub: () => void;
  /** The export panel shares the right rail, so it stays open for an export where no chat runs. */
  isExportOpen?: boolean;
}): React.JSX.Element | null {
  useEffect(() => subscribeToAgent(), []);

  const worktreePath = useCanvasStore((state) => state.project?.path);
  const isSwitching = useWorkspaceStore(sessionCovered);
  const isInPlace = useIsInPlace();
  const inPlaceChat = useFlag('in-place-chat');
  const githubImport = useFlag('githubImport');
  const isChatOff = useWorkspaceStore((state) => projectChatOff(state.workspace, inPlaceChat));
  const canSubmit = useAgentStore(pillCanSubmit);
  const isTurnRunning = useAgentStore((state) => state.isStreaming);
  const needsAttention = useAgentStore((state) => state.needsAttention);
  const row = useGitStatusStore((state) =>
    worktreePath === undefined ? undefined : state.rows[worktreePath],
  );
  const defaults = useGitStatusStore((state) => state.defaults);
  const leftHidden = useCanvasStore((state) => isRailHidden(state, 'left'));
  const rightHidden = useCanvasStore((state) => isRailHidden(state, 'right'));
  const working = useGitStatusStore((state) =>
    worktreePath === undefined ? undefined : state.working[worktreePath],
  );
  const held = useGitStatusStore((state) =>
    worktreePath === undefined ? undefined : state.held[worktreePath],
  );
  const pen = useAgentStore((state) => state.pen);
  const failure = useGitStatusStore((state) => worktreePath === undefined ? undefined : state.failures[worktreePath]);
  const queuedAction = queuedActionFor(held, pen);
  const publishingRefusal = useGitStatusStore((state) => worktreePath === undefined ? undefined : state.publishingRefusals[worktreePath]);
  const { run: runGithubProject } = useGithubProject(!isSwitching && !isInPlace ? worktreePath : undefined);
  const workingAction = publishingAction(working);
  const defaultState = pillStateOf(row, defaults, workingAction !== undefined, workingAction);
  const nativeAvailable = githubProjectRoute(githubImport, row, defaultState.id).kind === 'native';

  useEffect(() => {
    if (isChatOff && !rightHidden && !isExportOpen) useCanvasStore.getState().setRail('right', true);
  }, [isChatOff, rightHidden, isExportOpen]);

  const slots = useMemo((): ChromeSlots => {
    const next: ChromeSlots = {};
    // The only way back to projects, so not gated on a worktree; inert mid-switch.
    next.showFolder = !isSwitching;
    // Present before the worktree exists so the cluster never reflows (ONL-2312).
    const settled = worktreePath !== undefined && !isSwitching;
    const rightStatus = railStatusFor({
      isRightRailHidden: rightHidden,
      isTurnRunning: settled && isTurnRunning,
      needsAttention: settled && needsAttention,
    });
    next.rails = {
      left: leftHidden,
      right: rightHidden,
      ...(rightStatus === undefined ? {} : { rightStatus }),
      ...(isChatOff ? { hasRight: false as const } : {}),
    };
    if (!isInPlace) next.git = {
      ...(settled && row !== undefined ? { row } : {}),
      defaults,
      isWorking: settled && workingAction !== undefined,
      ...(settled && failure !== undefined ? { failure } : {}),
      ...(settled && githubImport ? { publishing: true as const } : {}),
      ...(settled && publishingRefusal !== undefined ? { publishingRefusal } : {}),
      ...(settled && workingAction !== undefined ? { workingAction } : {}),
      canSubmit: settled && (canSubmit || nativeAvailable),
      ...(settled && queuedAction !== undefined ? { queuedAction } : {}),
    };
    return next;
  }, [isSwitching, worktreePath, row, defaults, workingAction, failure, githubImport, publishingRefusal, queuedAction, canSubmit, nativeAvailable, isTurnRunning, needsAttention, leftHidden, rightHidden, isInPlace, isChatOff]);

  useFillWindowBar(slots, worktreePath !== undefined && !isSwitching ? 'live' : 'thawing');

  useEffect(() => {
    return studio().onChromeAction((action) => {
      if (action.slot === 'folder') {
        const decision = folderDecision(action, isSwitching);
        if (decision === 'ignore') return;
        if (decision === 'abandon-then-exit') abandonProject();
        onExitToProjects();
        return;
      }
      if (action.slot === 'rail') {
        if (action.hidden === undefined) useCanvasStore.getState().toggleRail(action.side);
        else useCanvasStore.getState().setRail(action.side, action.hidden);
        return;
      }
      if (worktreePath === undefined || isSwitching || isInPlace) return;
      const store = useGitStatusStore.getState();
      if (store.working[worktreePath]?.route === 'native') return;
      const state = pillStateOf(row, defaults, working !== undefined, working?.action);
      const base = row?.measurement.baseBranch ?? '';
      const connectViaBrowser = row?.measurement.connectViaBrowser === true;

      const dispatch = (result: GitClickResult): void => {
        if (result.kind === 'connect-github') {
          onConnectGithub();
        } else if (result.kind === 'open-browser') {
          noteBrowserOpen(worktreePath);
          window.open(result.url, '_blank', 'noopener');
        } else if (result.kind === 'send') {
          const currentPen = useAgentStore.getState().pen;
          const queued = takeBackFor(store.held[worktreePath], currentPen);
          const route = githubProjectPress(githubProjectRoute(githubImport, row, result.action), canSubmit, queued !== undefined);
          if (route.kind === 'native') {
            if (store.working[worktreePath] !== undefined) return;
            void runGithubProject(result.action, route.command, state.id);
          } else if (route.kind !== 'none') {
            const key = route.key ?? result.key;
            const text = queued?.action === result.action ? queued.text : t(key, { base });
            void store.click(worktreePath, result.action, text, currentPen);
          }
        }
      };

      if (action.kind === 'action') {
        const pen = useAgentStore.getState().pen;
        const takeBack = takeBackFor(store.held[worktreePath], pen);
        if (takeBack !== undefined) {
          void store.click(worktreePath, takeBack.action, takeBack.text, pen);
          return;
        }
        const current = publishingState(githubImport, store.rows[worktreePath], store.working[worktreePath]?.action, store.publishingRefusals[worktreePath]);
        if ((current.kind === 'nothing' && store.failures[worktreePath] === undefined) || current.kind === 'working' || current.kind === 'open') return;
        if (current.kind === 'ready' || current.kind === 'attention' || current.kind === 'nothing') {
          const retry = (current.kind === 'attention' ? current.action : 'create-pr') as GitPillAction;
          const route = githubProjectRoute(githubImport, row, retry);
          if (route.key !== undefined) dispatch({ kind: 'send', action: retry, key: route.key });
          return;
        }
        const route = githubProjectRoute(githubImport, row, state.id);
        const available = githubProjectPress(route, canSubmit).kind !== 'none';
        if (store.working[worktreePath] !== undefined || actionFor(state, available, connectViaBrowser).kind === 'none') {
          noteNoActionPress(worktreePath, working !== undefined ? 'working' : promptKeyFor(state) === undefined ? 'passive-state' : 'agent-unavailable');
          return;
        }
        dispatch(actionFor(state, available, connectViaBrowser));
        return;
      }
      const option = action.option as GitDropdownOption;
      if (isNoPrOption(option) && !row?.measurement.connectionMeasured) void store.setDefault({ noPr: option });
      else if (isReadyOption(option)) void store.setDefault({ ready: option });
      const route = githubProjectRoute(githubImport, row, option);
      dispatch(pickFor(state, option, githubProjectPress(route, canSubmit).kind !== 'none'));
    });
  }, [onExitToProjects, onConnectGithub, isSwitching, isInPlace, worktreePath, row, defaults, working, canSubmit, githubImport, runGithubProject]);

  return null;
}
