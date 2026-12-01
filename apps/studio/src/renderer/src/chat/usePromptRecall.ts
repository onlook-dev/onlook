import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { ArtifactAttachment, AttachmentSource, ChatFileRef, ComposerDraft, RetryPrompt } from '@studio/events';
import type { RecallHandle } from '@studio/chat-ui';
import { artifactChipId, isArtifactChipId, restoreArtifactReferences } from './draftRestore.js';
import { createEndRecall, createRecallRestore, endingRecall, settleRecallRestore, transitionRecall, type RecallEnd, type RecallPhase } from './recallRestore.js';
import type { AttachmentsHandle } from './useAttachments.js';
import { t } from '@studio/i18n';
import { studio } from '../bridge.js';
import { createDraftSave } from './draftSave.js';
import { useLatestRef } from '../useLatestRef.js';

export interface RecalledPayload {
  /** The artifact chips the read has to confirm before any of them is shown. */
  artifacts: ArtifactAttachment[];
  missing: string[];
}

interface PromptRecallCanvas {
  /** The chip's own remove on a frame, text or image object. */
  deselectFrame: (id: string) => void;
  removeElement: (id: string) => void;
}

interface PromptRecallChat {
  workspacePath: string | undefined;
  /** The announced session: `state.sessionId` fills at the first turn, mid-walk (ONL-2556). */
  sessionId: string | undefined;
}

export interface PromptRecallOptions {
  chat: PromptRecallChat;
  attachments: AttachmentsHandle;
  canvas: PromptRecallCanvas;
  /** Puts one step's text and canvas picks in place, before anything is read. */
  take: (prompt: RetryPrompt, isDraft: boolean) => RecalledPayload;
  /** The composer's durable content this render, or `undefined` until this project's own draft has been read. */
  draft: () => ComposerDraft | undefined;
  subscribeDraft?: (listener: () => void) => () => void;
}

/** The controls that hand the composer back to the user; each ends the walk first. */
type ComposerPayloadControls = {
  removeFrame: (id: string) => void;
  removeElement: (id: string) => void;
  removeAttachment: (id: string) => void;
  acceptFiles: (files: File[], source?: AttachmentSource) => void;
  pickImages: () => void;
};

export interface PromptRecallHandle {
  walk: RefObject<RecallHandle | null>;
  isRecalling: boolean;
  setRecalling: (isRecalling: boolean) => void;
  isRestoring: boolean;
  missing: string[];
  clearMissing: () => void;
  artifacts: ArtifactAttachment[];
  setArtifacts: Dispatch<SetStateAction<ArtifactAttachment[]>>;
  end: (nextAction: RecallEnd) => void;
  restore: (prompt: RetryPrompt, isDraft: boolean) => void;
  restoreDraft: (prompt: RetryPrompt) => void;
  payload: ComposerPayloadControls;
  /** Takes what was just read as already saved, so restoring a draft never writes it back. */
  markSaved: (cwd: string, draft: ComposerDraft) => void;
}

function savedKey(cwd: string, draft: ComposerDraft): string {
  return JSON.stringify([cwd, draft]);
}

