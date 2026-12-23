import { describe, expect, it } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

/** The pin's own contents, so a bump that silently loses a model fails here rather than in a chat. */
const OFFERED_MODEL = 'claude-opus-5-6';
const SDK = '@anthropic-ai/claude-agent-sdk';

/** Resolved through a parameter, as `security-dependencies.test.ts` does: the app owns the dependency, not this script. */
function packageDirectory(name: string, parent: string): string {
  const require = createRequire(parent);
  let entry: string;
  try {
    entry = require.resolve(`${name}/package.json`);
  } catch {
    entry = require.resolve(name);
  }
  let directory = dirname(entry);
  while (dirname(directory) !== directory) {
    try {
      const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as { name?: string };
      if (manifest.name === name) return directory;
    } catch {}
    directory = dirname(directory);
  }
  throw new Error(`Cannot locate the installed ${name}`);
}

function sdkDirectory(): string {
  return packageDirectory(SDK, join(import.meta.dirname, '../apps/studio/package.json'));
}

describe('pinned Claude Agent SDK', () => {
  it('bundles a Claude Code that knows the Opus the app offers', () => {
    const directory = sdkDirectory();
    const bundles = readdirSync(directory).filter((name) => name.endsWith('.mjs') || name.endsWith('.js'));
    expect(bundles.length).toBeGreaterThan(0);
    const carries = bundles.some((name) => readFileSync(join(directory, name), 'utf8').includes(OFFERED_MODEL));
    expect(carries, `${OFFERED_MODEL} is missing from the installed SDK bundle`).toBe(true);
  });

  it('declares the exact pin the app asks for, with no range', () => {
    const app = JSON.parse(readFileSync(join(import.meta.dirname, '../apps/studio/package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    const pinned = app.dependencies[SDK];
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    const installed = JSON.parse(readFileSync(join(sdkDirectory(), 'package.json'), 'utf8')) as { version: string };
    expect(installed.version).toBe(pinned);
  });
});
