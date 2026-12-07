import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'bun:test';
import { cleanupTempFixtures, gitOutput, makeGitRepo } from '@studio/fixtures';
import { foldSessionState } from '@studio/events';
import { EventLog } from './event-log.js';
import { TurnFileChanges } from './turn-file-changes.js';

afterAll(() => cleanupTempFixtures());

it('includes a file written by a shell command in the completed turn', async () => {
  const repo = makeGitRepo({ name: 'turn-shell-files', seedFile: 'page.html', seedContent: '<main>Before</main>\n' });
  const log = new EventLog({ sessionId: 'shell', cwd: repo.path, emit: () => {} });
  const turnId = log.beginTurn();
  log.push({ type: 'turn.started', turnId });
  await log.prepareFileChanges();
  log.ensureToolStart('command', 'Bash', { command: 'printf content > theme.css' }, 'in_progress', { source: 'assistant' });
  writeFileSync(join(repo.path, 'theme.css'), 'main { color: blue; }\n');
  log.endTool('command', 'completed');
  await log.finishFileChanges();
  expect(log.turnTally()?.filesChanged).toBe(1);
  log.push({ type: 'turn.ended', turnId, filesChanged: log.turnFilesChanged });
  expect(foldSessionState(log.events).touchedFiles).toEqual([{ path: 'theme.css', status: 'created', hasSuccessfulChange: true, additions: 1, deletions: 0 }]);
});

it('merges mixed writes, deletions and failed commands without counting pre-existing dirt or changing the index', async () => {
  const repo = makeGitRepo({ name: 'mixed-turn-files', seedFile: 'page.html', seedContent: 'original\n' });
  writeFileSync(join(repo.path, 'page.html'), 'already dirty\n');
  writeFileSync(join(repo.path, 'draft.txt'), 'existing untracked\n');
  gitOutput(repo.path, ['add', 'page.html']);
  const indexPath = gitOutput(repo.path, ['rev-parse', '--git-path', 'index']);
  const originalIndex = readFileSync(join(repo.path, indexPath));
  const log = new EventLog({ sessionId: 'mixed', cwd: repo.path, emit: () => {} });
  const turnId = log.beginTurn();
  log.push({ type: 'turn.started', turnId });
  await log.prepareFileChanges();
  log.ensureToolStart('edit', 'Edit', { file_path: join(repo.path, 'page.html'), old_string: 'already dirty', new_string: 'edited' }, 'in_progress', { source: 'assistant' });
  writeFileSync(join(repo.path, 'page.html'), 'edited\n');
  log.endTool('edit', 'completed');
  log.ensureToolStart('shell', 'Bash', { command: 'update project files' }, 'in_progress', { source: 'assistant' });
  writeFileSync(join(repo.path, 'page.html'), 'final shell edit\nsecond line\n');
  renameSync(join(repo.path, 'draft.txt'), join(repo.path, 'renamed draft.txt'));
  writeFileSync(join(repo.path, 'empty.txt'), '');
  writeFileSync(join(repo.path, 'image.bin'), Buffer.from([0, 1, 2]));
  mkdirSync(join(repo.path, 'node_modules'));
  writeFileSync(join(repo.path, 'node_modules', 'dependency.js'), 'not project work');
  log.endTool('shell', 'failed');
  await log.finishFileChanges();
  expect(log.turnTally()?.filesChanged).toBe(5);
  log.push({ type: 'turn.ended', turnId, stopReason: 'failed', isError: true });
  expect(foldSessionState(log.events).touchedFiles).toEqual([
    { path: 'draft.txt', status: 'deleted', hasSuccessfulChange: true, additions: 0, deletions: 1 },
    { path: 'empty.txt', status: 'created', hasSuccessfulChange: true, additions: 0, deletions: 0 },
    { path: 'image.bin', status: 'created', hasSuccessfulChange: true },
    { path: 'page.html', status: 'edited', hasSuccessfulChange: true, additions: 2, deletions: 1 },
    { path: 'renamed draft.txt', status: 'created', hasSuccessfulChange: true, additions: 1, deletions: 0 },
  ]);
  expect(readFileSync(join(repo.path, indexPath))).toEqual(originalIndex);
  const next = log.beginTurn();
  log.push({ type: 'turn.started', turnId: next });
  await log.prepareFileChanges();
  unlinkSync(join(repo.path, 'empty.txt'));
  writeFileSync(join(repo.path, 'tab\tand\nline.txt'), 'new\n');
  gitOutput(repo.path, ['add', '-A']);
  gitOutput(repo.path, ['commit', '--quiet', '-m', 'Save project changes']);
  await log.finishFileChanges();
  expect(log.turnTally()?.filesChanged).toBe(2);
  log.push({ type: 'turn.ended', turnId: next, stopReason: 'interrupted' });
  expect(foldSessionState(log.events).touchedFiles).toEqual([
    { path: 'empty.txt', status: 'deleted', hasSuccessfulChange: true, additions: 0, deletions: 0 },
    { path: 'tab\tand\nline.txt', status: 'created', hasSuccessfulChange: true, additions: 1, deletions: 0 },
  ]);
});

