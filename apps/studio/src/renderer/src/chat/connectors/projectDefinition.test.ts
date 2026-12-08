import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { projectDefinition, projectDetailsTransition, quoteCommandPart } from './projectDefinition.js';

const commandDefinition = (parts: string[], environment: [string, string][] = []): string => [
  'STDIO',
  parts.map((part) => JSON.stringify(part)).join(' '),
  ...environment.map(([name, value]) => `${JSON.stringify(name)}=${JSON.stringify(value)}`),
].join('\n');

const shellArguments = [
  '', 'plain', ' ', 'two words', 'two  words', '\t', '\n',
  "'", '"', '\\', "a'b", 'ab', 'a"b', 'a\\b', "ends'", 'ends\\',
  '$HOME', '$(printf expanded)', '`printf expanded`', '!', '#', '&', ';',
  '<', '>', '(', ')', '[', ']', '{', '}', '*', '?', '~', '|', '%',
  'one; :', 'one && :', 'one | :', 'two\nlines',
];

describe('project connector definition presentation', () => {
  it('leaves ordinary command arguments readable without JSON quotes', () => {
    const parts = ['npx', '--yes', '@example/connector', './server.js', '--port=4312', 'localhost:4312', 'a_b-c+d,e'];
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

  it.each(['HTTP', 'SSE'])('preserves the %s URL and header names without inventing header values', (transport) => {
    const url = 'https://connector.example.test/mcp?mode=one&other=two';
    expect(projectDefinition(`${transport}\n${url}\nAuthorization: …\nX-Example-Name: …\nX-Punctuation: …: …`)).toEqual({
      kind: 'url',
      url,
      headers: ['Authorization', 'X-Example-Name', 'X-Punctuation: …'],
    });
    expect(projectDefinition(`${transport}\n${url}`)).toEqual({ kind: 'url', url, headers: [] });
  });

  it.each([
    '',
    'UNKNOWN\noriginal definition',
    'STDIO',
    'STDIO\n',
    'STDIO\ntool --flag',
    'STDIO\n"tool" trailing',
    'STDIO\n "tool"',
    'STDIO\n"tool"  "arg"',
    'STDIO\n"\\u0074ool"',
    'STDIO\n"\\q"',
    'STDIO\n"tool"\nMODE="development"',
    'STDIO\n"tool"\n"MODE"=unquoted',
    'STDIO\n"tool"\n"MODE"="\\q"',
    'STDIO\n"tool"\n"MODE"="development" trailing',
  ])('returns an unknown definition unchanged: %j', (definition) => {
    expect(projectDefinition(definition)).toEqual({ kind: 'unknown', text: definition });
  });
});

describe('project details transitions', () => {
  it.each([
    ['review', 'toggle', 'collapsed'],
    ['review', 'approved', 'collapsed'],
    ['collapsed', 'toggle', 'expanded'],
    ['collapsed', 'approved', 'collapsed'],
    ['expanded', 'toggle', 'collapsed'],
    ['expanded', 'approved', 'collapsed'],
  ] as const)('moves %s on %s to %s', (phase, event, next) => {
    expect(projectDetailsTransition(phase, event)).toBe(next);
  });
});
