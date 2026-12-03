import { nextTaskPicturesIn, SUGGEST_NEXT_TASKS_TOOL, SUGGEST_NEXT_TASKS_TOOL_NAME, type StudioEvent } from '@studio/events';

export class EventImageRoots {
  readonly ids = new Set<string>();
  private readonly offers = new Set<string>();

  append(events: readonly StudioEvent[]): void {
    for (const event of events) {
      if (event.type === 'message.user') {
        for (const ref of event.attachments ?? []) if ('id' in ref) this.ids.add(ref.id);
      } else if (event.type === 'tool.start') {
        if (event.name === SUGGEST_NEXT_TASKS_TOOL || event.name === SUGGEST_NEXT_TASKS_TOOL_NAME) this.offers.add(event.toolCallId);
      } else if (event.type === 'tool.end') {
        for (const ref of event.images ?? []) this.ids.add(ref.id);
        if (this.offers.delete(event.toolCallId)) {
          for (const picture of nextTaskPicturesIn(event.result) ?? []) if (picture !== undefined && 'clip' in picture) this.ids.add(picture.clip);
        }
      }
    }
  }
}

export function imageIdsInEvents(events: readonly StudioEvent[]): Set<string> {
  const roots = new EventImageRoots();
  roots.append(events);
  return roots.ids;
}
