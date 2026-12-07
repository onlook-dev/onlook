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

function basename(program: string): string {
  const slash = program.lastIndexOf('/');
  return slash === -1 ? program : program.slice(slash + 1);
}

/** Splits on the shell's command separators and respects quotes, so a quoted separator stays one token. */
function segments(command: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;

  for (let index = 0; index < command.length; index++) {
    const character = command[index] as string;
    if (quote !== null) {
      if (character === quote) quote = null;
      current += character;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      current += character;
      continue;
    }
    // A continued line is one command, so the newline it escapes must not split it.
    if (character === '\\' && command[index + 1] === '\n') {
      current += ' ';
      index++;
      continue;
    }
    if (character === ';' || character === '\n') {
      out.push(current);
      current = '';
      continue;
    }
    if ((character === '&' || character === '|') && command[index + 1] === character) {
      out.push(current);
      current = '';
      index++;
      continue;
    }
    if (character === '|' || character === '&') {
      out.push(current);
      current = '';
      continue;
    }
    current += character;
  }
  out.push(current);
  return out;
}

/** Quotes are stripped here, so a quoted subcommand reads the same as a bare one. */
export function tokenize(segment: string): string[] {
  const out: string[] = [];
  let current = '';
  let quoted = false;
  let quote: "'" | '"' | null = null;

  const flush = (): void => {
    if (current !== '' || quoted) out.push(current);
    current = '';
    quoted = false;
  };

  for (let index = 0; index < segment.length; index++) {
    const character = segment[index] as string;
    if (quote !== null) {
      if (character === quote) quote = null;
      else current += character;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      quoted = true;
      continue;
    }
    if (character === ' ' || character === '\t') {
      flush();
      continue;
    }
    current += character;
  }
  flush();
  return out;
}

export function isEnvAssignment(token: string): boolean {
  const equals = token.indexOf('=');
  return equals > 0 && !token.startsWith('-') && /^[A-Za-z_][A-Za-z0-9_]*$/.test(token.slice(0, equals));
}

/** `-fu` is one token carrying two short options, so an exact match on `-f` misses it (ONL-2190). */
export function shortFlag(token: string, letter: string): boolean {
  return token.length > 1 && token[0] === '-' && token[1] !== '-' && token.slice(1).includes(letter);
}

/** One program the command would actually run, with its own argv; wrappers, runners and shells unwrapped. */
export interface Invocation {
  program: string;
  args: string[];
}

export function* invocationsOf(tokens: string[], depth: number, inPlace: boolean): Generator<Invocation> {
  if (depth > 4) return;

  let rest = tokens.filter((token) => token !== '');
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
    let index = 1;
    while (index < rest.length) {
      const token = rest[index] as string;
      if (inPlace && WRAPPER_VALUE_OPTIONS.has(token)) {
        index += 2;
        continue;
      }
      if (token.startsWith('-') || WRAPPER_OPERAND.test(token)) {
        index++;
        continue;
      }
      break;
    }
    if (index < rest.length) yield* invocationsOf(rest.slice(index), depth + 1, inPlace);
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
    for (let index = 1; index < rest.length; index++) {
      const token = rest[index] as string;
      if (shortFlag(token, 'c')) {
        const script = rest[index + 1];
        if (script !== undefined) yield* invocations(script, depth + 1, inPlace);
        return;
      }
    }
    return;
  }

  if (RUNNERS.has(program)) {
    let index = 1;
    while (index < rest.length) {
      const token = rest[index] as string;
      if (token === '--' || token.startsWith('-') || RUNNER_VERBS.has(token)) {
        index++;
        continue;
      }
      break;
    }
    if (index < rest.length) yield* invocationsOf(rest.slice(index), depth + 1, inPlace);
    return;
  }

  yield { program, args: rest.slice(1) };
}

/** The text of each `$(…)` and backtick substitution outside single quotes, which the shell runs before the command around it. */
function substitutions(command: string): string[] {
  const out: string[] = [];
  let single = false;
  for (let index = 0; index < command.length; index++) {
    const character = command[index] as string;
    if (character === "'") {
      single = !single;
      continue;
    }
    if (single) continue;
    if (character === '`') {
      const end = command.indexOf('`', index + 1);
      if (end === -1) break;
      out.push(command.slice(index + 1, end));
      index = end;
      continue;
    }
    if (character === '$' && command[index + 1] === '(') {
      let open = 1;
      let end = index + 2;
      for (; end < command.length && open > 0; end++) {
        if (command[end] === '(') open++;
        else if (command[end] === ')') open--;
      }
      out.push(command.slice(index + 2, open === 0 ? end - 1 : end));
      index = end - 1;
    }
  }
  return out;
}

export function* invocations(command: string, depth: number, inPlace: boolean): Generator<Invocation> {
  if (inPlace && depth <= 4) {
    for (const inner of substitutions(command)) yield* invocations(inner, depth + 1, inPlace);
  }
  // A group closes on the last token, which is the one a subcommand is read from; a closing
  // quote sits past the paren, so this never reaches quoted text (ONL-2933).
  for (const segment of segments(command)) {
    yield* invocationsOf(tokenize(segment.replace(/[)}\s]+$/u, '')), depth, inPlace);
  }
}
