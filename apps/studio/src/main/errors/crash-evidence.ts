import type { PreviousLaunchEvidence, RamBucket } from '@studio/events';
import type { MarkerEvidence } from './crash-marker.js';

export interface LaunchFacts {
  now: number;
  osUptimeSeconds: number;
  appVersion: string;
  ramBucket: RamBucket;
}

export interface PreviousLaunchReport {
  previous_launch_evidence: PreviousLaunchEvidence;
  previous_launch_id?: string;
  app_version: string | null;
  reporter_app_version: string;
  packaged?: boolean;
  ram_gb_bucket: RamBucket;
  app_mb?: number;
  peak_mb?: number;
  reading_uptime_seconds?: number;
  last_seen_uptime_seconds?: number;
}

/** The update check runs before the restart check, so an update across a reboot reads as an update rather than a reboot (ONL-3795). */
export function reportPreviousLaunch(evidence: MarkerEvidence, facts: LaunchFacts): PreviousLaunchReport | undefined {
  const shared = { reporter_app_version: facts.appVersion, ram_gb_bucket: facts.ramBucket };
  if (evidence.kind === 'absent') return;
  if (evidence.kind === 'unreadable') return { previous_launch_evidence: 'marker_unreadable', app_version: null, ...shared };
  if (evidence.kind === 'future') return { previous_launch_evidence: 'marker_future_version', app_version: null, ...shared };
  const { marker, kind } = evidence;
  const lastSeen = marker.startedAt === undefined || marker.seenAt === undefined ? undefined : Math.max(0, Math.round((marker.seenAt - marker.startedAt) / 1000));
  const identity = {
    previous_launch_id: marker.launchId,
    app_version: marker.appVersion,
    ...(marker.packaged === undefined ? {} : { packaged: marker.packaged }),
    ...(lastSeen === undefined ? {} : { last_seen_uptime_seconds: lastSeen }),
    ...shared,
  };
  // The figures are facts about the launch that died, whatever makes this one later, so they ride every classification that has them.
  const { reading } = marker;
  const recorded = reading === undefined ? {} : {
    ...(reading.appMb === undefined ? {} : { app_mb: reading.appMb }),
    ...(reading.peakMb === undefined ? {} : { peak_mb: reading.peakMb }),
    reading_uptime_seconds: reading.uptimeSeconds,
  };
  if (kind === 'legacy') return { previous_launch_evidence: 'marker_legacy', ...identity };
  if (marker.appVersion !== facts.appVersion) return { previous_launch_evidence: 'app_updated', ...identity, ...recorded };
  const bootedAt = facts.now - facts.osUptimeSeconds * 1000;
  if (marker.seenAt !== undefined && bootedAt > marker.seenAt) return { previous_launch_evidence: 'restarted_since', ...identity, ...recorded };
  if (reading === undefined) return { previous_launch_evidence: 'running_no_reading', ...identity };
  return { previous_launch_evidence: 'running_with_reading', ...identity, ...recorded };
}