export function usePromptRecall({ chat, attachments, canvas, take, draft, subscribeDraft }: PromptRecallOptions): PromptRecallHandle {
  const { workspacePath, sessionId } = chat;
  const [phase, setPhase] = useState<RecallPhase>('editing');
  const isRecalling = phase === 'recall-ready' || phase === 'recall-reading';
  const isRestoring = phase === 'recall-reading' || phase === 'draft-reading';
  const writer = useRef<ReturnType<typeof createDraftSave> | undefined>(undefined);
  const pauseSaving = useCallback(() => {
    writer.current?.dispose();
    writer.current = undefined;
  }, []);
  const setRecalling = useCallback((active: boolean) => {
    if (active) pauseSaving();
    setPhase((current) => transitionRecall(current, active ? 'recall-start' : 'recall-end'));
  }, [pauseSaving]);
  const setRestoring = useCallback((active: boolean) => {
    setPhase((current) => transitionRecall(current, active ? 'read-start' : 'read-end'));
  }, []);
  const [missing, setMissing] = useState<string[]>([]);
  const [artifacts, setArtifacts] = useState<ArtifactAttachment[]>([]);
  const owner = useMemo(createRecallRestore, []);
  const walk = useRef<RecallHandle | null>(null);
  const end = useMemo(
    () => createEndRecall(owner, walk, { setRestoring, setRecalling }),
    [owner, setRestoring, setRecalling],
  );

  // The walk ends with the surface it belongs to, and reports why before the panel's handle goes.
  useEffect(() => () => { end('abandon'); }, [end]);

  // A walk belongs to the chat it started in: the project the user left, or the chat they replaced, ends it (ONL-2509).
  useEffect(() => {
    end('abandon');
    // Same reference when there is nothing to clear, so the mount pass is not a render.
    setMissing((names) => names.length === 0 ? names : []);
  }, [workspacePath, sessionId, end]);

  const { deselectFrame, removeElement } = canvas;
  const { remove, acceptFiles, pick, replace } = attachments;
  const payload = useMemo(
    () => endingRecall<ComposerPayloadControls>(end, {
      removeFrame: (id: string): void => {
        if (isArtifactChipId(id)) setArtifacts((refs) => refs.filter((ref) => artifactChipId(ref) !== id));
        else deselectFrame(id);
      },
      removeElement,
      removeAttachment: remove,
      acceptFiles,
      pickImages: pick,
    }),
    [end, deselectFrame, removeElement, remove, acceptFiles, pick],
  );

  const saved = useRef<string | undefined>(undefined);
  useEffect(() => studio().onDraftFlushRequested(({ requestId }) => {
    writer.current?.flush();
    studio().draftFlushed({ requestId });
  }), []);
  const markSaved = useCallback((cwd: string, written: ComposerDraft) => {
    saved.current = savedKey(cwd, written);
  }, []);
  const readDraft = useLatestRef(draft);
  useEffect(() => {
    if (workspacePath === undefined || isRecalling || isRestoring) return;
    const owned = createDraftSave((held) => {
      const written = savedKey(workspacePath, held);
      if (saved.current === written) return;
      saved.current = written;
      studio().draftSave({ cwd: workspacePath, draft: held });
    });
    writer.current = owned;
    const update = (): void => owned.update(readDraft.current());
    const unsubscribe = subscribeDraft?.(update);
    update();
    return () => {
      unsubscribe?.();
      owned.dispose();
      if (writer.current === owned) writer.current = undefined;
    };
  }, [workspacePath, isRecalling, isRestoring, subscribeDraft, readDraft]);
  useEffect(() => {
    writer.current?.update(draft());
  }, [draft]);

  return {
    walk,
    isRecalling,
    setRecalling,
    isRestoring,
    missing,
    clearMissing: useCallback(() => setMissing((names) => names.length === 0 ? names : []), []),
    artifacts,
    setArtifacts,
    end,
    payload,
    markSaved,
    restoreDraft: (prompt: RetryPrompt): void => {
      end('abandon');
      const taken = take(prompt, true);
      setArtifacts(taken.artifacts);
      setMissing(taken.missing);
    },
    restore: (prompt: RetryPrompt, isDraft: boolean): void => {
      pauseSaving();
      const pass = owner.begin();
      setRestoring(true);
      setMissing([]);
      // Cleared, never seeded: a chip the read never confirms would outlive a cancelled walk and ride out on the next send (ONL-2509).
      setArtifacts([]);
      const taken = take(prompt, isDraft);
      // Text files and PDFs too: every chip the composer can hold comes back, and only the skill token is not a read (ONL-2409).
      const files = (prompt.attachments ?? []).filter((ref): ref is ChatFileRef => !('kind' in ref) || ref.kind === 'file');
      void settleRecallRestore(owner, pass, {
        work: {
          images: (isCurrent) => replace(files, isCurrent),
          artifacts: () => restoreArtifactReferences(taken.artifacts, (artifactId) => studio().artifactRead({ artifactId }), 'drop'),
        },
        requested: taken.artifacts,
        missing: taken.missing,
        sink: { setArtifacts, setMissing, setRestoring },
        unreadableLabel: t('chat.recall.unreadable'),
      });
    },
  };
}
