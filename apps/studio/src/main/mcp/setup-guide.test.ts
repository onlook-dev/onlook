import { describe, expect, it } from 'bun:test';
import { setupGuide } from './setup-guide.js';

describe('the setup guide', () => {
  it('keeps every stop for an app that uses the connection file', () => {
    const guide = setupGuide({ url: 'http://127.0.0.1:47820/mcp', connectionFile: '/example/mcp.json' });
    for (const text of ['/example/mcp.json', 'tokenUrl', 'stdio', 'command', 'args', 'null', 'bridge', 'quit and reopen Onlook']) {
      expect(guide).toContain(text);
    }
    expect(guide.split('stop without changing any settings').length - 1).toBe(2);
  });
});
