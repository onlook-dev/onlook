import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { claimRunningMarker, clearRunningMarker, ownsRunningMarker, readMarkerEvidence, readRunningContext, recordRunningReading, resetCrashMarkerForTesting, runningMarkerPath, trackRunningLaunch, updateRunningContext } from './crash-marker.js';

const made: string[] = [];
const saved = process.env['STUDIO_STATE_ROOT'];
const FIRST_LAUNCH = '0199e1e0-0000-7000-8000-000000000001';
const SECOND_LAUNCH = '0199e1e0-0000-7000-8000-000000000002';

const body = (): Record<string, unknown> => JSON.parse(readFileSync(runningMarkerPath(), 'utf8')).data;

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'studio-marker-'));
  made.push(root);
  process.env['STUDIO_STATE_ROOT'] = root;
  resetCrashMarkerForTesting();
});

afterEach(() => {
  if (saved === undefined) delete process.env['STUDIO_STATE_ROOT'];
  else process.env['STUDIO_STATE_ROOT'] = saved;
});

afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

describe('the marker', () => {
  it('keeps the launch facts across a context update', () => {
    claimRunningMarker(FIRST_LAUNCH, { appVersion: '2.0.0', packaged: true });
    const claimed = body();
    expect(typeof claimed['startedAt']).toBe('number');
    expect(claimed['packaged']).toBe(true);
    updateRunningContext('project_created', {});
    expect(body()['startedAt']).toBe(claimed['startedAt']);
    expect(body()['packaged']).toBe(true);
  });

  it('clears creation when registration finishes without starting a preview', () => {
    claimRunningMarker(FIRST_LAUNCH, { appVersion: '2.0.0', packaged: false });
    updateRunningContext('workspace_creation_flow', { step: 'started', outcome: 'started' });
    updateRunningContext('workspace_creation_flow', { step: 'created', outcome: 'success' });
    updateRunningContext('project_created', {});
    expect(readRunningContext()?.during_workspace_creation).toBe(false);
    resetCrashMarkerForTesting();
    expect(claimRunningMarker(SECOND_LAUNCH, { appVersion: '2.0.1', packaged: false })).toMatchObject({ kind: 'running', marker: { context: { during_workspace_creation: false } } });
  });

  it('clears creation when the user abandons setup', () => {
    claimRunningMarker(FIRST_LAUNCH, { appVersion: '2.0.0', packaged: false });
    updateRunningContext('workspace_creation_flow', { step: 'started', outcome: 'started' });
    updateRunningContext('onboarding_screen_shown', { screen: 'agent' });
    expect(readRunningContext()?.during_workspace_creation).toBe(false);
    updateRunningContext('workspace_creation_flow', { step: 'started', outcome: 'started' });
    updateRunningContext('project_creation_failed', { reason: 'canceled' });
    expect(readRunningContext()?.during_workspace_creation).toBe(false);
  });

  it('clears active creation when setup fails before a preview', () => {
    claimRunningMarker(FIRST_LAUNCH, { appVersion: '2.0.0', packaged: false });
    updateRunningContext('workspace_creation_flow', { step: 'started', outcome: 'started' });
    updateRunningContext('project_setup_failed', {});
    expect(readRunningContext()?.during_workspace_creation).toBe(false);
  });

  it('does not rewrite an unchanged crash checkpoint', () => {
    claimRunningMarker(FIRST_LAUNCH, { appVersion: '2.0.0', packaged: false });
    updateRunningContext('agent_setup_step', {});
    const earlier = new Date('2020-01-01T00:00:00Z');
    utimesSync(runningMarkerPath(), earlier, earlier);
    updateRunningContext('agent_setup_step', {});
    expect(statSync(runningMarkerPath()).mtimeMs).toBe(earlier.getTime());
    updateRunningContext('onboarding_screen_shown', { screen: 'import' });
    expect(statSync(runningMarkerPath()).mtimeMs).toBeGreaterThan(earlier.getTime());
  });

  it('keeps the last screen and project creation checkpoint across an unclean restart', () => {
    claimRunningMarker(FIRST_LAUNCH, { appVersion: '2.0.0', packaged: false });
    updateRunningContext('onboarding_screen_shown', { screen: 'import' });
    updateRunningContext('workspace_creation_flow', { step: 'started', outcome: 'started' });
    resetCrashMarkerForTesting();
    const previous = claimRunningMarker(SECOND_LAUNCH, { appVersion: '2.0.1', packaged: false });
    expect(previous).toMatchObject({ kind: 'running', marker: { context: { last_event: 'workspace_creation_flow', last_screen: 'import', during_workspace_creation: true } } });
  });

  it('does not retain payloads or another launch’s context', () => {
    claimRunningMarker(FIRST_LAUNCH, { appVersion: '2.0.0', packaged: false });
    updateRunningContext('onboarding_screen_shown', { screen: 'private text', path: 'C:\\private\\project' });
    expect(claimRunningMarker(SECOND_LAUNCH, { appVersion: '2.0.1', packaged: false })).toMatchObject({ kind: 'running', marker: { context: { last_event: 'onboarding_screen_shown' } } });
    updateRunningContext('workspace_creation_flow', { step: 'preview', outcome: 'success' });
    expect(claimRunningMarker(FIRST_LAUNCH, { appVersion: '2.0.1', packaged: false })).toMatchObject({ kind: 'running', marker: { context: { last_event: 'workspace_creation_flow', during_workspace_creation: false } } });
    expect(readFileSync(runningMarkerPath(), 'utf8')).not.toContain('private');
  });

  it('does not claim or erase a future marker, even without a preceding read', () => {
    const bytes = JSON.stringify({ version: 99, data: { launchId: FIRST_LAUNCH, appVersion: '0.5.0' } });
    writeFileSync(runningMarkerPath(), bytes);
    clearRunningMarker(FIRST_LAUNCH);
    expect(claimRunningMarker(SECOND_LAUNCH, { appVersion: '0.5.1', packaged: false })).toEqual({ kind: 'future' });
    clearRunningMarker(SECOND_LAUNCH);
    expect(readFileSync(runningMarkerPath(), 'utf8')).toBe(bytes);
  });

  it('a clean start claims nothing and leaves this launch id behind, mode 0600', () => {
    expect(claimRunningMarker(FIRST_LAUNCH, { appVersion: '0.5.0', packaged: false }, 1_700_000_000_000)).toEqual({ kind: 'absent' });
    expect(JSON.parse(readFileSync(runningMarkerPath(), 'utf8'))).toEqual({ version: 1, data: { launchId: FIRST_LAUNCH, appVersion: '0.5.0', startedAt: 1_700_000_000_000, seenAt: 1_700_000_000_000, packaged: false } });
    expect(statSync(runningMarkerPath()).mode & 0o777).toBe(0o600);
  });

  it('a marker left by an earlier launch is the crash to report, and is overwritten', () => {
    claimRunningMarker(FIRST_LAUNCH, { appVersion: '0.5.0', packaged: false });
    resetCrashMarkerForTesting();
    expect(claimRunningMarker(SECOND_LAUNCH, { appVersion: '0.5.1', packaged: false })).toMatchObject({ kind: 'running', marker: { launchId: FIRST_LAUNCH, appVersion: '0.5.0' } });
    expect(body()).toMatchObject({ launchId: SECOND_LAUNCH, appVersion: '0.5.1' });
  });

  it('a clean quit removes our marker; another launch id survives our shutdown', () => {
    claimRunningMarker(FIRST_LAUNCH, { appVersion: '0.5.0', packaged: false });
    clearRunningMarker(FIRST_LAUNCH);
    expect(existsSync(runningMarkerPath())).toBe(false);
    claimRunningMarker(SECOND_LAUNCH, { appVersion: '0.5.1', packaged: false });
    clearRunningMarker(FIRST_LAUNCH);
    expect(body()).toMatchObject({ launchId: SECOND_LAUNCH, appVersion: '0.5.1' });
  });

  it('after a clean quit the next boot claims nothing', () => {
    claimRunningMarker(FIRST_LAUNCH, { appVersion: '0.5.0', packaged: false });
    clearRunningMarker(FIRST_LAUNCH);
    expect(claimRunningMarker(SECOND_LAUNCH, { appVersion: '0.5.1', packaged: false })).toEqual({ kind: 'absent' });
  });

  it('a legacy marker has an unknown version rather than the reporter version', () => {
    writeFileSync(runningMarkerPath(), FIRST_LAUNCH);
    expect(claimRunningMarker(SECOND_LAUNCH, { appVersion: '0.5.1', packaged: false })).toEqual({ kind: 'legacy', marker: { launchId: FIRST_LAUNCH, appVersion: null } });
  });

  it('same-launch claims report nothing, and a marker that cannot be read is its own answer', () => {
    claimRunningMarker(FIRST_LAUNCH, { appVersion: '0.5.0', packaged: false });
    expect(claimRunningMarker(FIRST_LAUNCH, { appVersion: '0.5.0', packaged: false })).toEqual({ kind: 'absent' });
    for (const malformed of ['{bad json', '/Users/wren/repo', 'private-code-content', JSON.stringify({ version: 1, data: { launchId: FIRST_LAUNCH, appVersion: '/Users/wren/repo' } })]) {
      writeFileSync(runningMarkerPath(), malformed);
      expect(readMarkerEvidence()).toEqual({ kind: 'unreadable' });
      expect(claimRunningMarker(SECOND_LAUNCH, { appVersion: '0.5.1', packaged: false })).toEqual({ kind: 'unreadable' });
    }
  });

  it('reports the same previous-launch bit to onboarding recovery for every marker state', () => {
    const bitFor = (write: () => void): boolean | undefined => {
      write();
      resetCrashMarkerForTesting();
      const tracked = trackRunningLaunch({ appVersion: '0.5.1', packaged: false }, SECOND_LAUNCH);
      return tracked === undefined ? undefined : tracked.previous !== undefined;
    };
    expect(bitFor(() => rmSync(runningMarkerPath(), { force: true }))).toBe(false);
    expect(bitFor(() => writeFileSync(runningMarkerPath(), '{bad json'))).toBe(false);
    expect(bitFor(() => writeFileSync(runningMarkerPath(), JSON.stringify({ version: 99, data: {} })))).toBe(false);
    expect(bitFor(() => writeFileSync(runningMarkerPath(), FIRST_LAUNCH))).toBe(true);
    expect(bitFor(() => { resetCrashMarkerForTesting(); claimRunningMarker(FIRST_LAUNCH, { appVersion: '0.5.0', packaged: false }); })).toBe(true);
  });

  it('reads a version-1 body carrying a key it does not know', () => {
    writeFileSync(runningMarkerPath(), JSON.stringify({ version: 1, data: { launchId: FIRST_LAUNCH, appVersion: '0.5.0', somethingLater: 7 } }));
    expect(readMarkerEvidence()).toEqual({ kind: 'running', marker: { launchId: FIRST_LAUNCH, appVersion: '0.5.0' } });
  });

  it('drops a fact that fails its bound and keeps the marker readable', () => {
    writeFileSync(runningMarkerPath(), JSON.stringify({ version: 1, data: { launchId: FIRST_LAUNCH, appVersion: '0.5.0', startedAt: -1, reading: { at: 1_700_000_000_000, uptimeSeconds: 'soon' } } }));
    expect(readMarkerEvidence()).toEqual({ kind: 'running', marker: { launchId: FIRST_LAUNCH, appVersion: '0.5.0' } });
  });
});

