import { log } from '../log/index.js';
import { starterHost } from '../starter/index.js';
import { workspaceTelemetryProperties } from '../telemetry/index.js';
import { rememberReportedApp } from '../workspace/detect.js';
import { serverHost } from './index.js';
import { resolveReportedFolder } from './owner.js';

const logger = log('server');

export interface RunningReport {
  folder: string;
  /** Settles once the book has seated the server; never rejects. */
  seated: Promise<void>;
  /** Read before the report, which is what retires it. */
  starterPortAtReport: number | undefined;
}

export function reportRunningServer(cwd: string, repoIdentity: string, port: number | undefined, reportedCwd: string | undefined): RunningReport {
  const folder = resolveReportedFolder(cwd, reportedCwd);
  const starterPortAtReport = starterHost()?.portFor(cwd);
  const reported = serverHost()?.report(cwd, folder, port, workspaceTelemetryProperties(repoIdentity));
  void rememberReportedApp({ worktree: cwd, repoIdentity, folder, port }).catch((err: unknown) => {
    logger.warn('app choice not remembered', { error: err });
  });
  const seated = (reported ?? Promise.resolve()).catch((err: unknown) => {
    logger.error('server_running report failed', { error: err });
  });
  return { seated, starterPortAtReport, folder };
}