describe('turn snapshot ownership', () => {
  it('releases a canceled write gate before a stale baseline resolves', async () => {
    const baseline = Promise.withResolvers<string>();
    const changes = new TurnFileChanges('/project', () => baseline.promise);
    changes.begin('first');
    const preparing = changes.prepare('first');
    const gate = changes.gate();
    changes.cancel();
    expect(await gate).toBe(false);
    baseline.resolve('stale');
    await preparing;
    expect(await changes.finish('first')).toEqual([]);
  });

  it('releases a canceled continuation gate that started its own baseline', async () => {
    const baseline = Promise.withResolvers<string>();
    const changes = new TurnFileChanges('/project', () => baseline.promise);
    changes.begin('continuation');
    const gate = changes.gate();
    changes.cancel();
    expect(await gate).toBe(false);
    baseline.resolve('stale');
    expect(await changes.finish('continuation')).toEqual([]);
  });

  it('shares preparation and finishing, and ignores a baseline superseded by another turn', async () => {
    const baseline = Promise.withResolvers<string>();
    let snapshots = 0;
    const observation = new TurnFileChanges('/project', () => {
      snapshots += 1;
      return snapshots === 1 ? baseline.promise : Promise.resolve('tree');
    });
    observation.begin('first');
    const preparing = observation.prepare('first');
    const duplicate = observation.prepare('first');
    observation.begin('second');
    baseline.resolve('obsolete');
    await Promise.all([preparing, duplicate]);
    expect(await observation.finish('first')).toEqual([]);
    await observation.prepare('second');
    await Promise.all([observation.finish('second'), observation.finish('second')]);
    expect(snapshots).toBe(3);
  });

  it('discards a finishing result when canceled by a replacement owner', async () => {
    const comparison = Promise.withResolvers<import('@studio/events').ToolFileChange[]>();
    const observation = new TurnFileChanges('/project', async () => 'tree', () => comparison.promise);
    observation.begin('first');
    await observation.prepare('first');
    const finishing = observation.finish('first');
    observation.begin('replacement');
    comparison.resolve([{ path: 'obsolete.txt', operation: 'create' }]);
    expect(await finishing).toEqual([]);
    expect(await observation.finish('replacement')).toEqual([]);
  });

  it('falls back after snapshot failures without retrying or throwing', async () => {
    let snapshots = 0;
    const observation = new TurnFileChanges('/project', async () => {
      snapshots += 1;
      throw new Error('unavailable');
    });
    observation.begin('first');
    await observation.prepare('first');
    expect(await observation.finish('first')).toEqual([]);
    await observation.prepare('first');
    expect(snapshots).toBe(1);
  });

  it('cancels preparation and completion without applying their late results', async () => {
    const baseline = Promise.withResolvers<string>();
    const preparing = new TurnFileChanges('/project', () => baseline.promise);
    preparing.begin('turn');
    const preparation = preparing.prepare('turn');
    preparing.cancel();
    baseline.resolve('late');
    await preparation;
    expect(await preparing.finish('turn')).toEqual([]);
    const comparison = Promise.withResolvers<import('@studio/events').ToolFileChange[]>();
    const completing = new TurnFileChanges('/project', async () => 'tree', () => comparison.promise);
    completing.begin('turn');
    await completing.prepare('turn');
    const completion = completing.finish('turn');
    completing.cancel();
    comparison.resolve([{ path: 'late.txt', operation: 'edit' }]);
    expect(await completion).toEqual([]);
    expect(await completing.finish('turn')).toEqual([]);
  });

  it('refreshes every baseline so changes between turns are excluded', async () => {
    const compared: string[][] = [];
    let snapshot = 0;
    const observation = new TurnFileChanges('/project', async () => `tree-${++snapshot}`, async (_cwd, before, after) => {
      compared.push([before, after]);
      return [];
    });
    observation.begin('first');
    await observation.prepare('first');
    await observation.finish('first');
    observation.begin('continuation');
    await observation.prepare('continuation');
    await observation.finish('continuation');
    observation.begin('new-prompt');
    await observation.prepare('new-prompt');
    await observation.finish('new-prompt');
    expect(compared).toEqual([['tree-1', 'tree-2'], ['tree-3', 'tree-4'], ['tree-5', 'tree-6']]);
  });
});
