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
const RUNNERS = new Set(['mise', 'npx', 'direnv', 'devbox', 'docker', 'pnpm', 'bunx', 'xargs']);

/** Keywords and grouping that stand before the real program in a loop, a conditional or a subshell. */
const LEADERS = new Set(['if', 'while', 'until', 'do', 'then', 'else', 'elif']);

/** Subverbs those runners take before the command they run. */
const RUNNER_VERBS = new Set(['exec', 'run', 'x']);

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);

/** Seen through only in a folder shown in place, so what asks in a worktree Onlook made stays as it was (ONL-3462). */
const IN_PLACE_TRANSPARENT = new Set(['exec', 'sudo', 'doas']);

/** Wrapper options that take a value of their own, as `timeout -s KILL` and `sudo -u bob` do. */
const WRAPPER_VALUE_OPTIONS = new Set(['-s', '--signal', '-k', '--kill-after', '-u', '--user', '-g', '--group']);

const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);

/** `git`'s own options that consume the token after them, so the subcommand is not mistaken for a value. */
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--exec-path', '--namespace']);

function basename(program: string): string {
  const slash = program.lastIndexOf('/');
  return slash === -1 ? program : program.slice(slash + 1);
}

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
function tokenize(segment: string): string[] {
  const out: string[] = [];
  let current = '';
  let quoted = false;
  let quote: "'" | '"' | null = null;

  const flush = (): void => {
    if (current !== '' || quoted) out.push(current);
    current = '';
    quoted = false;
  };

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i] as string;
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      quoted = true;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      flush();
      continue;
    }
    current += ch;
  }
  flush();
  return out;
}

function isEnvAssignment(token: string): boolean {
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
      shortFlag(a, 'f') ||
      (a.startsWith('+') && a.length > 1),
  );
  return forces ? 'force_push' : undefined;
}

/** One program the command would actually run, with its own argv; wrappers, runners and shells unwrapped. */
interface Invocation {
  program: string;
  args: string[];
}

function* invocationsOf(tokens: string[], depth: number, inPlace: boolean): Generator<Invocation> {
  if (depth > 4) return;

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

  const program = basename(inPlace ? (rest[0] as string).replace(/^\\+/u, '') : (rest[0] as string));

  if (TRANSPARENT.has(program) || (inPlace && IN_PLACE_TRANSPARENT.has(program))) {
    let i = 1;
    while (i < rest.length) {
      const token = rest[i] as string;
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
    if (i < rest.length) yield* invocationsOf(rest.slice(i), depth + 1, inPlace);
    return;
  }

  if (inPlace && program === 'eval') {
    yield* invocations(rest.slice(1).join(' '), depth + 1, inPlace);
    return;
  }

  if (inPlace && program === 'find') {
    const start = rest.findIndex((token) => FIND_EXEC.has(token));
    if (start !== -1) yield* invocationsOf(rest.slice(start + 1), depth + 1, inPlace);
    return;
  }

  if (SHELLS.has(program)) {
    for (let i = 1; i < rest.length; i++) {
      const token = rest[i] as string;
      if (shortFlag(token, 'c')) {
        const script = rest[i + 1];
        if (script !== undefined) yield* invocations(script, depth + 1, inPlace);
        return;
      }
    }
    return;
  }

  if (RUNNERS.has(program)) {
    let i = 1;
    while (i < rest.length) {
      const token = rest[i] as string;
      if (token === '--' || token.startsWith('-') || RUNNER_VERBS.has(token)) {
        i++;
        continue;
      }
      break;
    }
    if (i < rest.length) yield* invocationsOf(rest.slice(i), depth + 1, inPlace);
    return;
  }

  yield { program, args: rest.slice(1) };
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

function* invocations(command: string, depth: number, inPlace: boolean): Generator<Invocation> {
  if (inPlace && depth <= 4) {
    for (const inner of substitutions(command)) yield* invocations(inner, depth + 1, inPlace);
  }
  // A group closes on the last token, which is the one a subcommand is read from; a closing
  // quote sits past the paren, so this never reaches quoted text (ONL-2933).
  for (const segment of segments(command)) {
    yield* invocationsOf(tokenize(segment.replace(/[)}\s]+$/u, '')), depth, inPlace);
  }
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

/** `-c alias.co=checkout` names the alias in the command itself; one in the person's git config stays out of sight. */
function inlineAliases(args: string[]): Map<string, string> {
  const aliases = new Map<string, string>();
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] !== '-c') continue;
    const match = /^alias\.([^=]+)=(.*)$/su.exec(args[i + 1] as string);
    if (match !== null) aliases.set(match[1] as string, match[2] as string);
  }
  return aliases;
}

function classifyInvocation({ program, args }: Invocation, inPlace: boolean): DestructiveClass | undefined {
  if (inPlace && program === 'gh') {
    const found = subcommandOf(args, GH_VALUE_OPTIONS);
    return found?.subcommand === 'pr' && subcommandOf(found.args, GH_VALUE_OPTIONS)?.subcommand === 'checkout'
      ? 'discard_or_switch'
      : undefined;
  }
  if (program !== 'git') return undefined;
  const found = subcommandOf(args, GIT_VALUE_OPTIONS);
  if (found === undefined) return undefined;

  const alias = inPlace ? inlineAliases(args.slice(0, args.length - found.args.length - 1)).get(found.subcommand) : undefined;
  if (alias !== undefined) {
    const expanded = alias.startsWith('!') ? alias.slice(1) : `git ${alias} ${found.args.join(' ')}`;
    return classifyDestructiveGit(expanded, 'in-place');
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

function leavesTheMachine({ program, args }: Invocation): boolean {
  if (program === 'git') return subcommandOf(args, GIT_VALUE_OPTIONS)?.subcommand === 'push';
  if (program !== 'gh') return false;
  const found = subcommandOf(args, GH_VALUE_OPTIONS);
  if (found?.subcommand !== 'pr') return false;
  const verb = subcommandOf(found.args, GH_VALUE_OPTIONS)?.subcommand;
  return verb !== undefined && GH_EXTERNAL_VERBS.has(verb);
}

/**
 * Matches the command text, never the program: a rename or an alias routes around it (ONL-2190).
 */
export function classifyDestructiveGit(command: string, placement?: 'in-place'): DestructiveClass | undefined {
  const inPlace = placement === 'in-place';
  for (const invocation of invocations(command, 0, inPlace)) {
    const found = classifyInvocation(invocation, inPlace);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Whether any part of the command publishes work; wider than `EXTERNALLY_VISIBLE_GIT_RULES` on purpose (ONL-2933). */
export function externallyVisibleGit(command: string): boolean {
  for (const invocation of invocations(command, 0, false)) {
    if (leavesTheMachine(invocation)) return true;
  }
  return false;
}
