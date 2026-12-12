import { tool } from '@anthropic-ai/claude-agent-sdk';
import { GITHUB_BRANCH_MAX_LENGTH, GITHUB_PR_BODY_MAX_LENGTH, GITHUB_PR_TITLE_MAX_LENGTH, validGithubBody, validGithubBranch, validGithubProjectCommand, validGithubTitle, type GithubProjectCommand, type GithubProjectResult } from '@studio/events';
import { t } from '@studio/i18n';
import { z } from 'zod';
import { GITHUB_PROJECT_TOOL_NAME } from './tool-names.js';

export type GithubProjectReport = (command: GithubProjectCommand, signal?: AbortSignal) => Promise<GithubProjectResult>;

const inputSchema = z.object({
  operation: z.enum(['push', 'pull', 'create-pr']),
  branch: z.string().min(1).max(GITHUB_BRANCH_MAX_LENGTH).refine(validGithubBranch).optional(),
  title: z.string().min(1).max(GITHUB_PR_TITLE_MAX_LENGTH).refine(validGithubTitle).optional(),
  body: z.string().max(GITHUB_PR_BODY_MAX_LENGTH).refine(validGithubBody).optional(),
}).strict().refine(({ operation, ...fields }) => validGithubProjectCommand({
  kind: operation,
  ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
}));

export function githubProjectTool(report: GithubProjectReport) {
  return tool(GITHUB_PROJECT_TOOL_NAME,
    'Push, pull or create a pull request using the connected GitHub account for this Project. Use this instead of shell git push, git pull or gh. Never install gh, ask for another sign-in, read credentials or fall back to another publishing method when this tool refuses. Publish only when the user asks. This tool does not commit, force push, rebase or make merge commits. Create PR pushes the current committed branch, then opens a PR against the Project base. Omit title to use the last commit subject. Pull is fast-forward only and branch defaults to the current branch. Report its message if unavailable. Do not retry an uncertain creation without checking the existing pull request.',
    inputSchema.shape,
    async (args, extra) => {
      const parsed = inputSchema.safeParse(args);
      if (!parsed.success) {
        const result: GithubProjectResult = { code: 'invalid_request', message: t('github.project.invalid_request') };
        return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], isError: true };
      }
      const input = parsed.data;
      const command: GithubProjectCommand = input.operation === 'create-pr'
        ? { kind: 'create-pr', ...(input.title === undefined ? {} : { title: input.title }), ...(input.body === undefined ? {} : { body: input.body }) }
        : input.operation === 'pull' ? { kind: 'pull', ...(input.branch === undefined ? {} : { branch: input.branch }) } : { kind: 'push' };
      const signal = (extra as { signal?: AbortSignal } | undefined)?.signal;
      const result = await report(command, signal);
      return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], ...(['created', 'pushed', 'pulled'].includes(result.code) ? {} : { isError: true }) };
    },
    { alwaysLoad: true, annotations: { title: t('github.name'), readOnlyHint: false, destructiveHint: true } });
}
