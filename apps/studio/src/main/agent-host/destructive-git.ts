import type { DestructiveClass } from '@studio/events';
import { invocations, shortFlag, type Invocation } from '../lib/shell-command.js';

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

/** `git`'s own options that consume the token after them, so the subcommand is not mistaken for a value. */
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--exec-path', '--namespace']);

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
