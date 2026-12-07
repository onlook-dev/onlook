import { hostPlatform, isWindows } from '../env/platform.js';

const INTERPRETERS = new Set([
  'bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'cmd', 'powershell', 'pwsh',
  'node', 'nodejs', 'python', 'python3', 'pythonw', 'ruby', 'perl', 'php',
  'eval', 'source', 'invoke-expression', 'iex', 'invoke-command', 'icm',
  'start-process', 'saps', 'start', 'invoke-item', 'ii', 'wscript', 'cscript',
  'env', 'command', 'builtin', 'exec', 'sudo', 'doas', 'timeout', 'time',
  'nice', 'nohup', 'stdbuf', 'noglob', 'mise', 'npx', 'bunx', 'direnv',
  'devbox', 'docker', 'xargs',
]);

function isShell(tool: string): boolean {
  return tool === 'Bash' || tool.toLowerCase() === 'powershell';
}

export function windowsShellCommand(command: string, powershell: boolean): string | undefined {
  const source = command.replace(powershell ? /`\r?\n/gu : /\\\r?\n/gu, ' ');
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
    if (program === undefined || !/^[a-z][a-z0-9_.-]*$/u.test(program) || INTERPRETERS.has(program) || /\.(?:ps1|bat|cmd|sh)$/iu.test(program)) return false;
    if (tokens.some((value) => value.includes("'") || value.includes('"') || value === '--%' || value.startsWith('@'))) return false;
    if (['bun', 'npm', 'pnpm', 'yarn'].includes(program) && tokens.some((value) => ['-e', '--eval', '-p', '--print', 'exec', 'x'].includes(value))) return false;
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
