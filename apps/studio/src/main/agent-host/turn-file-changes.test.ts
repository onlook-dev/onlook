import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'bun:test';
import { cleanupTempFixtures, gitOutput, makeGitRepo } from '@studio/fixtures';
import { foldSessionState, type ToolFileChange, type TurnFileObservation } from '@studio/events';
import { EventLog } from './event-log.js';
import { TurnFileChanges } from './turn-file-changes.js';

afterAll(() => cleanupTempFixtures());

it('enriches the completed turn card with a shell file without changing the tool-derived tally', async () => {
  const repo = makeGitRepo({ name: 'turn-shell-files', seedFile: 'page.html', seedContent: '<main>Before</main>\n' });
  const log = new EventLog({ sessionId: 'shell', cwd: repo.path, emit: () => {} });
  const turnId = log.beginTurn();
  log.push({ type: 'turn.started', turnId });
  await log.prepareFileChanges();
  log.ensureToolStart('command', 'Bash', { command: 'printf content > theme.css' }, 'in_progress', { source: 'assistant' });
  writeFileSync(join(repo.path, 'theme.css'), 'main { color: blue; }\n');
  log.endTool('command', 'completed');
  await log.finishFileChanges();
  expect(log.turnTally()?.filesChanged).toBe(0);
  log.push({ type: 'turn.ended', turnId, filesChanged: log.turnFilesChanged });
  expect(log.events.filter((event) => event.type === 'turn.ended')).toEqual([expect.objectContaining({ filesChanged: 0 })]);
  expect(foldSessionState(log.events).touchedFiles).toEqual([{ path: 'theme.css', status: 'created', hasSuccessfulChange: true, additions: 1, deletions: 0 }]);
});

