import { describe, expect, it, spyOn } from 'bun:test';
import './testing/dom.js';
import { mountHook } from './testing/mountHook.js';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { PENDING_NAME_MS, RenameField, settlePendingName, usePendingName, usePendingNames } from './RenameField.js';

const later = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('a name shown before its save lands', () => {
  it('keeps a superseding name through the old acknowledgement and deadline', async () => {
    const clock = spyOn(Date, 'now').mockReturnValue(1000);
    const hook = await mountHook((saved: string) => usePendingName(saved), 'Home' as string);
    try {
      await hook.settle(() => hook.current[1]('First'));
      clock.mockReturnValue(2000);
      await hook.settle(() => hook.current[1]('Second'));
      await hook.rerender('First');
      expect(hook.current[0]).toBe('Second');
      clock.mockReturnValue(1000 + PENDING_NAME_MS + 1);
      await hook.rerender('Old echo');
      expect(hook.current[0]).toBe('Second');
      await hook.rerender('Second');
      expect(hook.current[0]).toBe('Second');
      await hook.rerender('Saved elsewhere');
      expect(hook.current[0]).toBe('Saved elsewhere');
    } finally {
      await hook.unmount();
      clock.mockRestore();
    }
  });

  it('ignores an expired or acknowledged request after it was superseded', () => {
    const state = { phase: 'pending' as const, requestId: 2, name: 'Latest', until: 100 };
    expect(settlePendingName(state, 1)).toBe(state);
    expect(settlePendingName(state, 2)).toEqual({ phase: 'saved' });
    expect(settlePendingName({ phase: 'saved' }, 2)).toEqual({ phase: 'saved' });
  });
  it('never holds an empty or whitespace-only rename', async () => {
    const hook = await mountHook((saved: string) => usePendingName(saved), 'Home' as string);
    await hook.settle(() => hook.current[1](''));
    expect(hook.current[0]).toBe('Home');
    await hook.settle(() => hook.current[1]('   '));
    expect(hook.current[0]).toBe('Home');
    await hook.unmount();
  });

  it('shows the saved name until a rename is held', async () => {
    const hook = await mountHook((saved: string) => usePendingName(saved), 'Home' as string);
    expect(hook.current[0]).toBe('Home');
    await hook.settle(() => hook.current[1]('Landing'));
    expect(hook.current[0]).toBe('Landing');
    await hook.unmount();
  });

  it('hands back to the saved name once it catches up, even with stray spaces', async () => {
    const hook = await mountHook((saved: string) => usePendingName(saved), 'Home' as string);
    await hook.settle(() => hook.current[1]('Landing '));
    await hook.rerender('Landing');
    expect(hook.current[0]).toBe('Landing');
    await hook.rerender('Renamed elsewhere');
    expect(hook.current[0]).toBe('Renamed elsewhere');
    await hook.unmount();
  });

  it('falls back to the saved name when the rename never lands', async () => {
    const hook = await mountHook((saved: string) => usePendingName(saved), 'Home' as string);
    await hook.settle(() => hook.current[1]('Landing'));
    await hook.settle(() => later(PENDING_NAME_MS + 50));
    expect(hook.current[0]).toBe('Home');
    await hook.unmount();
  });
});

describe('several names held at once', () => {
  type Saved = Readonly<Record<string, string>>;
  const shownFor = (heldName: (id: string) => string | undefined, saved: Saved, id: string): string | undefined => heldName(id) ?? saved[id];

  it('keeps the first page\'s new name while a second page is renamed before either lands', async () => {
    let saved: Saved = { a: 'Home', b: 'About' };
    const hook = await mountHook((names: Saved) => usePendingNames(names), saved);
    await hook.settle(() => hook.current[1]('a', 'Landing'));
    await hook.settle(() => hook.current[1]('b', 'Team'));
    expect(shownFor(hook.current[0], saved, 'a')).toBe('Landing');
    expect(shownFor(hook.current[0], saved, 'b')).toBe('Team');
    saved = { a: 'Landing', b: 'About' };
    await hook.rerender(saved);
    expect(hook.current[0]('a')).toBeUndefined();
    expect(shownFor(hook.current[0], saved, 'b')).toBe('Team');
    await hook.unmount();
  });

  it('lets go of a name whose item is gone', async () => {
    const hook = await mountHook((names: Saved) => usePendingNames(names), { a: 'Home' } as Saved);
    await hook.settle(() => hook.current[1]('a', 'Landing'));
    await hook.rerender({});
    expect(hook.current[0]('a')).toBeUndefined();
    await hook.unmount();
  });

  it('lets go of each held name when its own rename never lands', async () => {
    const hook = await mountHook((names: Saved) => usePendingNames(names), { a: 'Home', b: 'About' } as Saved);
    await hook.settle(() => hook.current[1]('a', 'Landing'));
    await hook.settle(() => later(PENDING_NAME_MS + 50));
    expect(hook.current[0]('a')).toBeUndefined();
    await hook.unmount();
  });
});

describe('a rename committed with Enter', () => {
  async function pressEnter(initialValue: string, typed?: string): Promise<string[]> {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const calls: string[] = [];
    await act(async () => {
      root.render(
        <RenameField
          initialValue={initialValue}
          label="Rename"
          testId="rename"
          onCommit={(name) => calls.push(`commit:${name}`)}
          onCancel={() => calls.push('cancel')}
        />,
      );
    });
    const input = container.querySelector('input') as HTMLInputElement;
    if (typed !== undefined) {
      await act(async () => {
        input.focus();
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, typed);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keyup', { key: 'a', bubbles: true }));
      });
    }
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    const seen = [...calls];
    await act(async () => {
      root.unmount();
    });
    container.remove();
    return seen;
  }

  it('commits a changed name, trimmed', async () => {
    expect(await pressEnter('Untitled project', '  Landing page ')).toEqual(['commit:Landing page']);
  });

  it('closes with no write when the name is unchanged', async () => {
    expect(await pressEnter('Untitled project')).toEqual(['cancel']);
    expect(await pressEnter('Untitled project', ' Untitled project ')).toEqual(['cancel']);
  });

  it('closes with no write when the name is empty', async () => {
    expect(await pressEnter('Untitled project', '   ')).toEqual(['cancel']);
  });
});
