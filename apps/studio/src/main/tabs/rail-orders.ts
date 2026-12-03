import { IPC_EMIT, type ChromeSlotsPush } from '@studio/events';
import { sendToRenderer, type Sink } from './broadcast.js';

type Rails = { left?: boolean; right?: boolean };

interface Waiting {
  contents: Sink & { id: number };
  hidden: Rails;
  done: (sent: boolean) => void;
}

/** A tab still landing its Project clears its rails when the landing completes, so an order to an unsettled tab waits for its live band (ONL-3492). */
export class RailOrders {
  private readonly waiting = new Map<string, Waiting>();

  heard(senderId: number, push: ChromeSlotsPush): void {
    if (push.phase !== 'live') return;
    const waiting = this.waiting.get(push.tabId);
    if (waiting === undefined || waiting.contents.id !== senderId) return;
    this.waiting.delete(push.tabId);
    waiting.done(send(push.tabId, waiting.contents, waiting.hidden));
  }

  order(tabId: string, contents: Sink & { id: number }, hidden: Rails, options: { isSettled: boolean; limitMs: number }): Promise<boolean> {
    this.waiting.get(tabId)?.done(false);
    this.waiting.delete(tabId);
    if (options.isSettled) return Promise.resolve(send(tabId, contents, hidden));
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.waiting.get(tabId)?.done === done) this.waiting.delete(tabId);
        resolve(false);
      }, options.limitMs);
      const done = (sent: boolean): void => {
        clearTimeout(timer);
        resolve(sent);
      };
      this.waiting.set(tabId, { contents, hidden, done });
    });
  }
}

function send(tabId: string, contents: Sink, hidden: Rails): boolean {
  if (contents.isDestroyed()) return false;
  for (const side of ['left', 'right'] as const) {
    const value = hidden[side];
    if (value !== undefined) sendToRenderer(contents, IPC_EMIT.chromeActionForwarded, { tabId, slot: 'rail', side, hidden: value });
  }
  return true;
}
