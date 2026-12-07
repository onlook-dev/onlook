type Notification = { run: () => void | Promise<void>; complete: () => void };
type QueueState = { phase: 'idle' | 'closed' } | { phase: 'draining'; notifications: Notification[] };

export class NotificationQueue {
  private state: QueueState = { phase: 'idle' };
  private readonly failed: (error: unknown) => void;

  constructor(failed: (error: unknown) => void) {
    this.failed = failed;
  }

  enqueue(run: () => void | Promise<void>): void | Promise<void> {
    if (this.state.phase === 'closed') return;
    if (this.state.phase === 'draining') {
      const owner = this.state;
      return new Promise<void>((complete) => owner.notifications.push({ run, complete }));
    }
    const owner: Extract<QueueState, { phase: 'draining' }> = { phase: 'draining', notifications: [{ run, complete: () => {} }] };
    this.state = owner;
    return this.drain(owner);
  }

  close(): void {
    const owner = this.state;
    this.state = { phase: 'closed' };
    if (owner.phase === 'draining') for (const notification of owner.notifications.splice(0)) notification.complete();
  }

  private drain(owner: Extract<QueueState, { phase: 'draining' }>): void | Promise<void> {
    while (this.state === owner) {
      const notification = owner.notifications.shift();
      if (notification === undefined) {
        this.state = { phase: 'idle' };
        return;
      }
      let pending: void | Promise<void> = undefined;
      try {
        pending = notification.run();
      } catch (error) {
        this.failed(error);
      }
      if (pending !== undefined) {
        return pending.catch(this.failed).then(() => {
          notification.complete();
          return this.drain(owner);
        });
      }
      notification.complete();
    }
  }
}
