import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, sep } from 'node:path';
import type { ProjectImportRefusalReason } from '@studio/events';
import { canonicalPath, MAC_ALIAS_PREFIXES } from '../lib/canonical-path.js';
import { SERVER_STOPPED } from '../agent-host/project-setup-tools.js';
import { isContainedIn } from '../server/owner.js';
import { STUDIO_SYSTEM_AUTHOR, systemAuthorArgs } from '../starter/retire.js';
import { stateRoot } from '../state/root.js';
import type { OutsideAgentErrorReason } from '../telemetry/events.js';
import { git, gitFailureDetail, initializeRepository, worktreePointer } from '../workspace/git.js';
import { workspaceRoot } from '../workspace/store.js';

export const START_COMMIT_MESSAGE = 'Start';

type Refused = { ok: false; errorReason: OutsideAgentErrorReason; refusal: string };
type FolderStarted = { ok: true; change: string } | Refused;

/** `start` makes the repository or first commit the folder lacks; until it runs, nothing in the folder has changed. `history: 'none'` is a folder with files and no repository, opened as it is. */
export type FolderChecked =
  | { ok: true; folder: string; start?: () => Promise<FolderStarted>; history?: never }
  | { ok: true; folder: string; start?: never; history: 'none' }
  | Refused;

const IGNORED_ENTRIES = new Set(['.DS_Store']);
const AGENT_SETTINGS_FOLDERS = new Set(['.agents', '.claude', '.codex', '.cursor', '.gemini', '.opencode']);
const AGENT_SETTINGS_FILES = new Set(['.mcp.json']);
const EMPTY_SCAN_LIMIT = 200;

function agentSettingsIn(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true })
    .filter((entry) => (entry.isDirectory() ? AGENT_SETTINGS_FOLDERS : entry.isFile() ? AGENT_SETTINGS_FILES : undefined)?.has(entry.name) === true)
    .map((entry) => entry.name)
    .sort();
}

/** Empty folders nested inside count as empty, and so do agent apps' settings at the top; any other file, link or more than a couple hundred entries does not. */
export function holdsNoFiles(folder: string): boolean {
  const settings = new Set(agentSettingsIn(folder));
  let seen = 0;
  const walk = (dir: string): boolean => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      seen += 1;
      if (seen > EMPTY_SCAN_LIMIT) return false;
      if (IGNORED_ENTRIES.has(entry.name) || (dir === folder && settings.has(entry.name))) continue;
      if (!entry.isDirectory()) return false;
      if (!walk(join(dir, entry.name))) return false;
    }
    return true;
  };
  return walk(folder);
}

export interface ForbiddenRoots {
  home: string;
  onlookData: readonly string[];
}

const STANDARD_FOLDERS = ['Desktop', 'Documents', 'Downloads'] as const;

/** Each standard folder where it really is: iCloud, OneDrive or Dropbox can move it and leave a link in the home folder. */
function standardFolders(roots: ForbiddenRoots): { name: string; paths: string[] }[] {
  return STANDARD_FOLDERS.map((name) => ({ name, paths: [...new Set([join(roots.home, name), canonicalPath(join(roots.home, name))])] }));
}

/** Without a repository, the standard folders themselves, anything hidden in the home folder and its Library hold the person's own data and other apps', never a project. */
function personalFolder(folder: string, roots: ForbiddenRoots): string | undefined {
  const standard = standardFolders(roots);
  const named = standard.find(({ paths }) => paths.includes(folder));
  if (named !== undefined) return `it is the person's ${named.name} folder, which has no git repository. Call open_folder with the project folder inside it that you are working in.`;
  const hidden = 'it is a hidden folder, or inside one, and has no git repository. Call open_folder with the project folder you are working in.';
  const inStandard = standard.flatMap(({ paths }) => paths).map((path) => stepsBelow(path, folder)).find((steps) => steps !== undefined);
  if (inStandard !== undefined) return inStandard.some(isHidden) ? hidden : undefined;
  const inHome = stepsBelow(roots.home, folder);
  if (inHome === undefined) return undefined;
  if (inHome[0] === 'Library') return "it is in the person's Library folder, which holds apps' own data, and has no git repository. Call open_folder with the project folder you are working in.";
  return inHome.some(isHidden) ? hidden : undefined;
}

const isHidden = (part: string): boolean => part.startsWith('.');

