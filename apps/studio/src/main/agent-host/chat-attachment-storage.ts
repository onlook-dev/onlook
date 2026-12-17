import { decodeSampleAttachment, encodeSampleAttachment, type StudioEvent } from '@studio/events';

type UserEvent = Extract<StudioEvent, { type: 'message.user' }>;
export type StoredChatEvent = Exclude<StudioEvent, UserEvent> | (Omit<UserEvent, 'attachments'> & { attachments?: unknown[] });

function mapAttachments(event: StoredChatEvent, map: (attachment: unknown) => unknown): StoredChatEvent {
  if (event.type !== 'message.user' || !Array.isArray(event.attachments)) return event;
  const attachments = event.attachments.map(map);
  if (attachments.every((attachment, index) => attachment === event.attachments?.[index])) return event;
  return { ...event, attachments };
}

export function encodeChatEvent(event: StoredChatEvent): StoredChatEvent {
  return mapAttachments(event, encodeSampleAttachment);
}

export function decodeChatEvent(event: StoredChatEvent, onLegacy?: () => void): StudioEvent {
  if (onLegacy !== undefined && encodeChatEvent(event) !== event) onLegacy();
  return mapAttachments(event, decodeSampleAttachment) as StudioEvent;
}
