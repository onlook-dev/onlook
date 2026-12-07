import { expect, it } from 'bun:test';
import type { BaseWindow } from 'electron';
import { auxiliaryWindowOptions, showAuxiliaryWindow } from './auxiliary.js';

it('keeps auxiliary windows hidden when headless and shows them immediately otherwise', () => {
  const previous = process.env['AGENT_HEADLESS'];
  const actions: string[] = [];
  const window = { isMinimized: () => true, restore: () => actions.push('restore'), show: () => actions.push('show') } as unknown as BaseWindow;
  try {
    expect(auxiliaryWindowOptions(36).show).toBe(false);
    process.env['AGENT_HEADLESS'] = '1'; showAuxiliaryWindow(window);
    expect(actions).toEqual([]);
    delete process.env['AGENT_HEADLESS']; showAuxiliaryWindow(window);
    expect(actions).toEqual(['restore', 'show']);
  } finally { if (previous === undefined) delete process.env['AGENT_HEADLESS']; else process.env['AGENT_HEADLESS'] = previous; }
});
