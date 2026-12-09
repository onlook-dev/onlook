import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import type { ProjectConnectorDefinition } from '@studio/events';
import { projectDefinition, projectDetailsTransition, quoteCommandPart } from './projectDefinition.js';

const commandDefinition = (parts: [string, ...string[]], environment: [string, string][] = []): ProjectConnectorDefinition => ({
  kind: 'command', command: parts[0], args: parts.slice(1), environment: environment.map(([name, value]) => ({ name, value })),
});

const shellArguments = [
  '', 'plain', ' ', 'two words', 'two  words', '\t', '\n',
  "'", '"', '\\', "a'b", 'ab', 'a"b', 'a\\b', "ends'", 'ends\\',
  '$HOME', '$(printf expanded)', '`printf expanded`', '!', '#', '&', ';',
  '<', '>', '(', ')', '[', ']', '{', '}', '*', '?', '~', '|', '%',
  'one; :', 'one && :', 'one | :', 'two\nlines',
];

describe('project connector definition presentation', () => {
  it('leaves ordinary command arguments readable without JSON quotes', () => {
    const parts: [string, ...string[]] = ['npx', '--yes', '@example/connector', './server.js', '--port=4312', 'localhost:4312', 'a_b-c+d,e'];
    for (const part of parts) expect(quoteCommandPart(part)).toBe(part);
    expect(projectDefinition(commandDefinition(parts))).toEqual({
      kind: 'command',
      command: 'npx --yes @example/connector ./server.js --port=4312 localhost:4312 a_b-c+d,e',
      environment: [],
    });
  });

  it('keeps distinct empty, whitespace, quote, backslash and metacharacter arguments distinct', () => {
    const quoted = shellArguments.map(quoteCommandPart);
    expect(new Set(quoted).size).toBe(shellArguments.length);
    expect(quoteCommandPart('')).toBe("''");
    expect(quoteCommandPart('two words')).toBe("'two words'");
    expect(quoteCommandPart("a'b")).toBe("'a'\\''b'");
    expect(quoteCommandPart('a\\b')).toBe("'a\\b'");
    expect(projectDefinition(commandDefinition(['tool', 'a b']))).not.toEqual(projectDefinition(commandDefinition(['tool', 'a', 'b'])));
  });

  it.skipIf(process.platform === 'win32')('round-trips a synthetic formatted argument vector through /bin/sh', () => {
    const formatted = projectDefinition(commandDefinition(['printf', '%s\\0', ...shellArguments]));
    expect(formatted.kind).toBe('command');
    if (formatted.kind !== 'command') throw new Error('Expected a synthetic command definition');
    const result = spawnSync('/bin/sh', ['-c', formatted.command]);
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status).toBe(0);
    expect(result.stderr.toString()).toBe('');
    expect(result.stdout).toEqual(Buffer.from(`${shellArguments.join('\0')}\0`));
  });

  it('preserves environment values and distinguishes escaped names without treating them as a shell command', () => {
    expect(projectDefinition(commandDefinition(['tool'], [
      ['MODE', 'development'],
      ['EMPTY', ''],
      ['WITH_SPACES', 'two words'],
      ['WITH_QUOTES', "it's quoted"],
      ['WITH_BACKSLASH', 'one\\two'],
      ['WITH_METACHARS', '$HOME; $(printf expanded)'],
      ['NAME=PART', 'equals'],
      ['NAME\\PART', 'backslash'],
      ['NAME\\=PART', 'both'],
      ['name with spaces', 'preserved'],
    ]))).toEqual({
      kind: 'command',
      command: 'tool',
      environment: [
        'MODE=development',
        "EMPTY=''",
        "WITH_SPACES='two words'",
        "WITH_QUOTES='it'\\''s quoted'",
        "WITH_BACKSLASH='one\\two'",
        "WITH_METACHARS='$HOME; $(printf expanded)'",
        'NAME\\=PART=equals',
        'NAME\\\\PART=backslash',
        'NAME\\\\\\=PART=both',
        'name with spaces=preserved',
      ],
    });
  });

  it('preserves the URL and header names without inventing header values', () => {
    const url = 'https://connector.example.test/mcp?mode=one&other=two';
    expect(projectDefinition({ kind: 'url', url, headers: ['Authorization', 'X-Example-Name', 'X-Punctuation: …'] })).toEqual({
      kind: 'url',
      url,
      headers: ['Authorization', 'X-Example-Name', 'X-Punctuation: …'],
    });
    expect(projectDefinition({ kind: 'url', url, headers: [] })).toEqual({ kind: 'url', url, headers: [] });
  });
});

describe('project details transitions', () => {
  it.each([
    ['unreviewed-collapsed', 'toggle', 'reviewing'],
    ['unreviewed-collapsed', 'approved', 'collapsed'],
    ['reviewing', 'toggle', 'unreviewed-collapsed'],
    ['reviewing', 'approved', 'collapsed'],
    ['collapsed', 'toggle', 'expanded'],
    ['collapsed', 'approved', 'collapsed'],
    ['expanded', 'toggle', 'collapsed'],
    ['expanded', 'approved', 'collapsed'],
  ] as const)('moves %s on %s to %s', (phase, event, next) => {
    expect(projectDetailsTransition(phase, event)).toBe(next);
  });
});
