import { describe, expect, it } from 'bun:test';
import { invocations, invocationsOf, isEnvAssignment, tokenize } from './shell-command.js';

describe('Shell command inspection', () => {
  it('preserves quoted empty arguments and joins quoted fragments', () => {
    expect(tokenize('portless run --prefix "" --name \'web\' vite')).toEqual(['portless', 'run', '--prefix', '', '--name', 'web', 'vite']);
    expect(tokenize('git "pu"sh\t\'-f\'')).toEqual(['git', 'push', '-f']);
    expect(tokenize('echo "a;b"')).toEqual(['echo', 'a;b']);
  });

  it('recognizes only shell environment assignment names', () => {
    for (const token of ['PORTLESS=0', 'PATH=', '_VALUE=a=b', 'A1=value']) expect(isEnvAssignment(token)).toBe(true);
    for (const token of ['--name=web', '=value', '1A=value', 'A-B=value', 'portless']) expect(isEnvAssignment(token)).toBe(false);
  });

  it('shares invocation unwrapping without changing the in-place boundary', () => {
    expect([...invocationsOf(tokenize('VALUE=1 timeout 30s git push -f'), 0, false)]).toEqual([{ program: 'git', args: ['push', '-f'] }]);
    expect([...invocations('sudo -u account git reset --hard', 0, false)]).toEqual([{ program: 'sudo', args: ['-u', 'account', 'git', 'reset', '--hard'] }]);
    expect([...invocations('sudo -u account git reset --hard', 0, true)]).toEqual([{ program: 'git', args: ['reset', '--hard'] }]);
  });

  it('respects quoted separators, continuations and shell substitutions', () => {
    expect([...invocations('echo "a;b" && git \\\npush -f', 0, false)]).toEqual([{ program: 'echo', args: ['a;b'] }, { program: 'git', args: ['push', '-f'] }]);
    expect([...invocations('echo "$(git reset --hard)"', 0, true)].some((invocation) => invocation.program === 'git' && invocation.args.includes('--hard'))).toBe(true);
    expect([...invocations('echo \'$(git reset --hard)\'', 0, true)].some((invocation) => invocation.program === 'git')).toBe(false);
  });
});
