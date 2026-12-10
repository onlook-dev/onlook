import { describe, expect, it } from 'bun:test';
import type { AgentRelay, AgentRelayExecutor, AgentRelayLink } from './client.js';
import { holdRelay } from './relay-holder.js';

const executor: AgentRelayExecutor = { call: async () => ({ content: [] }) };
const device = { appVersion: '1.0.0' };

function fakeRelay(throws: { attach?: boolean; onLink?: boolean; detach?: boolean } = {}) {
  const events: string[] = [];
  let listener: ((link: AgentRelayLink) => void) | undefined;
  const relay: AgentRelay = {
    attach: (given) => {
      if (throws.attach) throw new Error('attach refused');
      events.push(given === executor ? 'attach' : 'attach-other');
      return () => {
        events.push('detach');
        if (throws.detach) throw new Error('detach refused');
      };
    },
    onLink: (next) => {
      if (throws.onLink) throw new Error('onLink refused');
      events.push('watch');
      listener = next;
      return () => {
        events.push('unwatch');
        listener = undefined;
      };
    },
    link: () => 'off',
    serverUrl: () => undefined,
    clients: async () => [],
    revoke: async () => {},
  };
  return { relay, events, emit: (link: AgentRelayLink) => listener?.(link) };
}

function holder() {
  const links: AgentRelayLink[] = [];
  const failures: string[] = [];
  const held = holdRelay({ link: (link) => links.push(link), failed: (step) => failures.push(step) });
  return { held, links, failures };
}

describe('holdRelay', () => {
  it('attaches the offer to each provider relay in turn and lets go of the one before', () => {
    const { held, links } = holder();
    const first = fakeRelay();
    const second = fakeRelay();
    held.serve(first.relay);
    expect(first.events).toEqual([]);
    held.offer(executor, device);
    expect(first.events).toEqual(['attach', 'watch']);
    first.emit('connected');
    held.serve(second.relay);
    expect(first.events).toEqual(['attach', 'watch', 'unwatch', 'detach']);
    expect(second.events).toEqual(['attach', 'watch']);
    first.emit('down');
    second.emit('down');
    expect(links).toEqual(['connected', 'down']);
    held.serve(undefined);
    expect(second.events).toEqual(['attach', 'watch', 'unwatch', 'detach']);
  });

  it('a relay that throws on attach is logged, never thrown, and the next relay still attaches', () => {
    const { held, failures } = holder();
    held.offer(executor, device);
    expect(() => held.serve(fakeRelay({ attach: true }).relay)).not.toThrow();
    const next = fakeRelay();
    held.serve(next.relay);
    expect(failures).toEqual(['attach']);
    expect(next.events).toEqual(['attach', 'watch']);
  });

  it('a relay that throws on onLink stays attached and is still detached on the next swap', () => {
    const { held, failures } = holder();
    const broken = fakeRelay({ onLink: true });
    held.offer(executor, device);
    held.serve(broken.relay);
    held.serve(fakeRelay().relay);
    expect(failures).toEqual(['watch']);
    expect(broken.events).toEqual(['attach', 'detach']);
  });

  it('a detach that throws does not keep the next relay from attaching, and is not called twice', () => {
    const { held, failures } = holder();
    const broken = fakeRelay({ detach: true });
    const next = fakeRelay();
    held.offer(executor, device);
    held.serve(broken.relay);
    held.serve(next.relay);
    held.serve(undefined);
    held.serve(undefined);
    expect(failures).toEqual(['detach']);
    expect(broken.events).toEqual(['attach', 'watch', 'unwatch', 'detach']);
    expect(next.events).toEqual(['attach', 'watch', 'unwatch', 'detach']);
  });
});
