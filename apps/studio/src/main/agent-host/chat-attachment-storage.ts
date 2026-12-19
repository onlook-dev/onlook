import { decodeSampleAttachment, encodeSampleAttachment, type StudioEvent } from '@studio/events';

type UserEvent = Extract<StudioEvent, { type: 'message.user' }>;
export type StoredChatEvent = Exclude<StudioEvent, UserEvent> | (Omit<UserEvent, 'attachments'> & { attachments?: unknown[] });

function mapAttachments(event: StoredChatEvent, map: (attachment: unknown) => unknown): StoredChatEvent {
  if (event.type !== 'message.user' || !Array.isArray(event.attachments)) return event;
  const attachments = event.attachments.map(map);
  if (attachments.every((attachment, index) => attachment === event.attachments?.[index])) return event;
  return { ...event, attachments };
}

function withoutProjectDefinitions(event: StoredChatEvent): StoredChatEvent {
  if (event.type !== 'session.settings' || event.connectors == null) return event;
  const { connectors } = event;
  const servers = connectors.servers.map((server) => {
    const project = server.project;
    if (project === undefined || (project.definition === undefined && project.host === undefined)) return server;
    return { ...server, project: { fingerprint: project.fingerprint, enabled: project.enabled, supported: project.supported } };
  });
  return servers.every((server, index) => server === connectors.servers[index]) ? event : { ...event, connectors: { ...connectors, servers } };
}

export function encodeChatEvent(event: StoredChatEvent): StoredChatEvent {
  return withoutProjectDefinitions(mapAttachments(event, encodeSampleAttachment));
}

export function decodeChatEvent(event: StoredChatEvent, onLegacy?: () => void): StudioEvent {
  if (onLegacy !== undefined && encodeChatEvent(event) !== event) onLegacy();
  return withoutProjectDefinitions(mapAttachments(event, decodeSampleAttachment)) as StudioEvent;
}
