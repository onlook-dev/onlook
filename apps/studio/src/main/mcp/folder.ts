import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse } from 'node:path';
import type { ProjectImportRefusalReason } from '@studio/events';
import { canonicalPath } from '../lib/canonical-path.js';
import { isContainedIn } from '../server/owner.js';
import { STUDIO_SYSTEM_AUTHOR, systemAuthorArgs } from '../starter/retire.js';
import { stateRoot } from '../state/root.js';
import { git, initializeRepository } from '../workspace/git.js';
import { workspaceRoot } from '../workspace/store.js';

export const START_COMMIT_MESSAGE = 'Start';

export type FolderPrepared =
  | { ok: true; folder: string; changes: string[] }
  | { ok: false; refusal: string };

const IGNORED_ENTRIES = new Set(['.DS_Store']);
const EMPTY_SCAN_LIMIT = 200;

/** Empty folders nested inside count as empty; any file, link or more than a couple hundred entries does not. */
export function holdsNoFiles(folder: string): boolean {
  let seen = 0;
  const walk = (dir: string): boolean => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      seen += 1;
      if (seen > EMPTY_SCAN_LIMIT) return false;
      if (IGNORED_ENTRIES.has(entry.name)) continue;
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

export async function prepareFolder(asked: string, roots: ForbiddenRoots = defaultRoots()): Promise<FolderPrepared> {
  if (!isAbsolute(asked)) return { ok: false, refusal: `${asked} is not an absolute path. Call open_folder with the full path of the folder you are working in.` };
  let isDirectory = false;
  try {
    isDirectory = statSync(asked).isDirectory();
  } catch {
    return { ok: false, refusal: `${asked} does not exist. Check the path, or make the folder first, then call open_folder again.` };
  }
  if (!isDirectory) return { ok: false, refusal: `${asked} is a file, not a folder. Call open_folder with the folder that holds it.` };
  const folder = canonicalPath(asked);
  const forbidden = forbiddenFolder(folder, roots);
  if (forbidden !== undefined) return { ok: false, refusal: `Onlook won't open ${folder}: ${forbidden}. Call open_folder with the project folder you are working in.` };

  const top = await git(folder, ['rev-parse', '--show-toplevel'], { env: { LC_ALL: 'C' } });
  if (top.ok && top.out !== '') {
    const topLevel = canonicalPath(top.out);
    if (topLevel !== folder) {
      const outer = forbiddenFolder(topLevel, roots);
      if (outer !== undefined) {
        return {
          ok: false,
          refusal:
            `${folder} is inside the git repository at ${topLevel}, which Onlook won't open: ${outer}. Ask the person whether ${folder} may get a git repository of its own. ` +
            'With their yes, run `git init` in it and call open_folder again.',
        };
      }
      return { ok: false, refusal: `${folder} is inside the git repository at ${topLevel}. Call open_folder with ${topLevel} instead.` };
    }
    const [gitDir, commonDir] = await Promise.all([
      git(folder, ['rev-parse', '--path-format=absolute', '--git-dir']),
      git(folder, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    ]);
    if (gitDir.ok && commonDir.ok && canonicalPath(gitDir.out) === canonicalPath(commonDir.out) && canonicalPath(dirname(commonDir.out)) !== folder) {
      return { ok: false, refusal: `${folder} keeps its git folder somewhere else (it is a submodule, or was made with --separate-git-dir), so Onlook won't open it in place. Tell the person, and work in a folder that holds its own .git.` };
    }
    const head = await git(folder, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    if (head.ok && head.out !== '') return { ok: true, folder, changes: [] };
    const branchRef = await git(folder, ['symbolic-ref', 'HEAD']);
    if (!branchRef.ok || !branchRef.out.startsWith('refs/heads/')) {
      return { ok: false, refusal: `${folder} is not on a branch, and its repository has no commits. Ask the person to check out a branch and make a first commit, then call open_folder again.` };
    }
    const branch = branchRef.out.slice('refs/heads/'.length);
    const remotes = await git(folder, ['remote']);
    if (!remotes.ok || remotes.out !== '') {
      const fetched = await git(folder, ['for-each-ref', '--count=1', '--format=%(refname)', 'refs/remotes']);
      if (fetched.ok && fetched.out === '') {
        return {
          ok: false,
          refusal:
            `${folder} has a remote but no commit of its own, and nothing has been fetched from the remote, so Onlook won't make a first commit there: ` +
            "it would either clash with the remote's history or be published as the repository's first commit on the next push. " +
            'If the remote has history, ask the person to fetch from it and check out a branch; if it is empty, ask them to make the first commit themselves, or to ask you to make it. Then call open_folder again.',
        };
      }
      return {
        ok: false,
        refusal:
          `${folder} has a remote with history but no commit of its own yet, and a first commit from Onlook would not share that history. ` +
          'Ask the person to fetch from the remote and check out a branch, then call open_folder again.',
      };
    }
    const others = await git(folder, ['for-each-ref', '--count=1', '--format=%(refname)']);
    if (!others.ok || others.out !== '') {
      return {
        ok: false,
        refusal: `${folder} is on branch ${branch}, which has no commits yet, and the repository has other branches. Onlook won't make a commit there. Ask the person to commit on ${branch} or switch to a branch with commits, then call open_folder again.`,
      };
    }
    const started = await commitStart(folder, branchRef.out);
    if (!started.ok) return { ok: false, refusal: `Onlook could not make the first commit in ${folder}: ${started.err}. Ask the person to make one (git commit), then call open_folder again.` };
    return {
      ok: true,
      folder,
      changes: [`The repository had no commits, so Onlook made one empty commit ("${START_COMMIT_MESSAGE}", by Onlook) on branch ${branch}. The commit holds no files, and every file, staged or not, was left as it was.`],
    };
  }

  if (!top.ok && top.err.includes('dubious ownership')) {
    const repository = /dubious ownership in repository at '(.*)'$/m.exec(top.err)?.[1] ?? folder;
    return {
      ok: false,
      refusal:
        `Git refuses to work in ${folder} because another user owns the repository at ${repository}. Ask the person to take ownership of it, ` +
        `or to trust it with \`git config --global --add safe.directory ${repository}\`, then call open_folder again.`,
    };
  }
  const bare = await git(folder, ['rev-parse', '--is-bare-repository']);
  if (bare.ok && bare.out === 'true') {
    return { ok: false, refusal: `${folder} is a bare repository, with no working files to show. Call open_folder with a checkout of it.` };
  }

  if (!holdsNoFiles(folder)) {
    return {
      ok: false,
      refusal:
        `${folder} has files but is not a git repository, and Onlook needs one to show it. Ask the person whether Onlook may ` +
        'start a git repository there. With their yes, run `git init` in it and call open_folder again; Onlook then makes one empty commit and changes no file.',
    };
  }
  const initialized = await initializeRepository(folder);
  if (!initialized.ok) return { ok: false, refusal: `Onlook could not start a git repository in ${folder}: ${initialized.err}. Check that git works in a terminal, then try again.` };
  const started = await commitStart(folder, 'refs/heads/main');
  if (!started.ok) return { ok: false, refusal: `Onlook started a git repository in ${folder} (a .git folder) but could not make its first commit: ${started.err}.` };
  return {
    ok: true,
    folder,
    changes: [`The folder was empty, so Onlook started a git repository in it (a .git folder, branch main) and made one empty commit ("${START_COMMIT_MESSAGE}", by Onlook). No other file was added.`],
  };
}

const REFUSALS: Record<ProjectImportRefusalReason, (folder: string) => string> = {
  'not-a-repository': (folder) => `Git does not list ${folder} as a working copy of a repository. Call open_folder with the top folder of the repository.`,
  'repository-gone': (folder) => `${folder} is a git worktree whose repository was moved or deleted. Ask the person where the repository is now, and open that.`,
  'is-the-repository': (folder) => `${folder} keeps its git folder somewhere else, so Onlook won't open it in place. Tell the person, and work in a folder that holds its own .git.`,
  'inside-a-project': (folder) => `${folder} is inside another git repository. Call open_folder with that repository's top folder.`,
  'already-a-project': (folder) => `Onlook already shows ${folder} as a Project. Call open_project with it.`,
  busy: (folder) => `Onlook is making or removing a Project at ${folder} right now. Wait a few seconds and call open_folder again.`,
  'being-cleaned-up': (folder) => `${folder} is a leftover Onlook is deleting. Work in another folder.`,
  'fields-incomplete': (folder) => `Onlook could not read which branch ${folder} is on (HEAD may be detached). Check out a branch there, then call open_folder again.`,
  'runtime-unavailable': (folder) => `Onlook could not run git for ${folder}. Check that git works in a terminal, then try again.`,
};

export function refusalWords(reason: ProjectImportRefusalReason, folder: string): string {
  return REFUSALS[reason](folder);
}

export interface Served {
  url: string;
  frameId: string;
  made: boolean;
}

export type ServingFacts = { kind: 'in-place'; isPlain: boolean; served?: Served; chat?: boolean; runTools?: boolean } | { kind: 'onlook'; isStarter: boolean; runTools?: boolean };

export function servingWords(facts: ServingFacts): string[] {
  if (facts.kind === 'onlook') {
    return [
      facts.isStarter
        ? 'This Project is a folder Onlook made, not one shown in place. Onlook runs its server itself, so start no other; list_frames gives the url its Frames show.'
        : `This Project is a git worktree Onlook made from the person's repository, with a branch of its own, not a folder shown in place. The person starts its dev server with Start${facts.runTools === true ? ', and run_project_setup starts it from here' : ''}; list_frames gives the url its Frames show.`,
      "Onlook's own agent works in it too, through Project Chat, and its edits land on the same canvas.",
    ];
  }
  const serving =
    facts.served !== undefined
      ? `The folder has no package.json, so Onlook serves its files at ${facts.served.url} from outside the folder, and Frame ${facts.served.frameId} shows it` +
        `${facts.served.made ? '' : ' (it was already on the canvas)'}. The Frame shows a waiting page until index.html exists, then reloads on every save.`
      : facts.isPlain
        ? 'Onlook could not start its server for this folder. Run one yourself and show it with create_frame.'
        : `Onlook does not run this folder's app. Start its dev server yourself, in this folder, then ${facts.runTools === true ? 'tell Onlook its port with server_running, so it tracks it, and ' : ''}show it with create_frame by its url.`;
  const start =
    facts.served !== undefined
      ? "The person can stop Onlook's server for this folder with Stop on the canvas and start it again with Start."
      : 'There is no Start for the person to press: do what the work needs yourself.';
  return [serving, facts.chat === true ? `${start} The person may also ask Onlook's own agent to work here, in Project Chat.` : start];
}

export const PANELS_HIDDEN = "Onlook closed its side panels, so the person sees the canvas alone; they can open either one again from Onlook's top bar.";
