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

const WRAPPER_OPERAND = /^\d+(?:\.\d+)?[smhd]?$/;
const RUNNERS = new Set(['mise', 'npx', 'direnv', 'devbox', 'docker', 'pnpm', 'bunx', 'xargs']);
const LEADERS = new Set(['if', 'while', 'until', 'do', 'then', 'else', 'elif']);
const RUNNER_VERBS = new Set(['exec', 'run', 'x']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const IN_PLACE_TRANSPARENT = new Set(['exec', 'sudo', 'doas']);
const WRAPPER_VALUE_OPTIONS = new Set(['-s', '--signal', '-k', '--kill-after', '-u', '--user', '-g', '--group']);
const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);

function basename(program: string): string {
  const slash = program.lastIndexOf('/');
  return slash === -1 ? program : program.slice(slash + 1);
}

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

export function shortFlag(token: string, letter: string): boolean {
  return token.length > 1 && token[0] === '-' && token[1] !== '-' && token.slice(1).includes(letter);
}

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
  for (const segment of segments(command)) {
    yield* invocationsOf(tokenize(segment.replace(/[)}\s]+$/u, '')), depth, inPlace);
  }
}
