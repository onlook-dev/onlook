import type { Input } from 'electron';
import { isMac } from '../env/platform.js';

/** ⌘[ and ⌘] on macOS, Ctrl+[ and Ctrl+] elsewhere: back and forward through the app's history. */
export function navDeltaForInput(
  input: Pick<Input, 'type' | 'key' | 'meta' | 'control' | 'alt' | 'shift'>,
  mac = isMac(),
): -1 | 1 | undefined {
  if (input.type !== 'keyDown') return undefined;
  if (input.alt || input.shift) return undefined;
  if (mac ? !input.meta || input.control : !input.control || input.meta) return undefined;
  if (input.key === '[') return -1;
  if (input.key === ']') return 1;
  return undefined;
}
