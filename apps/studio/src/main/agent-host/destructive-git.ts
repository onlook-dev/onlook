import type { DestructiveClass } from '@studio/events';

const REASONS: Record<DestructiveClass, string> = {
  force_push: 'Force-pushing rewrites published history, so it needs the user to approve it first.',
  branch_delete: 'Deleting a branch can discard unmerged work, so it needs the user to approve it first.',
  hard_reset: 'A hard reset throws away committed and uncommitted work, so it needs the user to approve it first.',
  discard_or_switch: "This folder is the person's own, shown in place, and another agent may be working in it: discarding changes or switching its branch can lose their work, so it needs the user to approve it first.",
};

/** Model-facing, never rendered, so not a `strings.ts` key. */
export function destructiveReason(found: DestructiveClass): string {
  return REASONS[found];
}

/** Wrappers that run their remaining argv unchanged; the built-in list the CLI strips. */
const TRANSPARENT = new Set([
  'timeout',
  'time',
  'nice',
  'nohup',
  'stdbuf',
  'command',
  'builtin',
  'env',
  'noglob',
]);

/** `timeout 30s` and `nice -n 10` take an operand of their own before the command they wrap (ONL-2190). */
const WRAPPER_OPERAND = /^\d+(?:\.\d+)?[smhd]?$/;

/** Runners that execute their arguments, which a prefix rule matches past. */
export const WINDOWS_PACKAGE_RUNNERS: ReadonlySet<string> = new Set(['pnpm', 'npm', 'yarn', 'bun']);
const WINDOWS_PACKAGE_DIRECTORY_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  pnpm: ['--dir', '-C'],
  npm: ['--prefix'],
  yarn: ['--cwd'],
  bun: ['--cwd'],
};
const RUNNERS = new Set(['mise', 'npx', 'direnv', 'devbox', 'docker', 'pnpm', 'bunx', 'xargs']);

/** Keywords and grouping that stand before the real program in a loop, a conditional or a subshell. */
const LEADERS = new Set(['if', 'while', 'until', 'do', 'then', 'else', 'elif']);

/** Subverbs those runners take before the command they run. */
const RUNNER_VERBS = new Set(['exec', 'run', 'x']);

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const WINDOWS_SHELLS = new Set(['cmd', 'powershell', 'pwsh', 'wsl']);

/** Seen through only in a folder shown in place, so what asks in a worktree Onlook made stays as it was (ONL-3462). */
const IN_PLACE_TRANSPARENT = new Set(['exec', 'sudo', 'doas']);

/** Wrapper options that take a value of their own, as `timeout -s KILL` and `sudo -u bob` do. */
const WRAPPER_VALUE_OPTIONS = new Set(['-s', '--signal', '-k', '--kill-after', '-u', '--user', '-g', '--group']);

const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);

/** `git`'s own options that consume the token after them, so the subcommand is not mistaken for a value. */
export const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--exec-path', '--namespace']);

export function shellProgramName(program: string, windows = false): string {
  if (windows) return program.replaceAll('\\', '/').split('/').at(-1)!.replace(/\.(?:exe|cmd|bat)$/iu, '').toLowerCase();
  const slash = program.lastIndexOf('/');
  return slash === -1 ? program : program.slice(slash + 1);
}

export interface WindowsShellCommand {
  shell: 'bash' | 'powershell';
  commands: string[][];
}

type ShellCommand = string | WindowsShellCommand;

