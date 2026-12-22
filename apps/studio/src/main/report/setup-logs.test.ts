import { describe, expect, it } from 'bun:test';
import { REPORT_LOG_LINE_MAX, REPORT_LOG_LINES_MAX, isReportLogs } from '@studio/events';
import type { LogLine } from '../log/index.js';
import { setupLogs } from './setup-logs.js';

function line(over: Partial<LogLine>): LogLine {
  return { ts: '2026-12-22T09:12:01.004Z', level: 'info', subsystem: 'claude', msg: 'probe answered', process: 'main', launch_id: 'launch', ...over };
}

describe('the setup logs a report from onboarding carries', () => {
  it('keeps the agent setup lines and any warning, and leaves the rest of the app out', () => {
    const logs = setupLogs([
      line({ subsystem: 'claude', msg: 'sign-in started', provider: 'claude' }),
      line({ subsystem: 'canvas', msg: 'camera moved' }),
      line({ subsystem: 'updater', level: 'error', msg: 'feed unreachable' }),
      line({ subsystem: 'mcp', level: 'debug', msg: 'client connected' }),
    ]);

    expect(logs).toEqual([
      '09:12:01.004 info [claude] sign-in started provider=claude',
      '09:12:01.004 error [updater] feed unreachable',
      '09:12:01.004 debug [mcp] client connected',
    ]);
  });

  it('stays inside the bounds main accepts on the way back', () => {
    const logs = setupLogs(Array.from({ length: REPORT_LOG_LINES_MAX + 20 }, () => line({ msg: 'x'.repeat(REPORT_LOG_LINE_MAX) })));

    expect(logs).toHaveLength(REPORT_LOG_LINES_MAX);
    expect(isReportLogs(logs)).toBe(true);
  });
});
