import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { describe, expect, it } from 'bun:test';
import { isolateProjectStdio } from '../project-connector-process.js';
import { codexProjectConfig } from './project-connectors.js';

describe('Codex project connector configuration', () => {
  it('maps literal HTTP headers without adding stdio or inherited environment configuration', () => {
    expect(codexProjectConfig({ palette: { type: 'http', url: 'https://tools.example.test/mcp', headers: { Authorization: 'Bearer approved-literal' } } })).toEqual({
      'mcp_servers.palette': { url: 'https://tools.example.test/mcp', http_headers: { Authorization: 'Bearer approved-literal' } },
    });
    expect(codexProjectConfig({ palette: { type: 'http', url: 'https://tools.example.test/mcp' } })).toEqual({
      'mcp_servers.palette': { url: 'https://tools.example.test/mcp' },
    });
  });

  it('runs approved stdio through the trusted launcher with no extra Codex environment forwarding', () => {
    const server = { type: 'stdio' as const, command: process.execPath, args: ['-p', 'JSON.stringify(process.env)'], env: { APPROVED_TOKEN: 'literal-value', PATH: '/approved/bin' } };
    const isolated = isolateProjectStdio(server);
    expect('command' in isolated).toBe(true);
    if (!('command' in isolated)) throw new Error('Expected an isolated stdio connector');
    const config = codexProjectConfig({ palette: server })['mcp_servers.palette'] as { command: string; args?: string[]; env?: Record<string, string>; env_vars: string[] };
    expect(config.command).toBe(isolated.command);
    expect(config.args).toEqual(isolated.args);
    expect(config.env).toEqual(isolated.env);
    expect(config.env_vars).toEqual([]);
    const result = spawnSync(config.command, config.args ?? [], {
      encoding: 'utf8',
      env: { ...process.env, ...config.env, HOME: '/inherited-home-must-not-leak', ONLOOK_APP_TOKEN: 'app-secret', OPENAI_API_KEY: 'provider-secret', SSL_CERT_FILE: '/inherited-cert-must-not-leak', NODE_OPTIONS: '--no-warnings' },
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const childEnv = JSON.parse(result.stdout) as Record<string, string>;
    expect(childEnv['APPROVED_TOKEN']).toBe('literal-value');
    expect(childEnv['PATH']).toBe('/approved/bin');
    expect(childEnv['HOME']).toBe(homedir());
    for (const name of ['ONLOOK_APP_TOKEN', 'OPENAI_API_KEY', 'SSL_CERT_FILE', 'NODE_OPTIONS']) expect(childEnv).not.toHaveProperty(name);
    expect(server).toEqual({ type: 'stdio', command: process.execPath, args: ['-p', 'JSON.stringify(process.env)'], env: { APPROVED_TOKEN: 'literal-value', PATH: '/approved/bin' } });
  });

  it('omits unsupported transports and creates no configuration for an empty approval set', () => {
    expect(codexProjectConfig({ palette: { type: 'sse', url: 'https://tools.example.test/events' } })).toEqual({});
    expect(codexProjectConfig({})).toEqual({});
  });

  it('passes the project location to the shared WSL-aware isolation helper', () => {
    const flags = process.env['STUDIO_FLAGS'];
    process.env['STUDIO_FLAGS'] = 'wsl-projects';
    try {
      const cwd = '\\\\wsl.localhost\\Ubuntu\\home\\designer\\project';
      const server = { command: 'node', args: ['palette.js'], env: { PALETTE: 'violet' } };
      const isolated = isolateProjectStdio(server, cwd);
      if (!('command' in isolated)) throw new Error('Expected an isolated stdio connector');
      expect(codexProjectConfig({ palette: server }, cwd)).toEqual({
        'mcp_servers.palette': { command: isolated.command, ...(isolated.args === undefined ? {} : { args: isolated.args }), ...(isolated.env === undefined ? {} : { env: isolated.env }), env_vars: [] },
      });
    } finally {
      if (flags === undefined) delete process.env['STUDIO_FLAGS'];
      else process.env['STUDIO_FLAGS'] = flags;
    }
  });
});
