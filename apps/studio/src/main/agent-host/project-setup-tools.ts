import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import type { ProjectSetupAction, ProjectSetupResult, ProjectSetupSnapshot } from '@studio/events';
import { normalizePreviewUrl } from '@studio/events';
import { z } from 'zod';
import { PROJECT_SETUP_TOOL_NAMES } from './tool-names.js';
import { serverWasStopped } from '../server/user-stop.js';

export interface ProjectSetupToolSinks {
  read(): ProjectSetupSnapshot;
  save(definition: unknown, expectedRevision: string | null): ProjectSetupResult;
  run(action: ProjectSetupAction): Promise<ProjectSetupResult>;
}

export const SERVER_STOPPED = 'The user stopped this server. Leave it stopped until they press Start.';

export function stopRefusal(cwd: string, action: ProjectSetupAction, snapshot: ProjectSetupSnapshot): ProjectSetupResult | undefined {
  const servers = snapshot.saved?.definition.servers;
  const endpoints = servers
    ?.filter((server) => action.serverIds === undefined || action.serverIds.includes(server.id))
    .map((server) => ({ folder: `${cwd}/${server.cwd}`, port: server.port }));
  const unmapped = action.serverIds?.some((id) => !servers?.some((server) => server.id === id)) === true;
  if (action.action !== 'stop' && serverWasStopped(cwd, unmapped ? undefined : endpoints)) {
    return { ok: false, reason: SERVER_STOPPED, snapshot };
  }
  return undefined;
}

export function respectServerStop(cwd: string, sinks: ProjectSetupToolSinks): ProjectSetupToolSinks {
  return {
    ...sinks,
    run: async (action) => stopRefusal(cwd, action, sinks.read()) ?? sinks.run(action),
  };
}

export const PROJECT_SETUP_DEFINITION = z.object({
  prepare: z.string().max(65536),
  install: z.object({ script: z.string().max(65536), inputs: z.array(z.string()), outputs: z.array(z.string()) }).strict(),
  servers: z.array(z.object({ id: z.string().min(1), cwd: z.string().min(1), start: z.string().min(1).max(65536), port: z.number().int().min(1).max(65535), previewUrl: z.string().refine((value) => normalizePreviewUrl(value) !== null).optional().describe('Full HTTP(S) Preview URL, including any path and query. Omit to use automatic detection. No credentials.') }).strict()).min(1).max(32),
}).strict();
export const PROJECT_SETUP_RUN_ACTION = z.object({ action: z.enum(['start', 'stop', 'restart']), serverIds: z.array(z.string()).optional() }).strict();
export const SAVE_SETUP_DESCRIPTION =
  'Save a reusable setup script outside the repository. First read get_project_setup and pass saved.revision as expectedRevision, or null for no saved script. Include repeatable POSIX prepare activation and prerequisite checks, installation input files and output sentinels, and foreground servers with contained relative cwd and ports. A start command can explicitly opt into automatic port changes by using {{port}} wherever its port is needed, for example npm run dev -- --port {{port}} --strictPort. Onlook substitutes the saved port and, only if another project or app occupies it, chooses a free port and updates the saved setup and Frames. Use this only when the command supports choosing a port. Fixed-port commands keep their existing repair path. Never embed credentials. Saving does not verify execution. Keep commands in the foreground without nohup or shell backgrounding.';
export const RUN_SETUP_DESCRIPTION =
  'Start, stop or restart the saved setup using Onlook-owned processes independent of this conversation. Installation is reused only when input hashes and output sentinels match. Returns the actual retained command failure or measured readiness. Optional serverIds restrict the operation to saved server ids.';
const respond = (value: ProjectSetupSnapshot | ProjectSetupResult) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }], ...('ok' in value && !value.ok ? { isError: true } : {}) });

export function projectSetupTools(sinks: ProjectSetupToolSinks): SdkMcpToolDefinition<never>[] {
  return [
    tool(PROJECT_SETUP_TOOL_NAMES.read, "Read this project's saved setup, verified revision and retained failure. Takes no project path.", {}, async () => respond(sinks.read()), { alwaysLoad: true, annotations: { title: 'Read setup script', readOnlyHint: true, destructiveHint: false } }) as never,
    tool(PROJECT_SETUP_TOOL_NAMES.save, SAVE_SETUP_DESCRIPTION, { definition: PROJECT_SETUP_DEFINITION, expectedRevision: z.string().nullable() }, async (args) => respond(sinks.save(PROJECT_SETUP_DEFINITION.parse(args.definition), z.string().nullable().parse(args.expectedRevision))), { alwaysLoad: true, annotations: { title: 'Save setup script', readOnlyHint: false, destructiveHint: true } }) as never,
    tool(PROJECT_SETUP_TOOL_NAMES.run, RUN_SETUP_DESCRIPTION, PROJECT_SETUP_RUN_ACTION.shape, async (args) => respond(await sinks.run(PROJECT_SETUP_RUN_ACTION.parse(args))), { alwaysLoad: true, annotations: { title: 'Run setup script', readOnlyHint: false, destructiveHint: true } }) as never,
  ];
}
