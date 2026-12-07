import { hostPlatform, isWindows } from '../env/platform.js';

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
const GIT_PATH_OPTIONS = new Set(['-C', '--git-dir', '--work-tree', '--namespace']);

function knownGitCommand(tokens: readonly string[]): boolean {
  let index = 1;
  while (tokens[index]?.startsWith('-')) {
    const option = tokens[index]!;
    if (GIT_PATH_OPTIONS.has(option)) {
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

export function windowsShellCommand(command: string, powershell: boolean): string | undefined {
  const source = command;
  if (/\\\r?\n/u.test(source) || /[^\S \t\n]/u.test(source)) return undefined;
  if (source.length > 10_000 || /[$`{}()[\]<>*?!#\u0000\u2018\u2019\u201c\u201d]/u.test(source) || /''|""/u.test(source)) return undefined;
  if (!powershell && source.includes('\\')) return undefined;
  const commands: string[] = [];
  let tokens: string[] = [];
  let token: string | undefined;
  let phase: 'unquoted' | 'single' | 'double' = 'unquoted';

  const flushToken = (): void => {
    if (token !== undefined) tokens.push(token);
    token = undefined;
  };
  const flushCommand = (): boolean => {
    flushToken();
    const head = tokens[0];
    if (head === undefined) return false;
    const program = head.replaceAll('\\', '/').split('/').at(-1)?.replace(/\.exe$/iu, '').toLowerCase();
    if (program === undefined || !STATIC_PROGRAMS.has(program)) return false;
    if (tokens.some((value) => value.includes("'") || value.includes('"') || value === '--%' || value.startsWith('@'))) return false;
    if (['bun', 'npm', 'pnpm', 'yarn'].includes(program) && tokens.some((value) => ['-e', '--eval', '-p', '--print', 'exec', 'x'].includes(value))) return false;
    if (program === 'git' && !knownGitCommand(tokens)) return false;
    if (program === 'git' || program === 'gh') tokens[0] = program;
    commands.push(tokens.map((value) => `'${value}'`).join(' '));
    tokens = [];
    return true;
  };

  for (let index = 0; index < source.length; index++) {
    const character = source[index]!;
    if (phase !== 'unquoted') {
      if (character === (phase === 'single' ? "'" : '"')) phase = 'unquoted';
      else token = (token ?? '') + character;
      continue;
    }
    if (character === "'" || character === '"') {
      phase = character === "'" ? 'single' : 'double';
      token ??= '';
    } else if (character === '&' && powershell && tokens.length === 0 && token === undefined && source[index + 1] !== '&') {
      if (source.slice(0, index).trimEnd().endsWith('&')) return undefined;
    } else if (character === ';' || character === '\n' || character === '|' || character === '&') {
      if (!flushCommand()) return undefined;
      if (character === '&' && source[index + 1] !== '&') return undefined;
      if (source[index + 1] === character && (character === '&' || character === '|')) index++;
    } else if (/\s/u.test(character)) {
      flushToken();
    } else {
      token = (token ?? '') + character;
    }
  }
  if (phase !== 'unquoted' || !flushCommand()) return undefined;
  return commands.join('; ');
}

export function classifiedShellCommand(
  tool: string,
  input: Record<string, unknown>,
  platform: NodeJS.Platform = hostPlatform(),
): string | undefined {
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