describe('who writes to it', () => {
  it('refuses a writer naming another launch and one running after the clear', () => {
    claimRunningMarker(FIRST_LAUNCH, { appVersion: '0.5.0', packaged: false }, 1_700_000_000_000);
    recordRunningReading({ uptimeSeconds: 120, appMb: 900 }, 1_700_000_100_000);
    resetCrashMarkerForTesting();
    claimRunningMarker(SECOND_LAUNCH, { appVersion: '0.5.1', packaged: false }, 1_700_000_200_000);
    recordRunningReading({ uptimeSeconds: 60, appMb: 100 }, 1_700_000_300_000);
    clearRunningMarker(SECOND_LAUNCH);
    expect(existsSync(runningMarkerPath())).toBe(false);
    recordRunningReading({ uptimeSeconds: 90, appMb: 200 }, 1_700_000_400_000);
    updateRunningContext('project_created', {}, 1_700_000_400_000);
    expect(existsSync(runningMarkerPath())).toBe(false);
  });

  it('refuses a write once another instance has stamped the marker it claimed', () => {
    const second = { launchId: SECOND_LAUNCH, appVersion: '0.5.1', startedAt: 1_700_000_100_000, seenAt: 1_700_000_100_000, packaged: false };
    claimRunningMarker(FIRST_LAUNCH, { appVersion: '0.5.0', packaged: false }, 1_700_000_000_000);
    writeFileSync(runningMarkerPath(), JSON.stringify({ version: 1, data: second }));
    recordRunningReading({ uptimeSeconds: 60, appMb: 900 }, 1_700_000_200_000);
    updateRunningContext('project_created', {}, 1_700_000_200_000);
    expect(body()).toEqual(second);
  });

  it('writes a reading, keeps the launch peak, and moves only the seen-at stamp on a context update', () => {
    claimRunningMarker(FIRST_LAUNCH, { appVersion: '0.5.0', packaged: false }, 1_700_000_000_000);
    recordRunningReading({ uptimeSeconds: 60, appMb: 900 }, 1_700_000_060_000);
    recordRunningReading({ uptimeSeconds: 360, appMb: 400 }, 1_700_000_360_000);
    expect(body()['reading']).toEqual({ at: 1_700_000_360_000, uptimeSeconds: 360, appMb: 400, peakMb: 900 });
    updateRunningContext('project_created', {}, 1_700_000_400_000);
    expect(body()['reading']).toEqual({ at: 1_700_000_360_000, uptimeSeconds: 360, appMb: 400, peakMb: 900 });
    expect(body()['seenAt']).toBe(1_700_000_400_000);
  });

  it('records the seen-at stamp with no reading when no figure could be read', () => {
    claimRunningMarker(FIRST_LAUNCH, { appVersion: '0.5.0', packaged: false }, 1_700_000_000_000);
    recordRunningReading({ uptimeSeconds: 60 }, 1_700_000_060_000);
    expect(body()['reading']).toEqual({ at: 1_700_000_060_000, uptimeSeconds: 60 });
    expect(body()['seenAt']).toBe(1_700_000_060_000);
  });
});

describe('who may claim it (ONL-2343 review)', () => {
  it('refuses a headless drive pointed at the real user directory', () => {
    expect(ownsRunningMarker({ AGENT_HEADLESS: '1' })).toBe(false);
  });

  it('allows a drive that brought its own state root', () => {
    expect(ownsRunningMarker({ AGENT_HEADLESS: '1', STUDIO_STATE_ROOT: '/tmp/scratch' })).toBe(true);
    expect(ownsRunningMarker({ STUDIO_STATE_ROOT: '/tmp/scratch' })).toBe(true);
  });

  it('allows an ordinary launch', () => {
    expect(ownsRunningMarker({})).toBe(true);
  });
});
