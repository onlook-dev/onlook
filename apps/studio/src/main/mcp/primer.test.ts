import { expect, it } from 'bun:test';
import type { OutsideAgentClientKind } from '../telemetry/events.js';
import { primerFor } from './primer.js';

const KINDS: readonly OutsideAgentClientKind[] = ['claude-code', 'codex', 'claude-desktop', 'gemini', 'other'];

it('every kind of client gets a primer that fits in the instructions it keeps', () => {
  for (const kind of KINDS) expect({ kind, fits: primerFor(kind).length <= 4_096 }).toEqual({ kind, fits: true });
});
