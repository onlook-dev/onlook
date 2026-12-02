import { describe, expect, it } from 'bun:test';
import { DraftFlushCoordinator, DRAFT_FLUSH_TIMEOUT_MS } from './flush.js';

function fixture() {
  const timers = new Map<() => void, number>();
  const warnings: { viewId: number; reason: string }[] = [];
  const coordinator = new DraftFlushCoordinator(
    (viewId, reason) => { warnings.push({ viewId, reason }); },
    (callback, delay) => {
      timers.set(callback, delay);
      return () => { timers.delete(callback); };
    },
  );
  const port = (id: number) => {
    const listeners = new Set<() => void>();
    const requests: number[] = [];
    let destroyed = false;
    let crashed = false;
    return {
      id,
      owner: `project-${id}`,
      requests,
      listeners,
      isDestroyed: () => destroyed,
      isCrashed: () => crashed,
      request: (requestId: number) => { requests.push(requestId); },
      onDestroyed: (listener: () => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      destroy: () => {
        destroyed = true;
        for (const listener of listeners) listener();
      },
      crash: () => {
        crashed = true;
        for (const listener of listeners) listener();
      },
    };
  };
  const expire = () => {
    for (const callback of [...timers.keys()]) callback();
  };
  return { coordinator, timers, warnings, port, expire };
}

describe('composer draft flush requests', () => {
  it('skips crashed views without sending or scheduling a deadline', async () => {
    const { coordinator, port, timers, warnings } = fixture();
    const view = port(1);
    view.crash();
    await coordinator.flush(view);
    expect(view.requests).toEqual([]);
    expect(timers.size).toBe(0);
    expect(warnings).toEqual([]);
  });

  it('settles a pending flush when its renderer crashes', async () => {
    const { coordinator, port, timers, warnings } = fixture();
    const view = port(1);
    const pending = coordinator.flush(view);
    view.crash();
    await pending;
    expect(timers.size).toBe(0);
    expect(view.listeners.size).toBe(0);
    await coordinator.flush(view);
    expect(view.requests).toHaveLength(1);
    expect(warnings).toEqual([]);
  });
  it('supersedes a pending flush when the view changes Projects', async () => {
    const { coordinator, port, timers } = fixture();
    const view = port(1);
    const outgoing = coordinator.flush(view);
    const oldId = view.requests[0]!;
    view.owner = 'replacement';
    const incoming = coordinator.flush(view);
    expect(incoming === outgoing).toBe(false);
    await outgoing;
    expect(timers.size).toBe(1);
    coordinator.acknowledge(view.id, oldId);
    expect(timers.size).toBe(1);
    coordinator.acknowledge(view.id, view.requests[1]);
    await incoming;
    expect(timers.size).toBe(0);
  });
  it('joins repeated requests until the same view acknowledges the live request', async () => {
    const { coordinator, timers, warnings, port } = fixture();
    const view = port(1);
    const pending = coordinator.flush(view);
    expect(coordinator.flush(view)).toBe(pending);
    expect(view.requests).toHaveLength(1);
    expect(view.listeners.size).toBe(1);
    expect(timers.size).toBe(1);
    let completed = false;
    void pending.then(() => { completed = true; });
    await Promise.resolve();
    expect(completed).toBe(false);
    coordinator.acknowledge(view.id, view.requests[0]);
    await pending;
    expect(completed).toBe(true);
    expect(timers.size).toBe(0);
    expect(view.listeners.size).toBe(0);
    expect(warnings).toEqual([]);
  });

  it('ignores cross-view, malformed and stale acknowledgements', async () => {
    const { coordinator, port, timers } = fixture();
    const first = port(1);
    const second = port(2);
    const firstPending = coordinator.flush(first);
    const secondPending = coordinator.flush(second);
    coordinator.acknowledge(first.id, second.requests[0]);
    coordinator.acknowledge(second.id, first.requests[0]);
    coordinator.acknowledge(first.id, String(first.requests[0]));
    coordinator.acknowledge(first.id, undefined);
    coordinator.acknowledge(first.id, { requestId: first.requests[0] });
    coordinator.acknowledge(3, first.requests[0]);
    expect(timers.size).toBe(2);
    coordinator.acknowledge(first.id, first.requests[0]);
    await firstPending;
    const nextPending = coordinator.flush(first);
    expect(first.requests[1]).not.toBe(first.requests[0]);
    coordinator.acknowledge(first.id, first.requests[0]);
    expect(timers.size).toBe(2);
    coordinator.acknowledge(first.id, first.requests[1]);
    coordinator.acknowledge(second.id, second.requests[0]);
    await Promise.all([nextPending, secondPending]);
    expect(timers.size).toBe(0);
  });

  it('completes on destruction and removes its timer and listener', async () => {
    const { coordinator, timers, warnings, port } = fixture();
    const view = port(1);
    const pending = coordinator.flush(view);
    view.destroy();
    await pending;
    expect(timers.size).toBe(0);
    expect(view.listeners.size).toBe(0);
    coordinator.acknowledge(view.id, view.requests[0]);
    await coordinator.flush(view);
    expect(view.requests).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it('skips a view already destroyed without allocating a request', async () => {
    const { coordinator, timers, port } = fixture();
    const view = port(1);
    view.destroy();
    await coordinator.flush(view);
    expect(view.requests).toEqual([]);
    expect(view.listeners.size).toBe(0);
    expect(timers.size).toBe(0);
  });

  it('bounds parallel flushes and warns once per timed-out view', async () => {
    const { coordinator, timers, warnings, port, expire } = fixture();
    const first = port(1);
    const second = port(2);
    const firstPending = coordinator.flush(first);
    const joined = coordinator.flush(first);
    const secondPending = coordinator.flush(second);
    expect([...timers.values()]).toEqual([DRAFT_FLUSH_TIMEOUT_MS, DRAFT_FLUSH_TIMEOUT_MS]);
    expect(DRAFT_FLUSH_TIMEOUT_MS).toBeGreaterThan(0);
    expect(DRAFT_FLUSH_TIMEOUT_MS).toBeLessThanOrEqual(300);
    expire();
    await Promise.all([firstPending, joined, secondPending]);
    expect(timers.size).toBe(0);
    expect(first.listeners.size).toBe(0);
    expect(second.listeners.size).toBe(0);
    expect(warnings).toEqual([
      { viewId: 1, reason: 'timeout' },
      { viewId: 2, reason: 'timeout' },
    ]);
    const nextPending = coordinator.flush(first);
    coordinator.acknowledge(first.id, first.requests[0]);
    expect(timers.size).toBe(1);
    coordinator.acknowledge(first.id, first.requests[1]);
    await nextPending;
    expect(timers.size).toBe(0);
  });

  it('releases a failed send and allows a new request', async () => {
    const { coordinator, timers, warnings, port } = fixture();
    const view = port(1);
    await coordinator.flush({ ...view, request: () => { throw new Error('closed'); } });
    expect(timers.size).toBe(0);
    expect(view.listeners.size).toBe(0);
    expect(warnings).toEqual([{ viewId: 1, reason: 'send-failure' }]);
    const pending = coordinator.flush(view);
    coordinator.acknowledge(view.id, view.requests[0]);
    await pending;
    expect(timers.size).toBe(0);
    expect(view.listeners.size).toBe(0);
  });

  it('installs pending state before sending so an immediate acknowledgement is not lost', async () => {
    const { coordinator, timers, warnings, port } = fixture();
    const view = port(1);
    await coordinator.flush({
      ...view,
      request: (requestId) => { coordinator.acknowledge(view.id, requestId); },
    });
    expect(timers.size).toBe(0);
    expect(view.listeners.size).toBe(0);
    expect(warnings).toEqual([]);
  });

  it('remains settled when destruction, a late timer and an acknowledgement race', async () => {
    const { coordinator, timers, warnings, port } = fixture();
    const view = port(1);
    const pending = coordinator.flush(view);
    const lateTimers = [...timers.keys()];
    view.destroy();
    for (const callback of lateTimers) callback();
    coordinator.acknowledge(view.id, view.requests[0]);
    await pending;
    expect(warnings).toEqual([]);
    expect(timers.size).toBe(0);
    expect(view.listeners.size).toBe(0);
  });
});
