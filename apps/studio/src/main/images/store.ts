import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  classifyImageBytes,
  classifyCanvasImageBytes,
  IMAGE_MAX_BYTES,
  sniffStoredImageMediaType,
  type ImageBytes,
  type RegisterImageResult,
  type RegisterCanvasImageResult,
  type StoredImageRef,
  type StudioEvent,
  classifyAttachmentBytes,
  type HarnessId,
  type AttachmentBytes,
  type RegisterAttachmentResult,
  type FileRef,
  TEXT_ATTACHMENT_MAX_BYTES,
} from '@studio/events';
import { WORKSPACE_HASH_LEN, workspaceHash, workspaceHashes } from '../lib/canonical-path.js';
import { writeAtomicFile } from '../fs-atomic.js';
import { stateRoot } from '../state/root.js';
import { harnessFor } from '../agent-host/harness.js';
import { imageIdsInEvents } from './event-roots.js';
import { collectImages } from '../agent-host/transcript.js';
import { imageGcOwner, invalidateImageGc } from './gc-epoch.js';
import { canvasDir } from '../canvas/dir.js';
import { log } from '../log/index.js';
export { imageIdsInEvents } from './event-roots.js';

export { IMAGE_MAX_BYTES as MAX_BYTES };

// Per call: STUDIO_STATE_ROOT moves under tests.
function blobRoot(): string {
  return join(stateRoot(), 'image-blobs');
}

// Gates renderer-supplied text out of the path join.
const ID_SHAPE = new RegExp(
  `^[0-9a-f]{${String(WORKSPACE_HASH_LEN)}}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`,
);

function blobPath(id: string): string {
  return join(blobRoot(), id.slice(0, WORKSPACE_HASH_LEN), id.slice(WORKSPACE_HASH_LEN + 1));
}


export function registerAttachment(cwd: string, bytes: Uint8Array, name: string, agent: HarnessId): RegisterAttachmentResult {
  invalidateImageGc();
  const verdict = classifyAttachmentBytes(bytes, agent);
  if (!verdict.ok) return verdict;
  const hash = workspaceHash(cwd);
  if (removedProjects.has(hash)) return { ok: false, reason: 'unreadable' };
  const id = `${hash}-${randomUUID()}`;
  writeAtomicFile(blobPath(id), Buffer.from(bytes), { mode: 0o600 });
  pending.set(id, hash);
  const originalSize = bytes.byteLength;
  const mediaType = verdict.mediaType;
  return { ok: true, ref: mediaType === 'text/plain' || mediaType === 'application/pdf'
    ? { kind: 'file', id, mediaType, name, originalSize }
    : { id, mediaType, name, originalSize } };
}

export function readAttachment(id: string): AttachmentBytes | null {
  if (!ID_SHAPE.test(id)) return null;
  try {
    const bytes = readFileSync(blobPath(id));
    const verdict = classifyAttachmentBytes(bytes, 'claude');
    return verdict.ok ? { bytes, mediaType: verdict.mediaType } : null;
  } catch { return null; }
}

export function attachmentBelongsTo(cwd: string, id: string): boolean {
  return ID_SHAPE.test(id) && id.startsWith(`${workspaceHash(cwd)}-`);
}

export function readProjectAttachment(cwd: string, id: string): AttachmentBytes | null {
  return attachmentBelongsTo(cwd, id) ? readAttachment(id) : null;
}

export function canSendAttachedFiles(cwd: string, files: readonly FileRef[], agent: HarnessId): boolean {
  let textBytes = 0;
  for (const file of files) {
    const stored = readProjectAttachment(cwd, file.id);
    if (!stored || (!harnessFor(agent).pdfAttachments && stored.mediaType === 'application/pdf')) return false;
    if (stored.mediaType === 'text/plain') textBytes += stored.bytes.byteLength;
    if (textBytes > TEXT_ATTACHMENT_MAX_BYTES) return false;
  }
  return true;
}

// Chip removal is not an exit: a send cannot tell a removed ref from one still mid-admission.
const pending = new Map<string, string>();
const removedProjects = new Set<string>();
const projectGenerations = new Map<string, number>();

export function workspaceImagesGeneration(cwd: string): number {
  return projectGenerations.get(workspaceHash(cwd)) ?? 0;
}

export function reopenWorkspaceImages(cwd: string): void {
  for (const hash of workspaceHashes(cwd)) removedProjects.delete(hash);
}

// Injected: importing the agent host here is a cycle (it writes captures into this store).
let liveRootsProvider: (() => readonly StudioEvent[]) | undefined;

export function setLiveRootsProvider(provider: (() => readonly StudioEvent[]) | undefined): void {
  liveRootsProvider = provider;
}

// A stored draft outlives the session whose stop released its holds (ONL-2207).
let draftRootsProvider: (() => Iterable<string>) | undefined;

export function setDraftRootsProvider(provider: (() => Iterable<string>) | undefined): void {
  draftRootsProvider = provider;
}

// An archived chat outlives the transcript it was cut from, so it roots its own blobs (ONL-2198).
let archiveRootsProvider: (() => Iterable<string>) | undefined;

export function setArchiveRootsProvider(provider: (() => Iterable<string>) | undefined): void {
  archiveRootsProvider = provider;
}

