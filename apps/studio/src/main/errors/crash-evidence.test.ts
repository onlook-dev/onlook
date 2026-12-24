import { describe, expect, it } from 'bun:test';
import { PREVIOUS_LAUNCH_EVIDENCE } from '@studio/events';
import { reportPreviousLaunch, type LaunchFacts } from './crash-evidence.js';
import type { MarkerEvidence, RunningMarker } from './crash-marker.js';

const LAUNCH = '0199e1e0-0000-7000-8000-000000000001';
const NOW = 1_700_000_000_000;
const FACTS: LaunchFacts = { now: NOW, osUptimeSeconds: 7_200, appVersion: '2.0.0', ramBucket: 'lte_16' };

const running = (marker: Partial<RunningMarker>): MarkerEvidence => ({
  kind: 'running',
  marker: { launchId: LAUNCH, appVersion: '2.0.0', startedAt: NOW - 3_600_000, seenAt: NOW - 600_000, packaged: true, ...marker },
});

describe('what the previous launch left behind', () => {
  const table: [string, MarkerEvidence, string][] = [
    ['nothing at all', { kind: 'absent' }, 'none'],
    ['a marker it could not read', { kind: 'unreadable' }, 'marker_unreadable'],
    ['a marker from a newer build', { kind: 'future' }, 'marker_future_version'],
    ['a bare launch id', { kind: 'legacy', marker: { launchId: LAUNCH, appVersion: null } }, 'marker_legacy'],
    ['a marker from another app version', running({ appVersion: '1.9.0' }), 'app_updated'],
    ['a marker last seen before this boot', running({ seenAt: NOW - 10_800_000 }), 'restarted_since'],
    ['a marker with no reading', running({}), 'running_no_reading'],
    ['a marker with a reading', running({ reading: { at: NOW - 900_000, uptimeSeconds: 2_700, appMb: 1_200, peakMb: 1_500 } }), 'running_with_reading'],
  ];

  for (const [description, evidence, expected] of table) {
    it(`reports ${expected} for ${description}`, () => {
      expect(reportPreviousLaunch(evidence, FACTS)?.previous_launch_evidence ?? 'none').toBe(expected as never);
    });
  }

  it('covers every value in the shared vocabulary', () => {
    expect([...PREVIOUS_LAUNCH_EVIDENCE].sort()).toEqual(table.map(([, , expected]) => expected).filter((value) => value !== 'none').sort() as never);
  });

  it('reads a marker left by a build from before these facts existed', () => {
    expect(reportPreviousLaunch({ kind: 'running', marker: { launchId: LAUNCH, appVersion: '2.0.0' } }, FACTS)).toEqual({
      previous_launch_evidence: 'running_no_reading',
      previous_launch_id: LAUNCH,
      app_version: '2.0.0',
      reporter_app_version: '2.0.0',
      ram_gb_bucket: 'lte_16',
    });
  });

  it('reads an update across a reboot as an update, not a reboot', () => {
    expect(reportPreviousLaunch(running({ appVersion: '1.9.0', seenAt: NOW - 10_800_000 }), FACTS)?.previous_launch_evidence).toBe('app_updated');
  });

  it('sends no launch id at all where there is none to send', () => {
    for (const evidence of [{ kind: 'unreadable' } as const, { kind: 'future' } as const]) {
      expect(reportPreviousLaunch(evidence, FACTS)).not.toHaveProperty('previous_launch_id');
    }
  });

  it('reports the reading beside the uptime it was taken at and the last uptime seen alive', () => {
    expect(reportPreviousLaunch(running({ reading: { at: NOW - 900_000, uptimeSeconds: 2_700, appMb: 1_200, peakMb: 1_500 } }), FACTS)).toEqual({
      previous_launch_evidence: 'running_with_reading',
      previous_launch_id: LAUNCH,
      app_version: '2.0.0',
      reporter_app_version: '2.0.0',
      packaged: true,
      ram_gb_bucket: 'lte_16',
      last_seen_uptime_seconds: 3_000,
      app_mb: 1_200,
      peak_mb: 1_500,
      reading_uptime_seconds: 2_700,
    });
  });

  it('omits the memory figures rather than sending zero when the reading carried none', () => {
    const report = reportPreviousLaunch(running({ reading: { at: NOW - 600_000, uptimeSeconds: 3_000 } }), FACTS);
    expect(report).not.toHaveProperty('app_mb');
    expect(report).not.toHaveProperty('peak_mb');
    expect(report?.reading_uptime_seconds).toBe(3_000);
  });

  it('keeps the recorded figures on a restart and on an update, which do not unmake them', () => {
    const reading = { at: NOW - 900_000, uptimeSeconds: 2_700, appMb: 1_200, peakMb: 1_500 };
    expect(reportPreviousLaunch(running({ reading, seenAt: NOW - 10_800_000 }), FACTS)).toMatchObject({
      previous_launch_evidence: 'restarted_since', app_mb: 1_200, peak_mb: 1_500, reading_uptime_seconds: 2_700,
    });
    expect(reportPreviousLaunch(running({ reading, appVersion: '1.9.0' }), FACTS)).toMatchObject({
      previous_launch_evidence: 'app_updated', app_mb: 1_200, peak_mb: 1_500, reading_uptime_seconds: 2_700,
    });
  });

  it('carries the packaged bit the previous launch recorded, not the reporting build’s', () => {
    expect(reportPreviousLaunch(running({ packaged: false }), FACTS)?.packaged).toBe(false);
  });
});
