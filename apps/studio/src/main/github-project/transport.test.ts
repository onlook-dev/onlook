import { afterAll, expect, test } from 'bun:test';
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempFixtures, gitOutput, makeGitRepo } from '@studio/fixtures';
import { withGitCredential } from '../github-import/git.js';
import { githubProjectFacts, githubRepositoryFromUrl, validGithubBranch } from './facts.js';
import { githubTransport } from './transport.js';

afterAll(cleanupTempFixtures);

const credential = { status: 'ready', remoteUrl: 'https://github.com/example/design.git', username: 'x-access-token', password: 'fixture-password', expiresAt: Date.now() + 300_000 } as const;

test('app-run push uses the existing credential helper and isolated Git configuration', async () => {
  const fixture = makeGitRepo();
  const marker = join(fixture.root, 'repository-program-ran');
  gitOutput(fixture.path, ['config', 'remote.origin.url', credential.remoteUrl]);
  gitOutput(fixture.path, ['checkout', '-b', 'design-update']);
  writeFileSync(join(fixture.path, 'design.txt'), 'A new design\n');
  gitOutput(fixture.path, ['add', 'design.txt']);
  gitOutput(fixture.path, ['commit', '-m', 'Update the design']);
  const facts = await githubProjectFacts(fixture.path, 'main');
  expect(facts).toBeDefined();
  gitOutput(fixture.path, ['config', 'remote.origin.pushurl', 'ext::false']);
  gitOutput(fixture.path, ['config', 'credential.helper', `!touch '${marker}'`]);
  gitOutput(fixture.path, ['config', `url.ext::false.insteadOf`, 'https://github.com/']);
  expect(await githubProjectFacts(fixture.path, 'main')).toBeUndefined();
  const before = readFileSync(join(fixture.path, '.git/config'), 'utf8');
  let authenticated = false;
  const localNetwork: typeof withGitCredential = (grant, work, options) => withGitCredential(grant, async (run) => {
    const auth = await run(['credential', 'fill'], { stdin: 'protocol=https\nhost=github.com\npath=example/design.git\n\n' });
    authenticated = auth.ok && auth.out.includes(`password=${credential.password}`);
    const wrongRepo = await run(['credential', 'fill'], { stdin: 'protocol=https\nhost=github.com\npath=example/other.git\n\n' });
    expect(wrongRepo.ok).toBe(false);
    expect(wrongRepo.out).not.toContain(credential.password);
    return work((args, settings) => run(['-c', 'protocol.file.allow=always', ...args.map((arg) => arg === credential.remoteUrl ? fixture.origin : arg)], settings));
  }, options);
  const result = await githubTransport(credential, { ...facts!, operation: 'push' }, new AbortController().signal, localNetwork);
  expect(result.ok).toBe(true);
  expect(authenticated).toBe(true);
  expect(gitOutput(fixture.origin, ['rev-parse', 'refs/heads/design-update'])).toBe(facts!.oid);
  expect(readFileSync(join(fixture.path, '.git/config'), 'utf8')).toBe(before);
  expect(existsSync(marker)).toBe(false);
  expect(Object.values(process.env).some((value) => value?.includes(credential.password))).toBe(false);
});