/** Splits on the shell's command separators and respects quotes, so a quoted separator stays one token. */
function segments(command: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;
    if (quote !== null) {
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    // A continued line is one command, so the newline it escapes must not split it.
    if (ch === '\\' && command[i + 1] === '\n') {
      current += ' ';
      i++;
      continue;
    }
    if (ch === ';' || ch === '\n') {
      out.push(current);
      current = '';
      continue;
    }
    if ((ch === '&' || ch === '|') && command[i + 1] === ch) {
      out.push(current);
      current = '';
      i++;
      continue;
    }
    if (ch === '|' || ch === '&') {
      out.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  out.push(current);
  return out;
}

/** Quotes are stripped here, so a quoted subcommand reads the same as a bare one. */
export function tokenize(segment: string, shell?: WindowsShellCommand['shell']): string[][] | undefined {
  if (shell !== undefined) {
    if (segment.length > 10_000 || /[^\t\n\x20-\x7e]|\\\r?\n/u.test(segment)) return undefined;
    if (/[$`{}()[\]<>*?!#%^]/u.test(segment) || /''|""/u.test(segment)) return undefined;
    if (shell === 'bash' && segment.includes('\\')) return undefined;
  }
  const commands: string[][] = [];
  let out: string[] = [];
  let current: string | undefined;
  let phase: 'unquoted' | 'single' | 'double' | 'after-quote' = 'unquoted';

  const flush = (): void => {
    if (current !== undefined) out.push(current);
    current = undefined;
    phase = 'unquoted';
  };
  const finish = (): boolean => {
    flush();
    if (shell !== undefined && out.length === 0) return false;
    commands.push(out);
    out = [];
    return true;
  };

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i] as string;
    if (phase === 'single' || phase === 'double') {
      if (ch === (phase === 'single' ? "'" : '"')) {
        if (shell === 'powershell' && current?.endsWith('\\')) return undefined;
        phase = shell === undefined ? 'unquoted' : 'after-quote';
      }
      else current = (current ?? '') + ch;
      continue;
    }
    if (shell !== undefined && ch === ',') return undefined;
    const separator = shell !== undefined && (ch === ';' || ch === '\n' || ch === '|' || ch === '&');
    if (phase === 'after-quote' && ch !== ' ' && ch !== '\t' && !separator) return undefined;
    if (ch === "'" || ch === '"') {
      if (shell !== undefined && current !== undefined) return undefined;
      phase = ch === "'" ? 'single' : 'double';
      current ??= '';
      continue;
    }
    if (shell === 'powershell' && ch === '&' && out.length === 0 && current === undefined && segment[i + 1] !== '&') {
      if (segment.slice(0, i).trimEnd().endsWith('&')) return undefined;
      continue;
    }
    if (separator) {
      if (shell === 'powershell' && (ch === '&' || ch === '|') && segment[i + 1] === ch) return undefined;
      if (!finish()) return undefined;
      if (ch === '&' && segment[i + 1] !== '&') return undefined;
      if ((ch === '&' || ch === '|') && segment[i + 1] === ch) i++;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      flush();
      continue;
    }
    current = (current ?? '') + ch;
  }
  if (shell !== undefined && (phase === 'single' || phase === 'double')) return undefined;
  return finish() ? commands : undefined;
}

export function windowsCommandTokens(command: string, shell: WindowsShellCommand['shell']): WindowsShellCommand | undefined {
  const commands = tokenize(command, shell);
  return commands === undefined ? undefined : { shell, commands };
}

export function isEnvAssignment(token: string): boolean {
  const eq = token.indexOf('=');
  return eq > 0 && !token.startsWith('-') && /^[A-Za-z_][A-Za-z0-9_]*$/.test(token.slice(0, eq));
}

/** `-fu` is one token carrying two short options, so an exact match on `-f` misses it (ONL-2190). */
function shortFlag(token: string, letter: string): boolean {
  return (
    token.length > 1 && token[0] === '-' && token[1] !== '-' && token.slice(1).includes(letter)
  );
}

function classifyPush(args: string[]): DestructiveClass | undefined {
  const deletes = args.some(
    (a) => a === '--delete' || shortFlag(a, 'd') || (a.startsWith(':') && a.length > 1),
  );
  if (deletes) return 'branch_delete';
  const forces = args.some(
    (a) =>
      a === '--force' ||
      a === '--force-with-lease' ||
      a.startsWith('--force-with-lease=') ||
      a === '--mirror' ||
      shortFlag(a, 'f') ||
      (a.startsWith('+') && a.length > 1),
  );
  return forces ? 'force_push' : undefined;
}

/** One program the command would actually run, with its own argv; wrappers, runners and shells unwrapped. */
interface Invocation {
  program: string;
  args: string[];
  resolution: 'program' | 'package-script' | 'unknown';
}

const PACKAGE_TASKS = new Set(['build', 'test', 'install', 'add', 'remove', 'update', 'lint', 'typecheck', 'check', 'dev', 'start']);

function* invocationsOf(tokens: string[], depth: number, inPlace: boolean, windows = false, packageScript = false): Generator<Invocation> {
  if (depth > 4) {
    if (windows) yield { program: '', args: [], resolution: 'unknown' };
    return;
  }

  let rest = tokens.filter((t) => t !== '');
  for (;;) {
    const head = rest[0];
    if (head === undefined) return;
    if (isEnvAssignment(head) || LEADERS.has(head)) {
      rest = rest.slice(1);
      continue;
    }
    // `(git push -f)` and `{ git push -f; }` put the grouping on the program token itself.
    const bare = head.replace(/^[({!]+/u, '');
    if (bare === head) break;
    rest = bare === '' ? rest.slice(1) : [bare, ...rest.slice(1)];
  }

  const program = shellProgramName(windows ? (rest[0] as string) : (rest[0] as string).replace(/^\\+/u, ''), windows);

  if (TRANSPARENT.has(program) || (inPlace && IN_PLACE_TRANSPARENT.has(program))) {
    let i = 1;
    if (windows && program === 'timeout') {
      if (!WRAPPER_OPERAND.test(rest[i] ?? '')) {
        yield { program, args: rest.slice(1), resolution: 'unknown' };
        return;
      }
      i++;
    }
    while (i < rest.length) {
      const token = rest[i] as string;
      if (windows) {
        if (token.startsWith('-')) {
          yield { program, args: rest.slice(1), resolution: 'unknown' };
          return;
        }
        break;
      }
      if (inPlace && WRAPPER_VALUE_OPTIONS.has(token)) {
        i += 2;
        continue;
      }
      if (token.startsWith('-') || WRAPPER_OPERAND.test(token)) {
        i++;
        continue;
      }
      break;
    }
    if (i < rest.length) yield* invocationsOf(rest.slice(i), depth + 1, inPlace, windows);
    else if (windows) yield { program, args: [], resolution: 'unknown' };
    return;
  }

  if (inPlace && program === 'eval') {
    yield* invocations(rest.slice(1).join(' '), depth + 1, inPlace, windows);
    return;
  }

  if (inPlace && program === 'find') {
    const start = rest.findIndex((token) => FIND_EXEC.has(token));
    if (start !== -1) yield* invocationsOf(rest.slice(start + 1), depth + 1, inPlace, windows);
    return;
  }

  if (SHELLS.has(program)) {
    for (let i = 1; i < rest.length; i++) {
      const token = rest[i] as string;
      if (windows ? /^-[eilnpruvx]*c[eilnpruvx]*$/u.test(token) : shortFlag(token, 'c')) {
        const script = rest[i + 1];
        if (script !== undefined) yield* invocations(script, depth + 1, inPlace, windows);
        else if (windows) yield { program, args: [], resolution: 'unknown' };
        return;
      }
      if (windows && !/^(?:-[eilnpruvx]+|--noprofile|--norc|--posix|--login)$/u.test(token)) {
        yield { program, args: rest.slice(1), resolution: 'unknown' };
        return;
      }
    }
    if (windows) yield { program, args: rest.slice(1), resolution: 'unknown' };
    return;
  }

  if (RUNNERS.has(program) || (windows && WINDOWS_PACKAGE_RUNNERS.has(program))) {
    let i = 1;
    const directoryOptions = windows ? WINDOWS_PACKAGE_DIRECTORY_OPTIONS[program] ?? [] : [];
    while (i < rest.length) {
      const token = rest[i] as string;
      const option = token.split('=', 1)[0]!;
      if (directoryOptions.includes(option)) {
        if (token.includes('=')) {
          if (token.endsWith('=')) {
            yield { program, args: rest.slice(1), resolution: 'unknown' };
            return;
          }
          i++;
        } else {
          if (rest[i + 1] === undefined || rest[i + 1]!.startsWith('-')) {
            yield { program, args: rest.slice(1), resolution: 'unknown' };
            return;
          }
          i += 2;
        }
        continue;
      }
      if (windows && WINDOWS_PACKAGE_RUNNERS.has(program) && token.startsWith('-') && token !== '--') {
        yield { program, args: rest.slice(1), resolution: 'unknown' };
        return;
      }
      if (token === '--' || token.startsWith('-') || RUNNER_VERBS.has(token)) {
        i++;
        continue;
      }
      break;
    }
    if (i < rest.length) {
      if (!windows) {
        yield* invocationsOf(rest.slice(i), depth + 1, inPlace);
        return;
      }
      const isProgram = (token: string): boolean => {
        const name = shellProgramName(token, true);
        return name === 'git' || name === 'gh' || SHELLS.has(name) || WINDOWS_SHELLS.has(name) || RUNNERS.has(name) || WINDOWS_PACKAGE_RUNNERS.has(name);
      };
      const script = WINDOWS_PACKAGE_RUNNERS.has(program) && !isProgram(rest[i]!) &&
        (program !== 'pnpm' || rest.slice(1, i).includes('run') || PACKAGE_TASKS.has(rest[i]!));
      let target = i + 1;
      while (rest[target] === '--') target++;
      if (script && target < rest.length && isProgram(rest[target]!)) {
        yield* invocationsOf(rest.slice(target), depth + 1, inPlace, windows);
      } else {
        yield* invocationsOf(rest.slice(i), depth + 1, inPlace, windows, script);
      }
    }
    else if (windows) yield { program, args: [], resolution: 'unknown' };
    return;
  }

  yield { program, args: rest.slice(1), resolution: packageScript ? 'package-script' : 'program' };
}

/** The text of each `$(…)` and backtick substitution outside single quotes, which the shell runs before the command around it. */
function substitutions(command: string): string[] {
  const out: string[] = [];
  let single = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;
    if (ch === "'" ) {
      single = !single;
      continue;
    }
    if (single) continue;
    if (ch === '`') {
      const end = command.indexOf('`', i + 1);
      if (end === -1) break;
      out.push(command.slice(i + 1, end));
      i = end;
      continue;
    }
    if (ch === '$' && command[i + 1] === '(') {
      let open = 1;
      let j = i + 2;
      for (; j < command.length && open > 0; j++) {
        if (command[j] === '(') open++;
        else if (command[j] === ')') open--;
      }
      out.push(command.slice(i + 2, open === 0 ? j - 1 : j));
      i = j - 1;
    }
  }
  return out;
}

function* invocations(command: ShellCommand, depth: number, inPlace: boolean, windows = false): Generator<Invocation> {
  if (typeof command !== 'string') {
    for (const tokens of command.commands) yield* invocationsOf(tokens, depth, inPlace, true);
    return;
  }
  if (windows) {
    const parsed = windowsCommandTokens(command, 'bash');
    if (parsed === undefined) yield { program: '', args: [], resolution: 'unknown' };
    else yield* invocations(parsed, depth, inPlace);
    return;
  }
  if (inPlace && depth <= 4) {
    for (const inner of substitutions(command)) yield* invocations(inner, depth + 1, inPlace, windows);
  }
  // A group closes on the last token, which is the one a subcommand is read from; a closing
  // quote sits past the paren, so this never reaches quoted text (ONL-2933).
  for (const segment of segments(command)) {
    yield* invocationsOf(tokenize(segment.replace(/[)}\s]+$/u, ''))![0]!, depth, inPlace, windows);
  }
}

export function knownWindowsInvocations(
  command: WindowsShellCommand,
  known: (program: string, args: string[]) => boolean | undefined,
): boolean {
  const resolved = Array.from(invocations(command, 0, false));
  return resolved.length > 0 && resolved.every((invocation) =>
    invocation.resolution !== 'unknown' &&
    (known(invocation.program, invocation.args) ?? invocation.resolution === 'package-script'));
}

/** The subcommand past the program's own options, with the arguments that follow it. */
function subcommandOf(
  args: string[],
  valueOptions: ReadonlySet<string>,
): { subcommand: string; args: string[] } | undefined {
  let i = 0;
  while (i < args.length) {
    const token = args[i] as string;
    if (valueOptions.has(token)) {
      i += 2;
      continue;
    }
    if (token.startsWith('-')) {
      i++;
      continue;
    }
    break;
  }
  const subcommand = args[i];
  return subcommand === undefined ? undefined : { subcommand, args: args.slice(i + 1) };
}

const STASH_READS = new Set(['list', 'show']);

/** A subcommand's options that take a value, so a letter inside the value is never read as a flag. */
interface OptionSpec {
  shortValues?: string;
  longValues?: readonly string[];
}

interface ParsedOptions {
  shorts: Set<string>;
  longs: Set<string>;
  positionals: string[];
}

function parseOptions(args: string[], spec: OptionSpec = {}): ParsedOptions {
  const shortValues = spec.shortValues ?? '';
  const longValues = new Set(spec.longValues ?? []);
  const parsed: ParsedOptions = { shorts: new Set(), longs: new Set(), positionals: [] };
  for (let i = 0; i < args.length; i++) {
    const token = args[i] as string;
    if (token === '--') {
      parsed.positionals.push(...args.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const name = token.split('=', 1)[0] as string;
      parsed.longs.add(name);
      if (longValues.has(name) && !token.includes('=')) i++;
      continue;
    }
    if (token.length > 1 && token.startsWith('-')) {
      for (let at = 1; at < token.length; at++) {
        const letter = token[at] as string;
        parsed.shorts.add(letter);
        if (shortValues.includes(letter)) {
          if (at === token.length - 1) i++;
          break;
        }
      }
      continue;
    }
    parsed.positionals.push(token);
  }
  return parsed;
}

const COMMIT_OPTIONS: OptionSpec = {
  shortValues: 'mFCct',
  longValues: ['--message', '--file', '--reuse-message', '--reedit-message', '--template', '--author', '--date', '--fixup', '--squash', '--trailer', '--cleanup', '--pathspec-from-file'],
};

/** Operations in progress whose `--abort` puts back the state before them, dropping what was resolved since. */
const ABORTABLE = new Set(['merge', 'rebase', 'cherry-pick', 'revert', 'am']);

/** Where the folder is the person's own, a command that drops uncommitted work or moves `HEAD` changes what they and other agents see (ONL-3462). */
function classifyInPlace(subcommand: string, args: string[]): DestructiveClass | undefined {
  const found = inPlaceFound(subcommand, args);
  return found ? 'discard_or_switch' : undefined;
}

function inPlaceFound(subcommand: string, args: string[]): boolean {
  if (ABORTABLE.has(subcommand) && args.includes('--abort')) return true;
  switch (subcommand) {
    case 'checkout':
    case 'switch':
    case 'restore':
    case 'reset':
    case 'update-ref':
      return true;
    case 'clean': {
      const { shorts, longs } = parseOptions(args, { shortValues: 'e', longValues: ['--exclude'] });
      return !shorts.has('n') && !longs.has('--dry-run');
    }
    case 'stash': {
      const verb = args.find((a) => !a.startsWith('-'));
      return verb === undefined || !STASH_READS.has(verb);
    }
    case 'pull': {
      const { shorts, longs } = parseOptions(args);
      return shorts.has('r') || longs.has('--rebase') || longs.has('--autostash');
    }
    case 'rebase':
      return !args.includes('--show-current-patch');
    case 'commit': {
      const { shorts, longs } = parseOptions(args, COMMIT_OPTIONS);
      return shorts.has('a') || longs.has('--all') || longs.has('--amend');
    }
    case 'branch': {
      const { shorts, longs } = parseOptions(args, { shortValues: 'u', longValues: ['--set-upstream-to', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--sort', '--format', '--color'] });
      return ['m', 'M', 'f'].some((letter) => shorts.has(letter)) || longs.has('--move') || longs.has('--force');
    }
    case 'rm':
    case 'checkout-index': {
      const { shorts, longs } = parseOptions(args);
      return shorts.has('f') || longs.has('--force');
    }
    case 'read-tree': {
      const { shorts, longs } = parseOptions(args, { longValues: ['--prefix', '--exclude-per-directory', '--index-output'] });
      return shorts.has('u') || longs.has('--reset');
    }
    case 'symbolic-ref': {
      const { shorts, longs, positionals } = parseOptions(args, { shortValues: 'm' });
      return shorts.has('d') || longs.has('--delete') || positionals.length >= 2;
    }
    case 'worktree': {
      const verb = args.find((a) => !a.startsWith('-'));
      if (verb !== 'remove') return false;
      const { shorts, longs } = parseOptions(args);
      return shorts.has('f') || longs.has('--force');
    }
    default:
      return false;
  }
}

/** `-c alias.co=checkout` and `-calias.co=checkout` name the alias in the command itself; one in the person's git config stays out of sight. */
function inlineAliases(args: string[]): Map<string, string> {
  const aliases = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const token = args[i] as string;
    const spec =
      token === '-c'
        ? args[++i]
        : token.startsWith('-c') && token.length > 2
          ? token.slice(2)
          : undefined;
    if (spec === undefined) continue;
    const match = /^alias\.([^=]+)=(.*)$/su.exec(spec);
    if (match !== null) aliases.set((match[1] as string).toLowerCase(), match[2] as string);
  }
  return aliases;
}

function* aliasInvocations(
  alias: string,
  restArgs: string[],
  depth: number,
  inPlace: boolean,
): Generator<Invocation> {
  if (depth >= 4) return;
  if (alias.startsWith('!')) {
    yield* invocations(alias.slice(1), depth + 1, inPlace);
    return;
  }
  const aliasTokens = tokenize(alias)?.[0] ?? [];
  if (aliasTokens.length > 0) {
    yield* invocationsOf(['git', ...aliasTokens, ...restArgs], depth + 1, inPlace);
  }
}

function classifyInvocation({ program, args }: Invocation, inPlace: boolean, depth = 0): DestructiveClass | undefined {
  if (depth > 4) return undefined;
  if (inPlace && program === 'gh') {
    const found = subcommandOf(args, GH_VALUE_OPTIONS);
    return found?.subcommand === 'pr' && subcommandOf(found.args, GH_VALUE_OPTIONS)?.subcommand === 'checkout'
      ? 'discard_or_switch'
      : undefined;
  }
  if (program !== 'git') return undefined;
  const found = subcommandOf(args, GIT_VALUE_OPTIONS);
  if (found === undefined) return undefined;

  const alias = inlineAliases(args.slice(0, args.length - found.args.length - 1)).get(found.subcommand.toLowerCase());
  if (alias !== undefined) {
    for (const expanded of aliasInvocations(alias, found.args, depth, inPlace)) {
      const matched = classifyInvocation(expanded, inPlace, depth + 1);
      if (matched !== undefined) return matched;
    }
    return undefined;
  }

  if (found.subcommand === 'push') return classifyPush(found.args);
  if (found.subcommand === 'branch') {
    if (found.args.some((a) => a === '--delete' || shortFlag(a, 'd') || shortFlag(a, 'D'))) return 'branch_delete';
    return inPlace ? classifyInPlace('branch', found.args) : undefined;
  }
  if (found.subcommand === 'reset' && found.args.includes('--hard')) return 'hard_reset';
  return inPlace ? classifyInPlace(found.subcommand, found.args) : undefined;
}

/** `gh`'s own options that consume the token after them; `--repo` is the one routine work carries. */
const GH_VALUE_OPTIONS = new Set(['-R', '--repo']);

const GH_EXTERNAL_VERBS = new Set(['create', 'merge']);

function leavesTheMachine({ program, args }: Invocation, depth = 0): boolean {
  if (depth > 4) return false;
  if (program === 'git') {
    const found = subcommandOf(args, GIT_VALUE_OPTIONS);
    if (found === undefined) return false;
    const alias = inlineAliases(args.slice(0, args.length - found.args.length - 1)).get(found.subcommand.toLowerCase());
    if (alias !== undefined) {
      for (const expanded of aliasInvocations(alias, found.args, depth, false)) {
        if (leavesTheMachine(expanded, depth + 1)) return true;
      }
      return false;
    }
    return found.subcommand === 'push';
  }
  if (program !== 'gh') return false;
  const found = subcommandOf(args, GH_VALUE_OPTIONS);
  if (found?.subcommand !== 'pr') return false;
  const verb = subcommandOf(found.args, GH_VALUE_OPTIONS)?.subcommand;
  return verb !== undefined && GH_EXTERNAL_VERBS.has(verb);
}

/**
 * Matches the command text, never the program: a rename or an alias routes around it (ONL-2190).
 */
export function classifyDestructiveGit(command: ShellCommand, placement?: 'in-place'): DestructiveClass | undefined {
  const inPlace = placement === 'in-place';
  for (const invocation of invocations(command, 0, inPlace)) {
    const found = classifyInvocation(invocation, inPlace);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Whether any part of the command publishes work; wider than `EXTERNALLY_VISIBLE_GIT_RULES` on purpose (ONL-2933). */
export function externallyVisibleGit(command: ShellCommand): boolean {
  for (const invocation of invocations(command, 0, false)) {
    if (leavesTheMachine(invocation)) return true;
  }
  return false;
}
