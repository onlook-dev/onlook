import { describe, expect, it } from 'bun:test';
import { ClaudeTurnLifecycle, type ClaudeTurnEvent } from './turn-lifecycle.js';

describe('Claude turn lifecycle', () => {
  const events: ClaudeTurnEvent[] = [
    { type: 'begin', handoff: 'local' }, { type: 'begin', handoff: 'handed-off' },
    { type: 'prompt-pushed' }, { type: 'prompt-handed-off' }, { type: 'boundary' }, { type: 'interrupt' },
    { type: 'result' }, { type: 'local-cancel' }, { type: 'turn-abandoned' }, { type: 'stream', value: true },
    { type: 'stream', value: false }, { type: 'close' },
  ];
  const phases: { name: string; setup: ClaudeTurnEvent[] }[] = [
    { name: 'idle', setup: [] },
    { name: 'working-local', setup: [{ type: 'begin', handoff: 'local' }, { type: 'stream', value: true }] },
    { name: 'working-handed-off', setup: [{ type: 'begin', handoff: 'local' }, { type: 'prompt-handed-off' }, { type: 'stream', value: true }] },
    { name: 'boundary-local', setup: [{ type: 'begin', handoff: 'local' }, { type: 'boundary' }] },
    { name: 'boundary-handed-off', setup: [{ type: 'begin', handoff: 'handed-off' }, { type: 'boundary' }] },
    { name: 'interrupting-local', setup: [{ type: 'begin', handoff: 'local' }, { type: 'interrupt' }] },
    { name: 'interrupting-handed-off', setup: [{ type: 'begin', handoff: 'handed-off' }, { type: 'interrupt' }] },
    { name: 'interrupting-settled', setup: [{ type: 'interrupt' }] },
    { name: 'interrupting-abandoned-local', setup: [{ type: 'begin', handoff: 'local' }, { type: 'interrupt' }, { type: 'turn-abandoned' }] },
    { name: 'interrupting-abandoned-handed-off', setup: [{ type: 'begin', handoff: 'handed-off' }, { type: 'interrupt' }, { type: 'turn-abandoned' }] },
    { name: 'locally-cancelled', setup: [{ type: 'begin', handoff: 'local' }, { type: 'interrupt' }, { type: 'local-cancel' }] },
    { name: 'closed', setup: [{ type: 'close' }] },
    { name: 'closed-open', setup: [{ type: 'begin', handoff: 'local' }, { type: 'stream', value: true }, { type: 'close' }] },
  ];

  for (const { name, setup } of phases) {
    for (const event of events) {
      it(`${name} handles ${event.type}${event.type === 'stream' ? ` ${event.value}` : event.type === 'begin' ? ` ${event.handoff}` : ''}`, () => {
        const lifecycle = new ClaudeTurnLifecycle();
        for (const step of setup) lifecycle.dispatch(step);
        const before = lifecycle.snapshot;
        lifecycle.dispatch(event);
        const after = lifecycle.snapshot;
        if (before.kind === 'closed') {
          expect(after).toEqual(event.type === 'stream' && !event.value ? { ...before, streaming: false } : before);
          return;
        }
        switch (event.type) {
          case 'begin':
            expect(lifecycle.turnOpen).toBe(true);
            expect(lifecycle.interrupting).toBe(before.kind === 'interrupting' && (before.turn === 'open' || event.handoff === 'handed-off'));
            expect(after).toMatchObject({ handoff: event.handoff });
            expect(lifecycle.localTurn).toBe(event.handoff === 'local');
            break;
          case 'prompt-pushed':
            expect(lifecycle.boundarySeen).toBe(false);
            if ('handoff' in before) expect(after).toMatchObject({ handoff: before.handoff });
            break;
          case 'prompt-handed-off':
            expect(after).toEqual('handoff' in before && (before.kind === 'working' || before.turn === 'open')
              ? { ...before, handoff: 'handed-off' }
              : before);
            expect(lifecycle.localTurn).toBe(false);
            break;
          case 'boundary':
            expect(lifecycle.boundarySeen).toBe(before.kind !== 'idle');
            break;
          case 'interrupt':
            expect(after.kind).toBe('interrupting');
            if ('handoff' in before) expect(after).toMatchObject({ handoff: before.handoff });
            break;
          case 'local-cancel':
            expect(after).toEqual(before.kind === 'interrupting' && before.turn === 'open' && before.handoff === 'local'
              ? { kind: 'idle', streaming: false }
              : before);
            break;
          case 'result':
            expect(after.kind).toBe('idle');
            expect(lifecycle.turnOpen).toBe(false);
            expect(lifecycle.interrupting).toBe(false);
            break;
          case 'turn-abandoned':
            expect(lifecycle.turnOpen).toBe(false);
            expect(lifecycle.interrupting).toBe(before.kind === 'interrupting');
            break;
          case 'stream':
            expect(lifecycle.streaming).toBe(event.value);
            break;
          case 'close':
            expect(lifecycle.closed).toBe(true);
            expect(lifecycle.interrupting).toBe(true);
        }
      });
    }
  }

  it('closes the turn before the streaming falling edge releases a held prompt', () => {
    const lifecycle = new ClaudeTurnLifecycle();
    lifecycle.dispatch({ type: 'begin', handoff: 'local' });
    lifecycle.dispatch({ type: 'stream', value: true });
    lifecycle.dispatch({ type: 'result' });
    expect([lifecycle.turnOpen, lifecycle.streaming]).toEqual([false, true]);
    lifecycle.dispatch({ type: 'stream', value: false });
    lifecycle.dispatch({ type: 'begin', handoff: 'local' });
    expect(lifecycle.snapshot.kind).toBe('working');
  });

  it('late stream frames after close cannot restart work', () => {
    const lifecycle = new ClaudeTurnLifecycle();
    lifecycle.dispatch({ type: 'begin', handoff: 'local' });
    lifecycle.dispatch({ type: 'stream', value: true });
    lifecycle.dispatch({ type: 'close' });
    lifecycle.dispatch({ type: 'stream', value: false });
    lifecycle.dispatch({ type: 'stream', value: true });
    lifecycle.dispatch({ type: 'result' });
    expect(lifecycle.snapshot).toEqual({ kind: 'closed', turn: 'open', streaming: false });
  });
});