it('keeps Finder metadata out of disk-observed turn files without hiding other dotfiles', async () => {
  const repo = makeGitRepo({ name: 'turn-finder-metadata' });
  gitOutput(repo.path, ['config', 'core.excludesFile', join(repo.path, '.git', 'info', 'exclude')]);
  mkdirSync(join(repo.path, 'screenshots'));
  writeFileSync(join(repo.path, 'screenshots', '.DS_Store'), 'old metadata');
  gitOutput(repo.path, ['add', 'screenshots/.DS_Store']);
  const changes = new TurnFileChanges(repo.path);
  try {
    changes.begin('first');
    await changes.prepare('first');
    writeFileSync(join(repo.path, '.DS_Store'), 'new metadata');
    unlinkSync(join(repo.path, 'screenshots', '.DS_Store'));
    writeFileSync(join(repo.path, 'screenshots', 'overview.png'), Buffer.from([0, 1, 2]));
    writeFileSync(join(repo.path, '.editorconfig'), 'root = true\n');
    expect(await changes.finish('first')).toEqual([
      { path: '.editorconfig', operation: 'create', additions: 1, deletions: 0 },
      { path: 'screenshots/overview.png', operation: 'create' },
    ]);
  } finally {
    changes.cancel();
  }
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
  expect(log.turnTally()?.filesChanged).toBe(1);
  log.push({ type: 'turn.ended', turnId, stopReason: 'failed', isError: true });
  expect(foldSessionState(log.events).touchedFiles).toEqual([
    { path: 'page.html', status: 'edited', hasSuccessfulChange: true, additions: 1, deletions: 1 },
    { path: 'draft.txt', status: 'deleted', hasSuccessfulChange: true, additions: 0, deletions: 1 },
    { path: 'empty.txt', status: 'created', hasSuccessfulChange: true, additions: 0, deletions: 0 },
    { path: 'image.bin', status: 'created', hasSuccessfulChange: true },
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
  expect(log.turnTally()?.filesChanged).toBe(0);
  log.push({ type: 'turn.ended', turnId: next, stopReason: 'interrupted' });
  expect(foldSessionState(log.events).touchedFiles).toEqual([
    { path: 'empty.txt', status: 'deleted', hasSuccessfulChange: true, additions: 0, deletions: 0 },
    { path: 'tab\tand\nline.txt', status: 'created', hasSuccessfulChange: true, additions: 1, deletions: 0 },
  ]);
});

describe('turn snapshot ownership', () => {
  it('does nothing before begin creates an owner', async () => {
    let snapshots = 0;
    const changes = new TurnFileChanges('/project', async () => { snapshots += 1; return 'tree'; });
    await changes.prepare('missing');
    expect(await changes.finish('missing')).toEqual([]);
    changes.cancel();
    expect(snapshots).toBe(0);
  });

  it('publishes ready additions only after preparation and completion settle', async () => {
    const baseline = Promise.withResolvers<string>();
    const comparison = Promise.withResolvers<ToolFileChange[]>();
    const published: { turnId: string; observation: TurnFileObservation }[] = [];
    let snapshots = 0;
    const changes = new TurnFileChanges('/project', async () => ++snapshots === 1 ? baseline.promise : 'after', () => comparison.promise);
    changes.onChange((turnId, observation) => published.push({ turnId, observation }));
    changes.begin('first');
    const preparing = changes.prepare('first');
    expect(published).toEqual([]);
    baseline.resolve('before');
    await preparing;
    expect(published).toEqual([]);
    const finishing = changes.finish('first');
    expect(published).toEqual([]);
    const files: ToolFileChange[] = [{ path: 'theme.css', operation: 'create', additions: 1, deletions: 0 }];
    comparison.resolve(files);
    expect(await finishing).toEqual(files);
    expect(await changes.finish('first')).toEqual(files);
    expect(published).toEqual([
      { turnId: 'first', observation: { phase: 'ready', files } },
    ]);
  });

  it('cancels preparation without publishing lifecycle data or adding late files', async () => {
    const baseline = Promise.withResolvers<string>();
    const changes = new TurnFileChanges('/project', () => baseline.promise);
    const published: TurnFileObservation[] = [];
    changes.onChange((_turnId, observation) => published.push(observation));
    changes.begin('continuation');
    const preparing = changes.prepare('continuation');
    changes.cancel();
    expect(published).toEqual([]);
    baseline.resolve('stale');
    await preparing;
    expect(await changes.finish('continuation')).toEqual([]);
    expect(published).toEqual([]);
  });

  it('discards an interrupted preparation and recovers on the next turn', async () => {
    const baseline = Promise.withResolvers<string>();
    const published: { turnId: string; observation: TurnFileObservation }[] = [];
    let snapshots = 0;
    const changes = new TurnFileChanges('/project', async () => ++snapshots === 1 ? baseline.promise : `tree-${snapshots}`, async () => [{ path: 'recovered.txt', operation: 'create' }]);
    changes.onChange((turnId, observation) => published.push({ turnId, observation }));
    changes.begin('first');
    const preparing = changes.prepare('first');
    changes.interrupt();
    await changes.prepare('first');
    expect(await changes.finish('first')).toEqual([]);
    expect(snapshots).toBe(1);
    baseline.resolve('stale');
    await preparing;
    expect(published).toEqual([]);
    changes.begin('second');
    await changes.prepare('second');
    expect(await changes.finish('second')).toEqual([{ path: 'recovered.txt', operation: 'create' }]);
    expect(snapshots).toBe(3);
    expect(published).toEqual([{ turnId: 'second', observation: { phase: 'ready', files: [{ path: 'recovered.txt', operation: 'create' }] } }]);
  });

  it('shares preparation and finishing, and ignores a baseline superseded by another turn', async () => {
    const baseline = Promise.withResolvers<string>();
    const published: string[] = [];
    let snapshots = 0;
    const observation = new TurnFileChanges('/project', () => {
      snapshots += 1;
      return snapshots === 1 ? baseline.promise : Promise.resolve('tree');
    });
    observation.onChange((turnId) => published.push(turnId));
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
    expect(published).toEqual(['second']);
  });

  it('discards a finishing result when canceled by a replacement owner', async () => {
    const comparison = Promise.withResolvers<ToolFileChange[]>();
    const comparing = Promise.withResolvers<void>();
    const published: { turnId: string; observation: TurnFileObservation }[] = [];
    let comparisons = 0;
    const observation = new TurnFileChanges('/project', async () => 'tree', async () => {
      if (++comparisons === 1) {
        comparing.resolve();
        return comparison.promise;
      }
      return [{ path: 'current.txt', operation: 'create' }];
    });
    observation.onChange((turnId, state) => published.push({ turnId, observation: state }));
    observation.begin('first');
    await observation.prepare('first');
    const finishing = observation.finish('first');
    await comparing.promise;
    observation.begin('replacement');
    await observation.prepare('replacement');
    expect(await observation.finish('replacement')).toEqual([{ path: 'current.txt', operation: 'create' }]);
    const publishedBeforeCompletion = [...published];
    comparison.resolve([{ path: 'obsolete.txt', operation: 'create' }]);
    expect(await finishing).toEqual([]);
    expect(published).toEqual(publishedBeforeCompletion);
    expect(published).toEqual([{ turnId: 'replacement', observation: { phase: 'ready', files: [{ path: 'current.txt', operation: 'create' }] } }]);
  });

  it('ignores a stale baseline rejection after the replacement owner is ready', async () => {
    const baseline = Promise.withResolvers<string>();
    let snapshots = 0;
    const published: { turnId: string; observation: TurnFileObservation }[] = [];
    const observation = new TurnFileChanges('/project', async () => ++snapshots === 1 ? baseline.promise : 'tree', async () => [{ path: 'current.txt', operation: 'create' }]);
    observation.onChange((turnId, state) => published.push({ turnId, observation: state }));
    observation.begin('first');
    const preparing = observation.prepare('first');
    observation.begin('replacement');
    await observation.prepare('replacement');
    const publishedBeforeRejection = [...published];
    baseline.reject(new Error('stale baseline failed'));
    await preparing;
    expect(published).toEqual(publishedBeforeRejection);
    expect(await observation.finish('first')).toEqual([]);
    expect(await observation.finish('replacement')).toEqual([{ path: 'current.txt', operation: 'create' }]);
    expect(published).toEqual([{ turnId: 'replacement', observation: { phase: 'ready', files: [{ path: 'current.txt', operation: 'create' }] } }]);
  });

  it('does not retry a failed baseline in its turn and recovers on the next turn', async () => {
    let snapshots = 0;
    const published: TurnFileObservation[] = [];
    const observation = new TurnFileChanges('/project', async () => {
      snapshots += 1;
      if (snapshots === 1) throw new Error('unavailable');
      return `tree-${snapshots}`;
    }, async () => [{ path: 'recovered.txt', operation: 'create' }]);
    observation.onChange((_turnId, state) => published.push(state));
    observation.begin('first');
    await observation.prepare('first');
    expect(await observation.finish('first')).toEqual([]);
    await observation.prepare('first');
    expect(snapshots).toBe(1);
    expect(published).toEqual([]);
    observation.begin('second');
    await observation.prepare('second');
    expect(await observation.finish('second')).toEqual([{ path: 'recovered.txt', operation: 'create' }]);
    expect(snapshots).toBe(3);
    expect(published).toEqual([
      { phase: 'ready', files: [{ path: 'recovered.txt', operation: 'create' }] },
    ]);
  });

  for (const failure of ['capture', 'comparison'] as const) it(`recovers on the next turn after a final ${failure} failure`, async () => {
    let snapshots = 0;
    let comparisons = 0;
    const published: TurnFileObservation[] = [];
    const observation = new TurnFileChanges('/project', async () => {
      snapshots += 1;
      if (failure === 'capture' && snapshots === 2) throw new Error('capture failed');
      return `tree-${snapshots}`;
    }, async () => {
      comparisons += 1;
      if (failure === 'comparison' && comparisons === 1) throw new Error('comparison failed');
      return [{ path: 'recovered.txt', operation: 'create' }];
    });
    observation.onChange((_turnId, state) => published.push(state));
    observation.begin('first');
    await observation.prepare('first');
    expect(await observation.finish('first')).toEqual([]);
    expect(await observation.finish('first')).toEqual([]);
    expect(published).toEqual([]);
    expect(snapshots).toBe(2);
    observation.begin('second');
    await observation.prepare('second');
    expect(await observation.finish('second')).toEqual([{ path: 'recovered.txt', operation: 'create' }]);
    expect(snapshots).toBe(4);
    expect(published).toEqual([
      { phase: 'ready', files: [{ path: 'recovered.txt', operation: 'create' }] },
    ]);
  });

  it('cancels preparation and completion without applying their late results', async () => {
    const baseline = Promise.withResolvers<string>();
    const preparing = new TurnFileChanges('/project', () => baseline.promise);
    const published: TurnFileObservation[] = [];
    preparing.onChange((_turnId, state) => published.push(state));
    preparing.begin('turn');
    const preparation = preparing.prepare('turn');
    preparing.cancel();
    baseline.resolve('late');
    await preparation;
    expect(await preparing.finish('turn')).toEqual([]);
    const comparison = Promise.withResolvers<ToolFileChange[]>();
    const completing = new TurnFileChanges('/project', async () => 'tree', () => comparison.promise);
    completing.onChange((_turnId, state) => published.push(state));
    completing.begin('turn');
    await completing.prepare('turn');
    const completion = completing.finish('turn');
    completing.cancel();
    comparison.resolve([{ path: 'late.txt', operation: 'edit' }]);
    expect(await completion).toEqual([]);
    expect(await completing.finish('turn')).toEqual([]);
    expect(published).toEqual([]);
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