test('app-run fetch keeps fetched objects after isolated transport cleanup', async () => {
  const fixture = makeGitRepo();
  gitOutput(fixture.path, ['config', 'remote.origin.url', credential.remoteUrl]);
  const facts = await githubProjectFacts(fixture.path, 'main');
  const writer = join(fixture.root, 'writer');
  gitOutput(fixture.origin, ['symbolic-ref', 'HEAD', 'refs/heads/another-default']);
  gitOutput(fixture.root, ['clone', '--branch', 'main', fixture.origin, writer]);
  expect(gitOutput(writer, ['rev-parse', 'HEAD'])).toBe(facts!.oid);
  gitOutput(writer, ['config', 'user.name', 'Fixture']);
  gitOutput(writer, ['config', 'user.email', 'fixture@example.test']);
  writeFileSync(join(writer, 'remote.txt'), 'Remote update\n');
  gitOutput(writer, ['add', 'remote.txt']);
  gitOutput(writer, ['commit', '-m', 'Update from another checkout']);
  gitOutput(writer, ['push', 'origin', 'HEAD:main']);
  const expected = gitOutput(writer, ['rev-parse', 'HEAD']);
  expect(gitOutput(fixture.path, ['rev-parse', 'HEAD'])).not.toBe(expected);
  const localNetwork: typeof withGitCredential = (grant, work, options) => withGitCredential(grant, (run) => work((args, settings) => run([
    '-c', 'protocol.file.allow=always', ...args.map((arg) => arg === credential.remoteUrl ? fixture.origin : arg),
  ], settings)), options);
  const result = await githubTransport(credential, { ...facts!, branch: 'main', operation: 'fetch' }, new AbortController().signal, localNetwork);
  expect(result.ok).toBe(true);
  expect(result.out).toBe(expected);
  expect(gitOutput(fixture.path, ['cat-file', '-t', expected])).toBe('commit');
  gitOutput(fixture.path, ['merge', '--ff-only', expected]);
  expect(readFileSync(join(fixture.path, 'remote.txt'), 'utf8')).toBe('Remote update\n');
});

