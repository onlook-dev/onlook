import { afterEach, describe, expect, test } from 'bun:test';
import { homedir } from 'node:os';
import { appFolders, childEnv, liveConnection, placesFor } from './agent-app-host.js';
import type { McpConnectionFile } from './server.js';

const FILE: McpConnectionFile = { url: 'http://127.0.0.1:47820/mcp', tokenUrl: `http://127.0.0.1:47820/mcp/${'a'.repeat(32)}`, token: 'a'.repeat(32), port: 47820, pid: 4242 };

describe('the running server', () => {
  test('is the one this process wrote', () => {
    expect(liveConnection(FILE, 4242)).toEqual(FILE);
  });

  test('is none when the file was left by an earlier launch', () => {
    expect(liveConnection(FILE, 99)).toBeUndefined();
    expect(liveConnection(undefined, 4242)).toBeUndefined();
  });
});

describe('a scratch home for agent apps', () => {
  const before = process.env['STUDIO_AGENT_APPS_HOME'];
  afterEach(() => {
    if (before === undefined) delete process.env['STUDIO_AGENT_APPS_HOME'];
    else process.env['STUDIO_AGENT_APPS_HOME'] = before;
  });
  const shell = { HOME: homedir(), CLAUDE_CONFIG_DIR: '/person/claude', CODEX_HOME: '/person/codex', PATH: '/usr/bin' };

  test('is the only place Onlook reads and writes, whatever the shell names', () => {
    process.env['STUDIO_AGENT_APPS_HOME'] = '/scratch/apps-home';
    const places = placesFor(shell);
    expect(places).toEqual({ home: '/scratch/apps-home' });
    const env = childEnv(shell, places);
    expect(env['HOME']).toBe('/scratch/apps-home');
    expect(env['CLAUDE_CONFIG_DIR']).toBeUndefined();
    expect(env['CODEX_HOME']).toBeUndefined();
    expect(appFolders(places.home)).toEqual(['/scratch/apps-home/Applications']);
  });

  test('absent, the person’s own home, config folders and /Applications are used', () => {
    delete process.env['STUDIO_AGENT_APPS_HOME'];
    const places = placesFor(shell);
    expect(places.home).toBe(homedir());
    expect(places.codexHome).toBe('/person/codex');
    expect(childEnv(shell, places)['CODEX_HOME']).toBe('/person/codex');
    expect(appFolders(places.home)).toContain('/Applications');
  });
});