export interface CanvasRoots {
  ids: Iterable<string>;
  complete: boolean;
}

// A node's image is in no transcript, and a closed project's document is in no live stack (ONL-2486).
let canvasRootsProvider: (() => CanvasRoots) | undefined;
let idleProvider: () => boolean = () => true;

export function setImageGcIdleProvider(provider: () => boolean): void {
  idleProvider = provider;
}

export function setCanvasRootsProvider(provider: (() => CanvasRoots) | undefined): void {
  canvasRootsProvider = provider;
}

// Agent captures pass hold: false — their tool.end root lands before any sweep, and a hold would pin them until session stop.
export function registerImage(cwd: string, bytes: Uint8Array, opts: { hold?: boolean; allowSvg: true }): RegisterCanvasImageResult;
export function registerImage(cwd: string, bytes: Uint8Array, opts?: { hold?: boolean }): RegisterImageResult;
export function registerImage(
  cwd: string,
  bytes: Uint8Array,
  opts: { hold?: boolean; allowSvg?: boolean } = {},
): RegisterCanvasImageResult {
  invalidateImageGc();
  const verdict = opts.allowSvg === true ? classifyCanvasImageBytes(bytes) : classifyImageBytes(bytes);
  if (!verdict.ok) return verdict;
  const { mediaType } = verdict;

  const hash = workspaceHash(cwd);
  if (removedProjects.has(hash)) return { ok: false, reason: 'unreadable' };
  const id = `${hash}-${randomUUID()}`;
  writeAtomicFile(blobPath(id), Buffer.from(bytes), { mode: 0o600 });
  if (opts.hold !== false) pending.set(id, hash);
  const image: StoredImageRef = { id, mediaType };
  return { ok: true, image };
}

export function readImage(id: string): ImageBytes | null {
  if (!ID_SHAPE.test(id)) return null;
  let bytes: Buffer;
  try {
    bytes = readFileSync(blobPath(id));
  } catch {
    return null;
  }
  const mediaType = sniffStoredImageMediaType(bytes);
  if (mediaType === null) return null;
  return { bytes, mediaType };
}

// Only the sent ids: an admission can be in flight at send time, and a project-wide release hands it to the sweep.
export function settlePending(cwd: string, sentIds: readonly string[]): void {
  const hash = workspaceHash(cwd);
  for (const id of sentIds) {
    if (pending.get(id) === hash) pending.delete(id);
  }
}

function dropPendingFor(hash: string): void {
  for (const [id, ws] of pending) {
    if (ws === hash) pending.delete(id);
  }
}

export function releaseAllPending(cwd: string): void {
  dropPendingFor(workspaceHash(cwd));
  scheduleGc();
}

export function clearWorkspaceImages(cwd: string, options: { strict?: boolean } = {}): void {
  const hash = workspaceHash(cwd);
  removedProjects.add(hash);
  projectGenerations.set(hash, (projectGenerations.get(hash) ?? 0) + 1);
  dropPendingFor(hash);
  try {
    rmSync(join(blobRoot(), hash), { recursive: true, force: true });
  } catch (error) {
    if (options.strict) throw error;
  }
}

type Collection = { phase: 'idle' } | { phase: 'scheduled'; timer: ReturnType<typeof setTimeout> } | { phase: 'scanning'; done: Promise<void> };
let collection: Collection = { phase: 'idle' };

export async function gcSweep(): Promise<void> {
  if (!idleProvider()) return;
  const roots = new Set(pending.keys());
  if (liveRootsProvider) for (const id of imageIdsInEvents(liveRootsProvider())) roots.add(id);
  if (draftRootsProvider) for (const id of draftRootsProvider()) roots.add(id);
  if (archiveRootsProvider) for (const id of archiveRootsProvider()) roots.add(id);
  if (canvasRootsProvider) {
    const canvas = canvasRootsProvider();
    if (!canvas.complete) return;
    for (const id of canvas.ids) roots.add(id);
  }
  await collectImages({ root: stateRoot(), canvasDir: canvasDir(), roots: [...roots], ...imageGcOwner() }).catch((error: unknown) => {
    log('images').error('image cleanup skipped', { error });
  });
}

export function scheduleGc(): void {
  if (collection.phase !== 'idle') return;
  const scheduled = { phase: 'scheduled' as const, timer: setTimeout(() => {
    if (collection !== scheduled) return;
    const done = gcSweep();
    const scanning = { phase: 'scanning' as const, done };
    collection = scanning;
    void done.catch((error: unknown) => { log('images').error('image cleanup skipped', { error }); }).finally(() => {
      if (collection === scanning) collection = { phase: 'idle' };
    });
  }, 0) };
  scheduled.timer.unref?.();
  collection = scheduled;
}

export function resetImagesStore(): void {
  invalidateImageGc();
  if (collection.phase === 'scheduled') clearTimeout(collection.timer);
  collection = { phase: 'idle' };
  pending.clear();
  removedProjects.clear();
  projectGenerations.clear();
  liveRootsProvider = undefined;
  draftRootsProvider = undefined;
  archiveRootsProvider = undefined;
  canvasRootsProvider = undefined;
  idleProvider = () => true;
}
