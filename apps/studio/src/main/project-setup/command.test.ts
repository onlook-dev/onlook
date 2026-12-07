import { describe, expect, it } from 'bun:test';
import { substitutePort } from './command.js';

describe('Port substitution', () => {
  it('replaces every exact placeholder without interpreting the command', () => {
    expect(substitutePort('PORT={{port}} vite --port {{port}}', 4567)).toBe('PORT=4567 vite --port 4567');
    expect(substitutePort('echo "{{port}}" && echo \'{{port}}\'', 4567)).toBe('echo "4567" && echo \'4567\'');
    expect(substitutePort('vite --port {port} $PORT', 4567)).toBe('vite --port {port} $PORT');
  });
});