function stepsBelow(parent: string, child: string): string[] | undefined {
  const step = relative(parent, child);
  return step === '' || step.startsWith('..') || isAbsolute(step) ? undefined : step.split(sep);
}

function insideRepository(folder: string): boolean {
  for (let dir = folder; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return true;
    if (dirname(dir) === dir) return false;
  }
}

export function forbiddenFolder(folder: string, roots: ForbiddenRoots): string | undefined {
  if (folder === parse(folder).root || isContainedIn(roots.home, folder)) return 'it is your home folder, a folder above it or the disk itself';
  if (roots.onlookData.some((data) => isContainedIn(folder, data) || isContainedIn(data, folder))) return "it holds Onlook's own data";
  return undefined;
}

const ONLOOK_IDENTITY = {
  GIT_AUTHOR_NAME: STUDIO_SYSTEM_AUTHOR.name,
  GIT_AUTHOR_EMAIL: STUDIO_SYSTEM_AUTHOR.email,
  GIT_COMMITTER_NAME: STUDIO_SYSTEM_AUTHOR.name,
  GIT_COMMITTER_EMAIL: STUDIO_SYSTEM_AUTHOR.email,
};

async function commitStart(folder: string, branchRef: string): Promise<{ ok: true } | { ok: false; err: string }> {
  const tree = await git(folder, ['mktree']);
  if (!tree.ok) return { ok: false, err: tree.err };
  const commit = await git(folder, [...systemAuthorArgs(), 'commit-tree', tree.out, '-m', START_COMMIT_MESSAGE], { env: ONLOOK_IDENTITY });
  if (!commit.ok) return { ok: false, err: commit.err };
  const moved = await git(folder, ['update-ref', '-m', START_COMMIT_MESSAGE, branchRef, commit.out, '0'.repeat(commit.out.length)]);
  return moved.ok ? { ok: true } : { ok: false, err: moved.err };
}

function defaultRoots(): ForbiddenRoots {
  return { home: canonicalPath(homedir()), onlookData: [canonicalPath(stateRoot()), canonicalPath(workspaceRoot())] };
}

async function startUnborn(folder: string, branchRef: string): Promise<FolderStarted> {
  const started = await commitStart(folder, branchRef);
  if (!started.ok) return { ok: false, errorReason: 'git_failed', refusal: `Onlook could not make the first commit in ${folder}: ${started.err}. Ask the person to make one (git commit), then call open_folder again.` };
  return {
    ok: true,
    change: `The repository had no commits, so Onlook made one empty commit ("${START_COMMIT_MESSAGE}", by Onlook) on branch ${branchRef.slice('refs/heads/'.length)}. The commit holds no files, and every file, staged or not, was left as it was.`,
  };
}

async function startEmpty(folder: string): Promise<FolderStarted> {
  const settings = agentSettingsIn(folder);
  const was = settings.length === 0 ? 'The folder was empty' : `The folder held nothing but agent settings (${settings.join(', ')})`;
  const initialized = await initializeRepository(folder);
  if (!initialized.ok) return { ok: false, errorReason: 'git_failed', refusal: `Onlook could not start a git repository in ${folder}: ${initialized.err}. Check that git works in a terminal, then try again.` };
  const started = await commitStart(folder, 'refs/heads/main');
  if (!started.ok) return { ok: false, errorReason: 'git_failed', refusal: `Onlook started a git repository in ${folder} (a .git folder) but could not make its first commit: ${started.err}.` };
  return {
    ok: true,
    change: `${was}, so Onlook started a git repository in it (a .git folder, branch main) and made one empty commit ("${START_COMMIT_MESSAGE}", by Onlook). No other file was added.`,
  };
}

export function expandHome(asked: string): string {
  return asked === '~' || /^~[/\\]/.test(asked) ? join(homedir(), asked.slice(1)) : asked;
}

/** The folder a path asks for: itself, or for a file the folder that holds it. Undefined when nothing is there. */
export function folderAsked(asked: string): string | undefined {
  try {
    return canonicalPath(statSync(asked).isDirectory() ? asked : dirname(asked));
  } catch {
    return undefined;
  }
}

