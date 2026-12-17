import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isOnlookMcpAddress, onlookBridgeCommands, onlookMcpAddresses, onlookMcpDenials, provideOnlookAddresses } from './own-addresses.js';

const made: string[] = [];
afterEach(() => {
  provideOnlookAddresses(() => []);
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function claudeConfigWith(onlook: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'own-addresses-'));
  made.push(dir);
  writeFileSync(join(dir, '.claude.json'), JSON.stringify({ mcpServers: { onlook } }));
  return dir;
}

describe("Onlook's own MCP addresses", () => {
  it('always names the hosted server and the packaged local server, and adds the running ones', () => {
    expect(onlookMcpAddresses()).toEqual(['https://mcp.onlook.com/mcp', 'http://127.0.0.1:47820/mcp']);
    provideOnlookAddresses(() => ['http://127.0.0.1:51234/mcp', undefined, 'https://relay.example/mcp']);
    expect(onlookMcpAddresses()).toEqual(['https://mcp.onlook.com/mcp', 'http://127.0.0.1:47820/mcp', 'http://127.0.0.1:51234/mcp', 'https://relay.example/mcp']);
  });

  it('denies any path on a hosted origin and only the MCP path on a local port, by either loopback name', () => {
    expect(onlookMcpDenials(['https://mcp.onlook.com/mcp', 'http://127.0.0.1:47820/mcp'])).toEqual([
      { serverUrl: 'https://mcp.onlook.com/*' },
      { serverUrl: 'http://127.0.0.1:47820/mcp' },
      { serverUrl: 'http://127.0.0.1:47820/mcp/*' },
      { serverUrl: 'http://localhost:47820/mcp' },
      { serverUrl: 'http://localhost:47820/mcp/*' },
    ]);
  });

  it("recognises an account connector proxying Onlook's hosted server, and leaves other local servers alone", () => {
    const own = ['https://mcp.onlook.com/mcp', 'http://127.0.0.1:47820/mcp'];
    expect(isOnlookMcpAddress('https://mcp.onlook.com/mcp', own)).toBe(true);
    expect(isOnlookMcpAddress('http://localhost:47820/mcp/abc', own)).toBe(true);
    expect(isOnlookMcpAddress('http://127.0.0.1:3845/mcp', own)).toBe(false);
    expect(isOnlookMcpAddress('http://127.0.0.1:47820/other', own)).toBe(false);
    expect(isOnlookMcpAddress('https://mcp.figma.com/mcp', own)).toBe(false);
    expect(isOnlookMcpAddress(undefined, own)).toBe(false);
  });

  it("denies the exact command of Onlook's old stdio bridge, and no one else's server named onlook", () => {
    const bridge: [string, ...string[]] = ['/usr/local/bin/node', '/any/install/state/mcp-bridge.mjs'];
    const commands = onlookBridgeCommands({ CLAUDE_CONFIG_DIR: claudeConfigWith({ type: 'stdio', command: bridge[0], args: bridge.slice(1) }) });
    expect(commands).toEqual([bridge]);
    expect(onlookMcpDenials([], commands)).toEqual([{ serverCommand: bridge }]);
    expect(onlookBridgeCommands({ CLAUDE_CONFIG_DIR: claudeConfigWith({ type: 'stdio', command: '/usr/local/bin/node', args: ['/their/onlook-server.mjs'] }) })).toEqual([]);
    expect(onlookBridgeCommands({ CLAUDE_CONFIG_DIR: claudeConfigWith({ type: 'http', url: 'http://127.0.0.1:47820/mcp' }) })).toEqual([]);
  });
});
