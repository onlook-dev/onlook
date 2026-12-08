import { hostPlatform, isWindows } from '../env/platform.js';
import { GIT_VALUE_OPTIONS, WINDOWS_PACKAGE_RUNNERS, knownWindowsInvocations, shellProgramName, windowsCommandTokens, type WindowsShellCommand } from './destructive-git.js';

const STATIC_PROGRAMS = new Set([
  'git', 'gh', 'bun', 'npm', 'pnpm', 'yarn', 'ls', 'pwd', 'cat', 'head', 'tail',
  'echo', 'printf', 'mkdir', 'cp', 'mv', 'rm', 'touch', 'wc',
  'get-childitem', 'get-content', 'get-location', 'set-location', 'test-path',
  'write-output', 'new-item', 'copy-item', 'move-item', 'remove-item',
]);

const GIT_COMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'branch', 'push', 'reset', 'checkout', 'switch',
  'restore', 'clean', 'stash', 'pull', 'rebase', 'commit', 'rm', 'checkout-index',
  'read-tree', 'symbolic-ref', 'worktree', 'add', 'fetch', 'merge', 'init', 'clone',
  'remote', 'tag', 'rev-parse', 'rev-list', 'ls-files', 'ls-tree', 'show-ref',
  'describe', 'blame', 'grep', 'config', 'help', 'version', 'reflog', 'shortlog',
  'cat-file', 'for-each-ref', 'merge-base', 'check-ignore', 'check-attr', 'diff-index',
  'diff-files', 'diff-tree', 'format-patch', 'apply', 'am', 'cherry-pick', 'revert',
]);

const GIT_FLAGS = new Set(['--no-pager', '--paginate', '--bare', '--no-optional-locks', '--no-replace-objects', '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs']);

function knownGitCommand(tokens: readonly string[]): boolean {
  let index = 1;
  while (tokens[index]?.startsWith('-')) {
    const option = tokens[index]!;
    if (GIT_VALUE_OPTIONS.has(option) && option !== '-c' && option !== '--exec-path') {
      if (tokens[index + 1] === undefined) return false;
      index += 2;
    } else if (GIT_FLAGS.has(option) || /^-C.+|^--(?:git-dir|work-tree|namespace)=/u.test(option)) {
      index++;
    } else {
      return (option === '--version' || option === '--help') && index === tokens.length - 1;
    }
  }
  return GIT_COMMANDS.has(tokens[index] ?? '');
}

function isShell(tool: string): boolean {
  return tool === 'Bash' || tool.toLowerCase() === 'powershell';
}

export function windowsShellCommand(command: string, powershell: boolean): WindowsShellCommand | undefined {
  const parsed = windowsCommandTokens(command, powershell ? 'powershell' : 'bash');
  if (parsed === undefined) return undefined;
  for (const tokens of parsed.commands) {
    const head = tokens[0];
    if (head === undefined) return undefined;
    const program = shellProgramName(head, true);
    if (!STATIC_PROGRAMS.has(program)) return undefined;
    if (tokens.some((value) => value.includes("'") || value.includes('"') || value === '--%' || value.startsWith('@'))) return undefined;
    if (WINDOWS_PACKAGE_RUNNERS.has(program) && tokens.some((value) => /^(?:-[ep]|--(?:eval|print)(?:=|$))/u.test(value) || ['exec', 'x'].includes(value))) return undefined;
    if (program === 'git' && !knownGitCommand(tokens)) return undefined;
  }
  return knownWindowsInvocations(parsed, (program, args) =>
    STATIC_PROGRAMS.has(program) ? program !== 'git' || knownGitCommand([program, ...args]) : undefined) ? parsed : undefined;
}

export function classifiedShellCommand(
  tool: string,
  input: Record<string, unknown>,
  platform: NodeJS.Platform = hostPlatform(),
): string | WindowsShellCommand | undefined {
  if (!isShell(tool) || typeof input['command'] !== 'string') return undefined;
  if (!isWindows(platform)) return tool === 'Bash' ? input['command'] : undefined;
  return windowsShellCommand(input['command'], tool.toLowerCase() === 'powershell');
}

export function requiresShellApproval(
  tool: string,
  platform: NodeJS.Platform = hostPlatform(),
  input: Record<string, unknown> = {},
): boolean {
  if (!isShell(tool)) return false;
  if (!isWindows(platform)) return tool.toLowerCase() === 'powershell';
  return classifiedShellCommand(tool, input, platform) === undefined;
}

export function windowsShellRules(rules: readonly string[], platform: NodeJS.Platform = hostPlatform()): string[] {
  if (!isWindows(platform)) return [...rules];
  return rules.flatMap((rule) => rule === 'Bash' || rule.startsWith('Bash(')
    ? [rule, rule.replace(/^Bash/u, 'PowerShell')]
    : [rule]);
}