async function checkRepository(folder: string, asked: string): Promise<FolderChecked> {
  const [gitDir, commonDir] = await Promise.all([
    git(folder, ['rev-parse', '--path-format=absolute', '--git-dir']),
    git(folder, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
  ]);
  if (gitDir.ok && commonDir.ok && canonicalPath(gitDir.out) === canonicalPath(commonDir.out) && canonicalPath(dirname(commonDir.out)) !== folder) {
    return { ok: false, errorReason: 'unsupported_repository', refusal: `${folder} keeps its git folder somewhere else (it is a submodule, or was made with --separate-git-dir), so Onlook won't open it in place. Tell the person, and work in a folder that holds its own .git.` };
  }
  const head = await git(folder, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (head.ok && head.out !== '') return { ok: true, folder };
  const branchRef = await git(folder, ['symbolic-ref', 'HEAD']);
  if (!branchRef.ok || !branchRef.out.startsWith('refs/heads/')) {
    return { ok: false, errorReason: 'needs_first_commit', refusal: `${folder} is not on a branch, and its repository has no commits. Ask the person to check out a branch and make a first commit, then call open_folder again.` };
  }
  const branch = branchRef.out.slice('refs/heads/'.length);
  const remotes = await git(folder, ['remote']);
  if (!remotes.ok || remotes.out !== '') {
    const fetched = await git(folder, ['for-each-ref', '--count=1', '--format=%(refname)', 'refs/remotes']);
    if (fetched.ok && fetched.out === '') {
      return {
        ok: false,
        errorReason: 'needs_first_commit',
        refusal:
          `${folder} has a remote but no commit of its own, and nothing has been fetched from the remote, so Onlook won't make a first commit there: ` +
          "it would either clash with the remote's history or be published as the repository's first commit on the next push. " +
          'If the remote has history, ask the person to fetch from it and check out a branch; if it is empty, ask them to make the first commit themselves, or to ask you to make it. Then call open_folder again.',
      };
    }
    return {
      ok: false,
      errorReason: 'needs_first_commit',
      refusal:
        `${folder} has a remote with history but no commit of its own yet, and a first commit from Onlook would not share that history. ` +
        'Ask the person to fetch from the remote and check out a branch, then call open_folder again.',
    };
  }
  const others = await git(folder, ['for-each-ref', '--count=1', '--format=%(refname)']);
  if (!others.ok || others.out !== '') {
    return {
      ok: false,
      errorReason: 'needs_first_commit',
      refusal: `${folder} is on branch ${branch}, which has no commits yet, and the repository has other branches. Onlook won't make a commit there. Ask the person to commit on ${branch} or switch to a branch with commits, then call open_folder again.`,
    };
  }
  if (canonicalPath(asked) !== folder) {
    return {
      ok: false,
      errorReason: 'name_the_folder',
      refusal:
        `${asked} is inside the git repository at ${folder}, which has no commits, and Onlook makes a first commit only in a repository you name. ` +
        `To open that whole repository, call open_folder with ${folder}; if it isn't the project you meant, tell the person about it.`,
    };
  }
  return { ok: true, folder, start: () => startUnborn(folder, branchRef.out) };
}

/** The folder in the answer can hold the one asked for, and then it never comes with a `start`: only a folder asked for by name is changed. */
/** `withoutGit` opens a folder with files and no repository as it is; only an agent on this Mac may, since it reads those files itself anyway (ONL-3690). */
export async function checkFolder(asked: string, roots: ForbiddenRoots = defaultRoots(), withoutGit = false): Promise<FolderChecked> {
  if (!isAbsolute(asked)) return { ok: false, errorReason: 'invalid_input', refusal: `${asked} is not an absolute path. Call open_folder with the full path of the folder you are working in.` };
  const folder = folderAsked(asked);
  if (folder === undefined) return { ok: false, errorReason: 'path_missing', refusal: `${asked} does not exist. Check the path, or make the folder first, then call open_folder again.` };
  const forbidden = forbiddenFolder(folder, roots);
  if (forbidden !== undefined) return { ok: false, errorReason: 'forbidden_folder', refusal: `Onlook won't open ${folder}: ${forbidden}. Call open_folder with the project folder you are working in.` };

  const top = await git(folder, ['rev-parse', '--show-toplevel'], { env: { LC_ALL: 'C' } });
  if (withoutGit && top.missing && !insideRepository(folder) && !holdsNoFiles(folder)) return withoutRepository(folder, roots);
  if (top.missing) {
    return {
      ok: false,
      errorReason: 'git_missing',
      refusal:
        `Onlook needs git to open ${folder}, and git isn't installed on the computer Onlook runs on, or Onlook can't find it. The folder itself is fine as it is. ` +
        'Ask the person to install git and restart Onlook, then call open_folder again.',
    };
  }
  if (top.ok && top.out !== '') {
    const topLevel = canonicalPath(top.out);
    if (topLevel !== folder) {
      const outer = forbiddenFolder(topLevel, roots);
      if (outer !== undefined) {
        return {
          ok: false,
          errorReason: 'needs_git_init',
          refusal:
            `${folder} is inside the git repository at ${topLevel}, which Onlook won't open: ${outer}. Ask the person whether ${folder} may get a git repository of its own. ` +
            'With their yes, run `git init` in it and call open_folder again.',
        };
      }
    }
    return checkRepository(topLevel, asked);
  }

  if (!top.ok && top.err.includes('dubious ownership')) {
    const repository = /dubious ownership in repository at '(.*)'$/m.exec(top.err)?.[1] ?? folder;
    return {
      ok: false,
      errorReason: 'git_not_trusted',
      refusal:
        `Git refuses to work in ${folder} because another user owns the repository at ${repository}. Ask the person to take ownership of it, ` +
        `or to trust it with \`git config --global --add safe.directory ${repository}\`, then call open_folder again.`,
    };
  }
  const bare = await git(folder, ['rev-parse', '--is-bare-repository']);
  if (bare.ok && bare.out === 'true') {
    return { ok: false, errorReason: 'unsupported_repository', refusal: `${folder} is a bare repository, with no working files to show. Call open_folder with a checkout of it.` };
  }
  if (worktreePointer(folder) !== undefined) return importRefusal('repository-gone', folder);
  if (!top.ok && !top.err.includes('not a git repository')) {
    return { ok: false, errorReason: 'git_failed', refusal: `Git could not read the repository at ${folder}: ${gitFailureDetail('rev-parse', top)}. Tell the person what git said, and call open_folder again once git works there.` };
  }

  if (!holdsNoFiles(folder)) {
    if (withoutGit) return withoutRepository(folder, roots);
    return {
      ok: false,
      errorReason: 'needs_git_init',
      refusal:
        `${folder} has files but is not a git repository, and Onlook needs one to show it. Ask the person whether Onlook may ` +
        'start a git repository there. With their yes, run `git init` in it and call open_folder again; Onlook then makes one empty commit and changes no file.',
    };
  }
  if (canonicalPath(asked) !== folder) {
    return { ok: false, errorReason: 'name_the_folder', refusal: `${asked} is a file in ${folder}, which has no git repository, and Onlook starts one only in a folder you name. To start one there, call open_folder with ${folder}.` };
  }
  return { ok: true, folder, start: () => startEmpty(folder) };
}

/** By identity, not by path: the data volume's own name for the disk holds the home folder under a spelling no path comparison sees. */
function holdsHomeOrDisk(folder: string, roots: ForbiddenRoots): boolean {
  try {
    const asked = statSync(folder);
    const same = (path: string, as: { dev: number; ino: number }): boolean => {
      try {
        const held = statSync(path);
        return held.dev === as.dev && held.ino === as.ino;
      } catch {
        return false;
      }
    };
    const home = statSync(roots.home);
    const homes = [roots.home, ...MAC_ALIAS_PREFIXES.map((prefix) => prefix + roots.home).filter((spelling) => same(spelling, home))];
    const above = new Set<string>(['/']);
    for (const spelling of homes) {
      for (let dir = spelling; ; dir = dirname(dir)) {
        above.add(dir);
        if (dirname(dir) === dir) break;
      }
    }
    return [...above].some((dir) => same(dir, asked));
  } catch {
    return true;
  }
}

function withoutRepository(folder: string, roots: ForbiddenRoots): FolderChecked {
  if (holdsHomeOrDisk(folder, roots)) return { ok: false, errorReason: 'forbidden_folder', refusal: `Onlook won't open ${folder}: it is your home folder, a folder above it or the disk itself. Call open_folder with the project folder you are working in.` };
  const personal = personalFolder(folder, roots);
  if (personal !== undefined) return { ok: false, errorReason: 'forbidden_folder', refusal: `Onlook won't open ${folder}: ${personal}` };
  return { ok: true, folder, history: 'none' };
}

const REFUSALS: Record<ProjectImportRefusalReason, { errorReason: OutsideAgentErrorReason; words: (folder: string) => string }> = {
  'not-a-repository': { errorReason: 'git_failed', words: (folder) => `Git does not list ${folder} as a working copy of a repository. Call open_folder with the top folder of the repository.` },
  'repository-gone': { errorReason: 'unsupported_repository', words: (folder) => `${folder} is a git worktree whose repository was moved or deleted. Ask the person where the repository is now, and open that.` },
  'is-the-repository': { errorReason: 'unsupported_repository', words: (folder) => `${folder} keeps its git folder somewhere else, so Onlook won't open it in place. Tell the person, and work in a folder that holds its own .git.` },
  'inside-a-project': { errorReason: 'name_the_folder', words: (folder) => `${folder} is inside another git repository. Call open_folder with that repository's top folder.` },
  'already-a-project': { errorReason: 'busy', words: (folder) => `Onlook already shows ${folder} as a Project. Call open_project with it.` },
  busy: { errorReason: 'busy', words: (folder) => `Onlook is making or removing a Project at ${folder} right now. Wait a few seconds and call open_folder again.` },
  'being-cleaned-up': { errorReason: 'busy', words: (folder) => `${folder} is a leftover Onlook is deleting. Work in another folder.` },
  'fields-incomplete': { errorReason: 'git_failed', words: (folder) => `Onlook could not read which branch ${folder} is on. Check that git works there, then call open_folder again.` },
  'runtime-unavailable': { errorReason: 'git_failed', words: (folder) => `Onlook could not run git for ${folder}. Check that git works in a terminal, then try again.` },
};

export function importRefusal(reason: ProjectImportRefusalReason, folder: string): Refused {
  const { errorReason, words } = REFUSALS[reason];
  return { ok: false, errorReason, refusal: words(folder) };
}

export interface Served {
  url: string;
  frameId: string;
  made: boolean;
}

export type ServingFacts = { kind: 'in-place'; isPlain: boolean; part?: { asked: string; project: string }; served?: Served | 'stopped'; chat?: boolean; runTools?: boolean } | { kind: 'onlook'; isStarter: boolean; runTools?: boolean };

export function servingWords(facts: ServingFacts): string[] {
  if (facts.kind === 'onlook') {
    return [
      facts.isStarter
        ? 'This Project is a folder Onlook made, not one shown in place. Onlook runs its server itself, so start no other; list_frames gives the url its Frames show.'
        : `This Project is a git worktree Onlook made from the person's repository, with a branch of its own, not a folder shown in place. The person starts its dev server with Start${facts.runTools === true ? ', and run_project_setup starts it from here' : ''}; list_frames gives the url its Frames show.`,
      "Onlook's own agent works in it too, through Project Chat, and its edits land on the same canvas.",
    ];
  }
  const track = facts.runTools === true ? 'tell Onlook its port with server_running, so it tracks it, and ' : '';
  const serving =
    facts.served === 'stopped'
      ? `The folder has no package.json, so Onlook serves its files from outside the folder. ${SERVER_STOPPED}`
      : facts.served !== undefined
      ? `The folder has no package.json, so Onlook serves its files at ${facts.served.url} from outside the folder, and Frame ${facts.served.frameId} shows it` +
        `${facts.served.made ? '' : ' (it was already on the canvas)'}. The Frame shows a waiting page until index.html exists, then reloads on every save.`
      : facts.part !== undefined
        ? `Onlook started no server. To show ${facts.part.asked}, run a server for it yourself, then ${track}show it with create_frame by its url. ` +
          `To have Onlook serve the files of the whole folder as a plain site, call open_folder with ${facts.part.project}.`
        : facts.isPlain
          ? 'Onlook could not start its server for this folder. Run one yourself and show it with create_frame.'
          : `Onlook does not run this folder's app. Start its dev server yourself, in this folder, then ${track}show it with create_frame by its url.`;
  const start =
    facts.served !== undefined
      ? "The person can stop Onlook's server for this folder with Stop on the canvas and start it again with Start."
      : 'There is no Start for the person to press: do what the work needs yourself.';
  return [serving, facts.chat === true ? `${start} The person may also ask Onlook's own agent to work here, in Project Chat.` : start];
}

export const PANELS_HIDDEN = "Onlook closed its side panels, so the person sees the canvas alone; they can open either one again from Onlook's top bar.";
