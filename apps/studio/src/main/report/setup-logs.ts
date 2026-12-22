import { REPORT_LOG_LINE_MAX, REPORT_LOG_LINES_MAX } from '@studio/events';
import { recentLines, type LogLine } from '../log/index.js';

const SETUP_SUBSYSTEMS = new Set(['claude', 'codex', 'agent-host', 'mcp', 'connect', 'install', 'env']);
const STAMPED = new Set(['ts', 'level', 'subsystem', 'msg', 'process', 'install_id', 'launch_id', 'session_id', 'app_version', 'release_channel']);

function readable(line: LogLine): string {
  const fields = Object.entries(line)
    .filter(([key]) => !STAMPED.has(key))
    .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`);
  const text = [line.ts.slice(11, 23), line.level, `[${line.subsystem}]`, line.msg, ...fields].join(' ');
  return text.length <= REPORT_LOG_LINE_MAX ? text : `${text.slice(0, REPORT_LOG_LINE_MAX - 1)}…`;
}

export function setupLogs(lines: readonly LogLine[] = recentLines()): string[] {
  return lines
    .filter((line) => SETUP_SUBSYSTEMS.has(line.subsystem) || line.level === 'warn' || line.level === 'error')
    .slice(-REPORT_LOG_LINES_MAX)
    .map(readable);
}
