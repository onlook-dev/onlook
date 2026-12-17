import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ONLOOK_ENTRY_OFF, onlookEntryOverride, readCodexConfig } from './onlook-entry.js';

const REPLACED = { 'mcp_servers.onlook': ONLOOK_ENTRY_OFF };
const TURNED_OFF = { 'mcp_servers.onlook.enabled': 'false' };
const CONNECTED = '[mcp_servers.onlook]\nurl = "http://127.0.0.1:52000/mcp"\ndefault_tools_approval_mode = "approve"\n';
const STDIO = '[mcp_servers.onlook]\ncommand = "node"\nargs = ["/opt/onlook/mcp-bridge.mjs"]\n';

describe('Onlook’s own entry in the in-app Codex', () => {
  it('turns the entry off when Connect wrote it, or before Connect can write it', () => {
    expect(onlookEntryOverride(undefined)).toEqual(REPLACED);
    expect(onlookEntryOverride('model = "gpt-5"\n[projects."/srv/work/onlook"]\ntrust_level = "trusted"\n')).toEqual(REPLACED);
    expect(onlookEntryOverride(`model = "gpt-5"\n${CONNECTED}[mcp_servers.onlook.http_headers]\nX = "1"\n[mcp_servers.notion]\nurl = "https://mcp.notion.com/mcp"\n`)).toEqual(REPLACED);
    expect(onlookEntryOverride(CONNECTED.replaceAll('\n', '\r\n'))).toEqual(REPLACED);
  });

  it('reads past onlook in a value or a comment', () => {
    expect(onlookEntryOverride('# see onlook.dev for setup\nmodel = "gpt-5"\n')).toEqual(REPLACED);
    expect(onlookEntryOverride('developer_instructions = "Open the app in onlook. Then stop."\n')).toEqual(REPLACED);
    expect(onlookEntryOverride('[mcp_servers.onlook] # onlook.dev\nurl = "https://mcp.onlook.com/mcp"\n')).toEqual(REPLACED);
    expect(onlookEntryOverride(`# onlook = was here\n${CONNECTED}[mcp_servers.docs]\nurl = "https://docs.onlook.com/mcp"\n`)).toEqual(REPLACED);
    expect(onlookEntryOverride(`${CONNECTED}[mcp_servers.onlook.oauth]\nclient_id = "x"\n`)).toEqual(REPLACED);
    expect(onlookEntryOverride(`${CONNECTED}[projects."/srv/work/my onlook.app"]\ntrust_level = "trusted"\n`)).toEqual(REPLACED);
  });

  it('turns a stdio entry off without giving it a url, which codex would refuse to start with', () => {
    expect(onlookEntryOverride(STDIO)).toEqual(TURNED_OFF);
    expect(onlookEntryOverride('[mcp_servers.onlook]\n"command" = "node"\n')).toEqual(TURNED_OFF);
    expect(onlookEntryOverride("[mcp_servers.onlook]\ncommand='node'\n")).toEqual(TURNED_OFF);
    expect(onlookEntryOverride('[mcp_servers.onlook.env]\nA = "1"\n[mcp_servers.onlook]\ncommand = "node"\n')).toEqual(TURNED_OFF);
    expect(onlookEntryOverride(`\uFEFF${STDIO}`)).toEqual(TURNED_OFF);
    expect(onlookEntryOverride(STDIO.replaceAll('\n', '\r\n'))).toEqual(TURNED_OFF);
  });

  it('leaves alone an entry written in any form it cannot be sure of', () => {
    for (const text of [
      '[mcp_servers]\nonlook = { command = "node", args = ["bridge.mjs"] }\n',
      'mcp_servers = { onlook = { command = "node" } }\n',
      'mcp_servers = { "onlook" = { command = "node" } }\n',
      "[mcp_servers]\n'onlook'.command = 'node'\n",
      'mcp_servers.onlook.command = "node"\n',
      "[mcp_servers.'onlook']\ncommand = \"node\"\n",
      '["mcp_servers".onlook]\ncommand = "node"\n',
      '[mcp_servers.onlook.env]\nA = "1"\n',
      '[mcp_servers.onlook]\nenabled = true\n',
      `${CONNECTED}[tools]\nonlook = true\n`,
      `${CONNECTED}[profiles.work.mcp_servers.onlook]\ncommand = "node"\n`,
    ]) expect(onlookEntryOverride(text)).toEqual({});
  });

  it('adds nothing inside WSL, where codex reads a config this side cannot see', () => {
    expect(onlookEntryOverride(undefined, true)).toEqual({});
    expect(onlookEntryOverride(CONNECTED, true)).toEqual({});
  });
});

describe('reading Codex’s config', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('reads the config under CODEX_HOME, and nothing when there is none', () => {
    const home = mkdtempSync(join(tmpdir(), 'codex-home-'));
    roots.push(home);
    expect(readCodexConfig({ CODEX_HOME: home })).toBeUndefined();
    writeFileSync(join(home, 'config.toml'), CONNECTED);
    expect(readCodexConfig({ CODEX_HOME: home })).toBe(CONNECTED);
  });
});
