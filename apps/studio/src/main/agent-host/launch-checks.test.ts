import { describe, expect, it } from 'bun:test';
import type { LaunchCheckQueue } from '@studio/events';
import { agentLaunchChecks } from './launch-checks.js';

function rig(reached: () => boolean = () => true) {
  const probe = Promise.withResolvers<void>();
  const claude = Promise.withResolvers<void>();
  const codex = Promise.withResolvers<void>();
  const heard: LaunchCheckQueue[] = [];
  const checks = agentLaunchChecks(
    { probe: () => probe.promise, checkClaude: () => claude.promise, checkCodex: () => codex.promise },
    { reached, onQueued: (queue) => heard.push(queue) },
  );
  return { checks, probe, claude, codex, heard };
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('the launch check queue', () => {
  it('names nothing queued before the launch has reached the product, so no row waits on a check that will not run', async () => {
    const { checks, heard } = rig(() => false);
    expect(checks.queued()).toEqual({ claude: false, codex: false });
    await checks.note();
    expect(checks.queued()).toEqual({ claude: false, codex: false });
    expect(heard).toEqual([]);
  });

  it('queues both agents as the check starts and releases each once its own step has answered', async () => {
    const { checks, probe, claude, codex, heard } = rig();
    const done = checks.note();
    expect(checks.queued()).toEqual({ claude: true, codex: true });
    probe.resolve();
    await flush();
    expect(checks.queued()).toEqual({ claude: true, codex: true });
    claude.resolve();
    await flush();
    expect(checks.queued()).toEqual({ claude: false, codex: true });
    codex.resolve();
    await done;
    expect(checks.queued()).toEqual({ claude: false, codex: false });
    expect(heard).toEqual([
      { claude: true, codex: true },
      { claude: false, codex: true },
      { claude: false, codex: false },
    ]);
  });

  it('releases an agent whose step failed', async () => {
    const { checks, probe, claude, codex } = rig();
    const done = checks.note();
    probe.resolve();
    claude.reject(new Error('no claude'));
    codex.resolve();
    await done;
    expect(checks.queued()).toEqual({ claude: false, codex: false });
  });

  it('releases every agent still queued when the launch leaves the product part-way through', async () => {
    let reached = true;
    const { checks, probe } = rig(() => reached);
    const done = checks.note();
    reached = false;
    probe.resolve();
    await done;
    expect(checks.queued()).toEqual({ claude: false, codex: false });
  });

  it('releases every agent at once when the launch is stopped', () => {
    const { checks, heard } = rig();
    void checks.note();
    checks.stop();
    expect(checks.queued()).toEqual({ claude: false, codex: false });
    expect(heard.at(-1)).toEqual({ claude: false, codex: false });
  });
});
