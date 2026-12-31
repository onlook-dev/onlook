import { isUserSpoken, type StudioEvent } from '@studio/events';
import { imageIdsInEvents } from '../images/store.js';
import { log } from '../log/index.js';
import { defineDomain } from '../state/store.js';
import { decodeChatEvent, encodeChatEvent, type StoredChatEvent } from './chat-attachment-storage.js';
import { isQuotaEvent } from './rate-limits.js';
import { harnessKey, type SessionHarness } from './sessions.js';

const logger = log('agent-host');

export interface ArchivedChat {
  sessionId: string;
  /** ISO, so the follow-up list can order without a storage change (ONL-2325). */
  archivedAt: string;
  events: StudioEvent[];
}

type StoredArchivedChat = Omit<ArchivedChat, 'events'> & { events: StoredChatEvent[] };
interface ChatHistoryState { byWorkspace: Record<string, StoredArchivedChat[]> }

/** Oldest first; the cap trims the front, so the chat a user just left is never the one dropped (ONL-2198). */
export const MAX_ARCHIVED_CHATS = 20;

// Sanitised per entry, never quarantined: this file is the only copy (ONL-2198).
const domain = defineDomain<ChatHistoryState>({
  name: 'chat-history',
  version: 1,
  fallback: () => ({ byWorkspace: {} }),
  // Written back: returning empty here overwrites every archived chat (ONL-2198).
  migrate: (data) => ({ byWorkspace: salvage(data) }),
});

function isEvent(value: unknown): value is StoredChatEvent {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as { seq?: unknown; type?: unknown };
  return typeof row.seq === 'number' && typeof row.type === 'string';
}

function sanitise(value: unknown): ArchivedChat | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const chat = value as Partial<StoredArchivedChat>;
  if (typeof chat.sessionId !== 'string') return undefined;
  if (typeof chat.archivedAt !== 'string') return undefined;
  if (!Array.isArray(chat.events)) return undefined;
  // Dropped whole: a half-valid conversation restores rows that never happened.
  if (!chat.events.every(isEvent)) return undefined;
  return {
    sessionId: chat.sessionId,
    archivedAt: chat.archivedAt,
    events: chat.events.map(row => decodeChatEvent(row)).filter(row => !isQuotaEvent(row)),
  };
}

function encodeChat(chat: StoredArchivedChat): StoredArchivedChat {
  const events = chat.events.map(encodeChatEvent);
  return events.every((event, index) => event === chat.events[index]) ? chat : { ...chat, events };
}

function salvage(data: unknown): Record<string, StoredArchivedChat[]> {
  const byWorkspace = workspaces(data as ChatHistoryState | null);
  const kept: Record<string, StoredArchivedChat[]> = {};
  for (const [key, chats] of Object.entries(byWorkspace)) {
    if (!Array.isArray(chats)) continue;
    const usable = chats.map(sanitise).filter((chat): chat is ArchivedChat => chat !== undefined);
    if (usable.length > 0) kept[key] = usable.slice(-MAX_ARCHIVED_CHATS).map(encodeChat);
  }
  return kept;
}

// A version-matched file can still be hollow; `data: null` is a real shape on disk, not corruption.
function workspaces(state: ChatHistoryState | null): Record<string, StoredArchivedChat[]> {
  const byWorkspace = state?.byWorkspace;
  return typeof byWorkspace === 'object' && byWorkspace !== null ? byWorkspace : {};
}

function chatsAt(state: ChatHistoryState | null, key: string): ArchivedChat[] {
  const stored = workspaces(state)[key];
  if (!Array.isArray(stored)) return [];
  const usable: ArchivedChat[] = [];
  for (const entry of stored) {
    const chat = sanitise(entry);
    if (chat !== undefined) usable.push(chat);
  }
  return usable;
}

export function readArchivedChats(cwd: string, harness: SessionHarness): ArchivedChat[] {
  const key = harnessKey(cwd, harness);
  const state = domain.read();
  const byWorkspace = workspaces(state);
  const stored = byWorkspace[key];
  if (Array.isArray(stored)) {
    const encoded = stored.map(chat => Array.isArray(chat?.events) && chat.events.every(isEvent) ? encodeChat(chat) : chat);
    if (encoded.some((chat, index) => chat !== stored[index])) {
      try { domain.write({ ...state, byWorkspace: { ...byWorkspace, [key]: encoded } }); }
      catch (error) { logger.error('archived Sample attachment migration could not be saved', { error }); }
    }
  }
  return chatsAt(state, key);
}

/** Undebounced: the archive has to be on disk before anything clears the conversation it holds (ONL-2198). */
export function archiveChat(
  cwd: string,
  harness: SessionHarness,
  chat: { sessionId: string; events: readonly StudioEvent[] },
): void {
  const key = harnessKey(cwd, harness);
  const entry: ArchivedChat = {
    sessionId: chat.sessionId,
    archivedAt: new Date().toISOString(),
    events: chat.events.filter((row) => !isQuotaEvent(row)),
  };
  try {
    domain.update((state) => {
      // Sanitised, never spread: an unguarded shape written back throws on every later read.
      const byWorkspace: Record<string, StoredArchivedChat[]> = {};
      for (const stored of Object.keys(workspaces(state))) {
        byWorkspace[stored] = chatsAt(state, stored).map(encodeChat);
      }
      byWorkspace[key] = [...(byWorkspace[key] ?? []), encodeChat(entry)].slice(-MAX_ARCHIVED_CHATS);
      return { byWorkspace };
    });
  } catch (error) {
    // A failed save stays in the cache, where it would pass for archived and let the chat be cleared (ONL-3812).
    resetChatHistoryCache();
    throw error;
  }
}

// A restore renumbers rows, so an event id doesn't survive one; when it was said does.
const spokenRows = (events: readonly StudioEvent[]): string[] =>
  events.flatMap((event) => event.type === 'message.user' && isUserSpoken(event) ? [`${String(event.ts)} ${event.text}`] : []);

/** For a chat its agent can't resume. Skips one with nothing the user said, and one New chat or a switch already archived: either would push out a real chat (ONL-3812). */
export function archiveUnresumableChat(cwd: string, harness: SessionHarness, events: readonly StudioEvent[]): void {
  const spoken = spokenRows(events);
  if (spoken.length === 0) return;
  const isArchived = readArchivedChats(cwd, harness).some((chat) => {
    const kept = new Set(spokenRows(chat.events));
    return spoken.every((said) => kept.has(said));
  });
  if (isArchived) return;
  archiveChat(cwd, harness, { sessionId: events[0]!.sessionId, events });
}

/** A GC root: without it the sweep takes an archived chat's blobs seconds after the new chat starts. */
export function archivedImageIds(): Set<string> {
  const state = domain.read();
  const ids = new Set<string>();
  for (const key of Object.keys(workspaces(state))) {
    for (const chat of chatsAt(state, key)) {
      for (const id of imageIdsInEvents(chat.events)) ids.add(id);
    }
  }
  return ids;
}

export function resetChatHistoryCache(): void {
  domain.reset();
}

export function forgetArchivedChats(cwd: string, harness: SessionHarness): void {
  const key = harnessKey(cwd, harness);
  domain.update((state) => {
    const byWorkspace = { ...workspaces(state) };
    delete byWorkspace[key];
    return { byWorkspace };
  });
}