test('linked worktree pushes its current branch and retains fetched objects after credential helper cleanup over local bare transport', async () => {
  const fixture = makeGitRepo();
  const linked = join(fixture.root, 'linked');
  const branch = 'linked-design';
  const mainOid = gitOutput(fixture.path, ['rev-parse', 'HEAD']);
  gitOutput(fixture.path, ['config', 'remote.origin.url', credential.remoteUrl]);
  gitOutput(fixture.path, ['worktree', 'add', '-b', branch, linked]);
  expect(lstatSync(join(linked, '.git')).isFile()).toBe(true);
  expect(readFileSync(join(linked, '.git'), 'utf8')).toStartWith('gitdir: ');
  writeFileSync(join(linked, 'design.txt'), 'Linked worktree design\n');
  gitOutput(linked, ['add', 'design.txt']);
  gitOutput(linked, ['commit', '-m', 'Update linked design']);
  const facts = await githubProjectFacts(linked, 'main');
  expect(facts).toBeDefined();
  expect(facts!.branch).toBe(branch);
  expect(facts!.oid).toBe(gitOutput(linked, ['rev-parse', 'HEAD']));
  expect(facts!.oid).not.toBe(mainOid);
  expect(facts!.objectDirectory).toBe(join(fixture.path, '.git', 'objects'));
  expect(facts!.objectDirectory).toBe(gitOutput(fixture.path, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']));
  const temporaryGitDirectories: string[] = [];
  const localNetwork: typeof withGitCredential = (grant, work, options) => {
    expect(options?.objectDirectory).toBe(facts!.objectDirectory);
    return withGitCredential(grant, async (run) => {
      const auth = await run(['credential', 'fill'], { stdin: 'protocol=https\nhost=github.com\npath=example/design.git\n\n' });
      expect(auth.ok).toBe(true);
      expect(auth.out).toContain(`password=${credential.password}`);
      const result = await work((args, settings) => run([
        '-c', 'protocol.file.allow=always', ...args.map((arg) => arg === credential.remoteUrl ? fixture.origin : arg),
      ], settings));
      const directory = await run(['rev-parse', '--absolute-git-dir']);
      expect(directory.ok).toBe(true);
      expect(existsSync(directory.out)).toBe(true);
      temporaryGitDirectories.push(directory.out);
      return result;
    }, options);
  };
  const pushed = await githubTransport(credential, { ...facts!, operation: 'push' }, new AbortController().signal, localNetwork);
  expect(pushed.ok).toBe(true);
  expect(temporaryGitDirectories).toHaveLength(1);
  expect(existsSync(temporaryGitDirectories[0]!)).toBe(false);
  expect(gitOutput(fixture.origin, ['rev-parse', `refs/heads/${branch}`])).toBe(facts!.oid);
  expect(gitOutput(fixture.origin, ['rev-parse', 'refs/heads/main'])).toBe(mainOid);

  const writer = join(fixture.root, 'writer');
  gitOutput(fixture.root, ['clone', '--branch', branch, fixture.origin, writer]);
  gitOutput(writer, ['config', 'user.name', 'Fixture']);
  gitOutput(writer, ['config', 'user.email', 'fixture@example.test']);
  writeFileSync(join(writer, 'remote.txt'), 'Remote linked branch update\n');
  gitOutput(writer, ['add', 'remote.txt']);
  gitOutput(writer, ['commit', '-m', 'Update remote linked branch']);
  gitOutput(writer, ['push', 'origin', `HEAD:${branch}`]);
  const expected = gitOutput(writer, ['rev-parse', 'HEAD']);
  expect(() => gitOutput(linked, ['cat-file', '-e', expected])).toThrow();

  const fetched = await githubTransport(credential, { ...facts!, operation: 'fetch' }, new AbortController().signal, localNetwork);
  expect(fetched.ok).toBe(true);
  expect(fetched.out).toBe(expected);
  expect(temporaryGitDirectories).toHaveLength(2);
  for (const directory of temporaryGitDirectories) expect(existsSync(directory)).toBe(false);
  expect(gitOutput(linked, ['cat-file', '-t', expected])).toBe('commit');
  expect(gitOutput(fixture.path, ['cat-file', '-t', expected])).toBe('commit');
  expect(gitOutput(linked, ['rev-parse', 'HEAD'])).toBe(facts!.oid);
  gitOutput(linked, ['merge', '--ff-only', expected]);
  expect(gitOutput(linked, ['rev-parse', 'HEAD'])).toBe(expected);
  expect(gitOutput(linked, ['branch', '--show-current'])).toBe(branch);
  expect(readFileSync(join(linked, 'remote.txt'), 'utf8')).toBe('Remote linked branch update\n');
  expect(gitOutput(fixture.path, ['rev-parse', 'HEAD'])).toBe(mainOid);
  expect(existsSync(join(fixture.path, 'remote.txt'))).toBe(false);
}, 30_000);

test('successive base fetches seed both stationary divergent HEAD and the previous target tip', async () => {
  const fixture = makeGitRepo();
  gitOutput(fixture.path, ['config', 'remote.origin.url', credential.remoteUrl]);
  gitOutput(fixture.path, ['checkout', '-b', 'design-update']);
  writeFileSync(join(fixture.path, 'design.txt'), 'Local design\n');
  gitOutput(fixture.path, ['add', 'design.txt']);
  gitOutput(fixture.path, ['commit', '-m', 'Update local design']);
  const facts = await githubProjectFacts(fixture.path, 'main');
  expect(facts).toBeDefined();
  const before = readFileSync(join(fixture.path, '.git/config'), 'utf8');
  const writer = join(fixture.root, 'writer');
  gitOutput(fixture.root, ['clone', '--branch', 'main', fixture.origin, writer]);
  gitOutput(writer, ['config', 'user.name', 'Fixture']);
  gitOutput(writer, ['config', 'user.email', 'fixture@example.test']);
  let negotiationOid = gitOutput(fixture.path, ['rev-parse', 'refs/remotes/origin/main']);
  let fetches = 0;
  const localNetwork: typeof withGitCredential = (grant, work, options) => withGitCredential(grant, (run) => work(async (args, settings) => {
    if (args[0] === 'fetch') {
      const head = await run(['rev-parse', '--verify', 'refs/heads/known']);
      const target = await run(['rev-parse', '--verify', 'refs/heads/target']);
      expect(head.ok).toBe(true);
      expect(head.out).toBe(facts!.oid);
      expect(target.ok).toBe(true);
      expect(target.out).toBe(negotiationOid);
      expect(target.out).not.toBe(head.out);
      fetches += 1;
    }
    return run(['-c', 'protocol.file.allow=always', ...args.map((arg) => arg === credential.remoteUrl ? fixture.origin : arg)], settings);
  }), options);
  for (const revision of ['First base update', 'Second base update']) {
    writeFileSync(join(writer, 'remote.txt'), `${revision}\n`);
    gitOutput(writer, ['add', 'remote.txt']);
    gitOutput(writer, ['commit', '-m', revision]);
    gitOutput(writer, ['push', 'origin', 'HEAD:main']);
    const expected = gitOutput(writer, ['rev-parse', 'HEAD']);
    const fetched = await githubTransport(credential, { ...facts!, branch: 'main', operation: 'fetch', negotiationOid }, new AbortController().signal, localNetwork);
    expect(fetched.ok).toBe(true);
    expect(fetched.out).toBe(expected);
    expect(gitOutput(fixture.path, ['cat-file', '-t', expected])).toBe('commit');
    gitOutput(fixture.path, ['update-ref', 'refs/remotes/origin/main', expected]);
    negotiationOid = gitOutput(fixture.path, ['rev-parse', 'refs/remotes/origin/main']);
    expect(gitOutput(fixture.path, ['rev-parse', 'HEAD'])).toBe(facts!.oid);
    expect(gitOutput(fixture.path, ['branch', '--show-current'])).toBe('design-update');
    expect(existsSync(join(fixture.path, 'remote.txt'))).toBe(false);
    expect(readFileSync(join(fixture.path, '.git/config'), 'utf8')).toBe(before);
  }
  expect(fetches).toBe(2);
}, 30_000);

for (const failed of ['init', 'known', 'target', 'fetch'] as const) {
  test(`fetch transport stops at ${failed} failure before later commands`, async () => {
    const commands: string[][] = [];
    const success = { ok: true, out: '', err: '', timedOut: false, missing: false, exitCode: 0 } as const;
    const failure = { ...success, ok: false, err: 'Fixture failure' };
    const signal = new AbortController().signal;
    const withCredential: typeof withGitCredential = async (grant, work, options) => {
      expect(grant).toBe(credential);
      expect(options).toEqual({ objectDirectory: '/fixture/objects' });
      return work(async (args, settings) => {
        expect(settings).toEqual({ signal, timeoutMs: 60_000 });
        commands.push(args);
        const stage = args[0] === 'update-ref' ? args[1]!.split('/').at(-1) : args[0];
        return stage === failed ? failure : success;
      });
    };
    const result = await githubTransport(credential, { operation: 'fetch', branch: 'main', oid: 'a'.repeat(40), negotiationOid: 'b'.repeat(40), objectDirectory: '/fixture/objects' }, signal, withCredential);
    expect(result).toBe(failure);
    const expected = [
      ['init', '--bare', '--quiet', '.'],
      ['update-ref', 'refs/heads/known', 'a'.repeat(40)],
      ['update-ref', 'refs/heads/target', 'b'.repeat(40)],
      ['fetch', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance', '--', credential.remoteUrl, 'refs/heads/main:refs/heads/received'],
    ];
    expect(commands).toEqual(expected.slice(0, ['init', 'known', 'target', 'fetch'].indexOf(failed) + 1));
  });
}

test('transport validates repository identity and plain branch names without accepting options', () => {
  for (const remote of ['https://github.com/example/design.git', 'git@github.com:example/design.git', 'ssh://git@github.com/example/design', 'ssh://git@github.com:22/example/design.git', 'https://GITHUB.COM/example/design.git']) {
    expect(githubRepositoryFromUrl(remote)).toBe('example/design');
  }
  for (const remote of ['https://github.com.evil.test/example/design', 'https://secret@github.com/example/design', 'https://github.com/../design', 'https://github.com/example/..', 'https://github.com/example/design?token=secret', 'https://github.com/example/design#fragment', 'ext::git anything']) {
    expect(githubRepositoryFromUrl(remote)).toBeUndefined();
  }
  for (const branch of ['feature/design', 'main', 'design-update']) expect(validGithubBranch(branch)).toBe(true);
  for (const branch of ['--force', 'a..b', 'refs/heads/', 'a.lock', 'a b', '@', 'a@{b', '.a', 'a//b']) expect(validGithubBranch(branch)).toBe(false);
});
