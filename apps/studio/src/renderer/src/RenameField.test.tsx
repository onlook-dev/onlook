import { describe, expect, it } from 'bun:test';
import './testing/dom.js';
import { mountHook } from './testing/mountHook.js';
import { PENDING_NAME_MS, usePendingName } from './RenameField.js';

const later = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('a name shown before its save lands', () => {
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
