import {
  isRecord,
  isReportLane,
  isReportLogs,
  REPORT_ENTRY_POINTS,
  REPORT_MESSAGE_MAX,
  verifiedSubject,
  type AgentReportFacts,
  type ReportEntryPoint,
  type ReportRefusalReason,
  type StudioIdentity,
} from '@studio/events';
import type { TelemetryProperties } from '../telemetry/events.js';

export type ReportProperties = TelemetryProperties<'report_submitted'>;

export type ReportComposition =
  | { ok: true; properties: ReportProperties; logs?: string[] }
  | { ok: false; reason: Extract<ReportRefusalReason, 'empty' | 'too-long' | 'malformed'> };

function isEntryPoint(value: unknown): value is ReportEntryPoint {
  return (REPORT_ENTRY_POINTS as readonly unknown[]).includes(value);
}

// Trimmed and bounded, never inspected: the body is the user's own words, sent because they asked (ONL-2350).
// Field by field, no spread: a spread lets a smuggled property cross the `telemetry/events.ts` guardrail.
// Only main passes a `from` other than `form`, for a report an agent sent; the form's channel can never claim one (ONL-3737).
export function composeReport(
  request: unknown,
  installId: string,
  identity: StudioIdentity | null = null,
  from: 'form' | AgentReportFacts['kind'] = 'form',
): ReportComposition {
  if (!isRecord(request)) return { ok: false, reason: 'malformed' };
  const { lane, entryPoint, message, logs } = request;
  const entryAllowed = from === 'form' ? isEntryPoint(entryPoint) : entryPoint === 'agent';
  const logsAllowed = logs === undefined || (from === 'form' && isReportLogs(logs));
  if (!isReportLane(lane) || !entryAllowed || typeof message !== 'string' || !logsAllowed) {
    return { ok: false, reason: 'malformed' };
  }
  const trimmed = message.trim();
  if (trimmed.length === 0 && logs === undefined) return { ok: false, reason: 'empty' };
  if (trimmed.length > REPORT_MESSAGE_MAX) return { ok: false, reason: 'too-long' };
  const accountId = verifiedSubject(identity);
  return {
    ok: true,
    properties: {
      lane,
      entry_point: entryPoint as ReportProperties['entry_point'],
      ...(from === 'form' ? {} : { author: from }),
      install_id: installId,
      message: trimmed,
      ...(identity === null ? {} : { email: identity.email }),
      ...(accountId === undefined ? {} : { account_id: accountId }),
      $geoip_disable: true,
      $ip: null,
    },
    ...(logs === undefined ? {} : { logs }),
  };
}
