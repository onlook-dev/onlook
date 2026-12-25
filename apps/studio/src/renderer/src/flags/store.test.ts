import { afterEach, describe, expect, it } from 'bun:test';
import { flagEnabled, primeFlags, seedFlags } from './store.js';
import type { StudioFlags } from '@studio/events';

function answering(answer: () => Promise<StudioFlags>): void {
  (globalThis as unknown as { window: { studio: { appFlags: () => Promise<StudioFlags> } } }).window = {
    studio: { appFlags: answer },
  };
}

/** Main's push channel: `push` delivers what main broadcasts once a fresh install's first signed-in read turns flags on (ONL-3608). */
function answeringAndPushing(answer: () => Promise<StudioFlags>): { push: (flags: StudioFlags) => void; listening: () => number } {
  const listeners = new Set<(flags: StudioFlags) => void>();
  (globalThis as unknown as { window: { studio: unknown } }).window = {
    studio: {
      appFlags: answer,
      onFlagsChanged: (listener: (flags: StudioFlags) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
  return { push: (flags) => { for (const listener of listeners) listener(flags); }, listening: () => listeners.size };
}

afterEach(() => {
  seedFlags();
});

describe('the renderer flag store (ONL-2661)', () => {
  it('reads off before main has answered', () => {
    expect(flagEnabled('sections')).toBe(false);
    expect(flagEnabled('connectors')).toBe(false);
    expect(flagEnabled('touchedFiles')).toBe(false);
  });

  it('keeps touched files off until main explicitly opts in and after a legacy answer', async () => {
    seedFlags({ sections: false, connectors: false, touchedFiles: true });
    expect(flagEnabled('touchedFiles')).toBe(true);
    seedFlags();
    answering(async () => ({ sections: false, connectors: false }) as StudioFlags);
    await primeFlags();
    expect(flagEnabled('touchedFiles')).toBe(false);
  });

  it('takes main answer', async () => {
    answering(async () => ({ sections: true, connectors: true, 'invite-tip': true, 'prompt-tip': true, 'frame-covers': true, 'blank-first-moment': true, 'rail-foot': true, 'start-control': true, 'machine-check': true, 'in-place-chat': false, 'preview-window': false, 'canvas-link': false }));
    await primeFlags();
    expect(flagEnabled('sections')).toBe(true);
    expect(flagEnabled('connectors')).toBe(true);
  });

  it('keeps connectors off until a delayed main answer arrives', async () => {
    const { promise, resolve } = Promise.withResolvers<StudioFlags>();
    answering(() => promise);
    const priming = primeFlags();
    expect(flagEnabled('connectors')).toBe(false);
    resolve({ sections: false, connectors: true, 'invite-tip': true, 'prompt-tip': true, 'frame-covers': true, 'blank-first-moment': true, 'rail-foot': true, 'start-control': true, 'machine-check': true, 'in-place-chat': false, 'preview-window': false, 'canvas-link': false });
    await priming;
    expect(flagEnabled('connectors')).toBe(true);
  });

  it('stays off when the bridge refuses, rather than failing the screen it gates', async () => {
    answering(() => Promise.reject(new Error('no bridge')));
    await primeFlags();
    expect(flagEnabled('sections')).toBe(false);
  });

  it('takes the flags main pushes after its first answer', async () => {
    const main = answeringAndPushing(async () => ({ sections: true, connectors: false }) as StudioFlags);
    await primeFlags();
    expect(flagEnabled('githubImport')).toBe(false);
    main.push({ sections: true, connectors: false, githubImport: true, cloudMcp: true } as StudioFlags);
    expect(flagEnabled('githubImport')).toBe(true);
    expect(flagEnabled('cloudMcp')).toBe(true);
  });

  it('keeps a push when the first answer, read before it, arrives after it', async () => {
    const { promise, resolve } = Promise.withResolvers<StudioFlags>();
    const main = answeringAndPushing(() => promise);
    const priming = primeFlags();
    main.push({ sections: true, connectors: false, githubImport: true, cloudMcp: true } as StudioFlags);
    resolve({ sections: true, connectors: false, githubImport: false } as StudioFlags);
    await priming;
    expect(flagEnabled('githubImport')).toBe(true);
  });

  it('stops hearing main once a test seeds its own flags', async () => {
    const main = answeringAndPushing(async () => ({ sections: true, connectors: false }) as StudioFlags);
    await primeFlags();
    seedFlags();
    expect(main.listening()).toBe(0);
  });
});
