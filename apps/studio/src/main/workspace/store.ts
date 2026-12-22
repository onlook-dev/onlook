import { existsSync, readdirSync, statSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { app } from 'electron';
import {
  isInPlaceWorkspace,
  type DisplayNameSource,
  type HarnessId,
  type HeldOrigin,
  type ProjectSummary,
  type TabLinkTarget,
  type WorkspaceCreated,
  type WorkspaceOrigin,
  type WorkspaceSummary,
} from '@studio/events';
import { t } from '@studio/i18n';
import { canonicalPath, pathSpellings } from '../lib/canonical-path.js';
import { canWriteStateFile } from '../state/file.js';
import { defineDomain } from '../state/store.js';
import { repoIdentityDirName } from './naming.js';
import { heldBy } from './candidate.js';
import { chosenProjectsFolder } from './root.js';
import { reopenRemovedState } from './removed-state.js';
import { STARTER_SERVER_FILE } from '../starter/scaffold.js';
import { devSwitches } from '../env/dev-switches.js';
import { wslProject, wslWorktreePath, wslWorktreeRoot } from '../env/wsl.js';

const availability = new Map<string, boolean>();
let availabilityRun: { phase: 'idle' | 'refreshing'; version: number } = { phase: 'idle', version: 0 };

function invalidateAvailability(): void {
  availabilityRun = { phase: 'idle', version: availabilityRun.version + 1 };
}

function cachedExists(path: string): boolean {
  const cached = availability.get(path);
  if (cached !== undefined) return cached;
  const exists = existsSync(path);
  availability.set(path, exists);
  return exists;
}

export async function refreshWorkspaceAvailability(probe: (path: string) => Promise<boolean> = (path) => access(path).then(() => true, () => false)): Promise<boolean> {
  const run = { phase: 'refreshing' as const, version: availabilityRun.version + 1 };
  availabilityRun = run;
  const paths = new Set(Object.values(domain.read().workspaces).flatMap(record => [record.workspacePath, record.sourcePath, record.sourceRepoRoot]));
  let results: (readonly [string, boolean])[];
  try { results = await Promise.all([...paths].map(async path => [path, await probe(path)] as const)); }
  catch (error) { if (availabilityRun === run) invalidateAvailability(); throw error; }
  if (run !== availabilityRun) return false;
  availabilityRun = { phase: 'idle', version: run.version };
  let changed = false;
  for (const [path, exists] of results) {
    if (availability.get(path) !== exists) changed = true;
    availability.set(path, exists);
  }
  for (const path of availability.keys()) if (!paths.has(path)) availability.delete(path);
  return changed;
}

// Without this door an e2e run cuts real worktrees in the real user-data directory and leaves them there.
// Not behind `machine-check`: only that screen can choose a folder, and a build with it off must still find the projects a build with it on saved there (ONL-3111).
export function workspaceRoot(): string {
  const override = devSwitches.workspaceRoot;
  if (override) return resolve(override);
  return chosenProjectsFolder() ?? join(app.getPath('userData'), 'workspaces');
}

export function projectsFolderMayChange(): boolean {
  try { if (statSync(workspaceRoot()).isFile()) return true; } catch {}
  if (domain.degraded() || Object.keys(domain.read().workspaces).length > 0) return false;
  try { return readdirSync(workspaceRoot()).every((name) => name === 'workspaces.json' || name === `${IN_PLACE_PROJECTS_FILE}.json`); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
}

export function workspacePathFor(repoIdentity: string, workspaceName: string, source?: string): string {
  const project = wslProject(source);
  return project === undefined ? join(workspaceRoot(), repoIdentityDirName(repoIdentity), workspaceName) : wslWorktreePath(project, repoIdentityDirName(repoIdentity), workspaceName);
}

export function workspaceProcessRoot(worktree: string): string {
  const project = wslProject(worktree);
  return project === undefined ? workspaceRoot() : wslWorktreeRoot(project);
}

export interface ProjectRecord extends WorkspaceCreated {
  createdAt: string;
  lastOpenedAt: string;
  archivedAt?: string;
  /** Absent until the Project's agent first answers; then the Settings default no longer moves it (ONL-2914). */
  harness?: HarnessId;
  /** Present only on a Project GitHub import cloned; it names that Project in every notification (ONL-3182). */
  githubImport?: GithubImportRecord;
}

interface GithubImportRecord {
  repository: string;
  clonedAt: string;
  /** Set when the Project's landing was announced; one import announces it once, across relaunches (ONL-3182). */
  announcedAt?: string;
}

interface RegistryState {
  workspaces: Record<string, ProjectRecord>;
  archivedRepos: Record<string, string>;
  workspaceNames: Record<string, string>;
  explicitWorkspaceNames?: Record<string, true>;
  workspaceOrder: string[];
  /** Optional so the file version did not move (ONL-2182). */
  appChoices?: Record<string, string>;
}

const sharedFile = defineDomain<RegistryState>({
  name: 'workspaces',
  version: 4,
  fallback: () => ({ workspaces: {}, archivedRepos: {}, workspaceNames: {}, workspaceOrder: [] }),
  readCurrent: (data) => {
    const saved = data as Partial<RegistryState> | null | undefined;
    return {
      ...saved,
      workspaces: saved?.workspaces ?? {},
      archivedRepos: saved?.archivedRepos ?? {},
      workspaceNames: saved?.workspaceNames ?? {},
      workspaceOrder: saved?.workspaceOrder ?? [],
    };
  },
  // Under the workspace root, not the state root: one `rm` takes the worktrees and the record of them together.
  root: workspaceRoot,
  migrate: (data, from) => {
    if (from === 3) {
      // `?? {}` on every arm: a malformed envelope written back without its maps throws on every later read.
      const previous = (data ?? {}) as Partial<Omit<RegistryState, 'workspaceOrder'>>;
      return {
        workspaces: previous.workspaces ?? {},
        archivedRepos: previous.archivedRepos ?? {},
        workspaceNames: previous.workspaceNames ?? {},
        workspaceOrder: [],
      };
    }
    if (from === 2) {
      const previous = (data ?? {}) as Partial<Omit<RegistryState, 'workspaceNames'>>;
      return {
        workspaces: previous.workspaces ?? {},
        archivedRepos: previous.archivedRepos ?? {},
        workspaceNames: {},
        workspaceOrder: [],
      };
    }
    if (from !== 0 && from !== 1) throw new Error(`no migration from version ${String(from)}`);
    const now = new Date().toISOString();
    const source =
      from === 0
        ? ((data ?? {}) as Record<string, WorkspaceCreated>)
        : (((data as { workspaces?: Record<string, ProjectRecord> } | null)?.workspaces ??
            {}) as Record<string, ProjectRecord>);

    const workspaces: Record<string, ProjectRecord> = {};
    for (const [path, workspace] of Object.entries(source)) {
      // Skipped, not thrown: the old file is a returning user's whole projects view.
      if (typeof workspace?.workspacePath !== 'string') continue;
      const record: ProjectRecord = {
        ...workspace,
        createdAt: (workspace as ProjectRecord).createdAt ?? now,
        lastOpenedAt: (workspace as ProjectRecord).lastOpenedAt ?? now,
      };
      // An identity starting with `/` is a local-path remote, whose stored name was read off orchestrator plumbing.
      if (record.repoIdentity.startsWith('/') && record.sourceRepoRoot) {
        record.sourceRepoName = basename(record.sourceRepoRoot);
      }
      workspaces[path] = record;
    }
    return { workspaces, archivedRepos: {}, workspaceNames: {}, workspaceOrder: [] };
  },
});

interface InPlaceState {
  workspaces: Record<string, ProjectRecord>;
}

const IN_PLACE_PROJECTS_FILE = 'in-place-projects';

/** Apart from `workspaces.json`, which builds before ONL-3462 read: they would treat a person's own folder as Onlook's to delete. */
const IN_PLACE_PROJECTS_VERSION = 1;

const inPlaceFile = defineDomain<InPlaceState>({
  name: IN_PLACE_PROJECTS_FILE,
  version: IN_PLACE_PROJECTS_VERSION,
  fallback: () => ({ workspaces: {} }),
  root: workspaceRoot,
});

function rereadInPlaceAfterFailure(): void {
  if (inPlaceFile.degraded()) void inPlaceFile.reset();
}

export function inPlaceProjectsState(): 'ok' | 'unreadable' | 'newer' {
  rereadInPlaceAfterFailure();
  if (inPlaceFile.degraded()) return 'unreadable';
  try {
    return canWriteStateFile(join(workspaceRoot(), `${IN_PLACE_PROJECTS_FILE}.json`), IN_PLACE_PROJECTS_VERSION) ? 'ok' : 'newer';
  } catch {
    return 'unreadable';
  }
}

function sameRecords(a: Record<string, ProjectRecord>, b: Record<string, ProjectRecord>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

let merged: { shared: RegistryState; inPlace: InPlaceState; value: RegistryState } | undefined;

const domain = {
  read(): RegistryState {
    const shared = sharedFile.read();
    const inPlace = inPlaceFile.read();
    if (merged?.shared === shared && merged.inPlace === inPlace) return merged.value;
    const value = { ...shared, workspaces: { ...shared.workspaces, ...inPlace.workspaces } };
    merged = { shared, inPlace, value };
    return value;
  },
  update(fn: (current: RegistryState) => RegistryState): void {
    rereadInPlaceAfterFailure();
    const next = fn(domain.read());
    const sharedRecords: Record<string, ProjectRecord> = {};
    const inPlaceRecords: Record<string, ProjectRecord> = {};
    for (const [key, record] of Object.entries(next.workspaces)) {
      if (isInPlaceWorkspace(record)) inPlaceRecords[key] = record;
      else sharedRecords[key] = record;
    }
    const shared = sharedFile.read();
    const sharedNext: RegistryState = { ...next, workspaces: sharedRecords };
    const keys = new Set([...Object.keys(shared), ...Object.keys(sharedNext)] as (keyof RegistryState)[]);
    const sharedChanged = [...keys].some((key) => key === 'workspaces' ? !sameRecords(shared.workspaces, sharedRecords) : shared[key] !== sharedNext[key]);
    if (!sameRecords(inPlaceFile.read().workspaces, inPlaceRecords)) {
      try {
        inPlaceFile.write({ workspaces: inPlaceRecords });
      } catch (error) {
        // A failed write leaves its value in the cache, and the next write would save it over the file (ONL-3462).
        void inPlaceFile.reset();
        throw error;
      }
    }
    if (sharedChanged) sharedFile.write(sharedNext);
  },
  degraded(): boolean {
    return sharedFile.degraded() || inPlaceFile.degraded();
  },
  async reset(): Promise<void> {
    merged = undefined;
    await Promise.all([sharedFile.reset(), inPlaceFile.reset()]);
  },
};

// The key the session guard looks a project up by; `main/canvas/registry.ts` keys the same way.
export const normalizePath = canonicalPath;

// The timestamps are optional so a recovered record keeps its own dates without a second way into the registry (ONL-2522).
export function rememberProject(
  workspace: WorkspaceCreated & Partial<Pick<ProjectRecord, 'createdAt' | 'lastOpenedAt'>>,
  mode: 'replace' | 'insert' = 'replace',
): boolean {
  invalidateAvailability();
  for (const path of [workspace.workspacePath, workspace.sourcePath, workspace.sourceRepoRoot]) availability.delete(path);
  let isNew = false;
  const alreadyRegistered = Symbol('already-registered');
  const now = new Date().toISOString();
  try {
    domain.update((state) => {
      isNew = locate(state.workspaces, workspace.workspacePath) === undefined;
      if (mode === 'insert' && !isNew) throw alreadyRegistered;
      return {
        ...state,
        workspaces: {
          ...state.workspaces,
          [normalizePath(workspace.workspacePath)]: {
            ...workspace,
            createdAt: workspace.createdAt ?? now,
            lastOpenedAt: workspace.lastOpenedAt ?? now,
          },
        },
      };
    });
  } catch (error) {
    if (error === alreadyRegistered) return false;
    throw error;
  }
  if (isNew) reopenRemovedState(pathSpellings(workspace.workspacePath));
  return true;
}

// Absent means imported; `origin` is optional so the file version did not move.
export function workspaceOrigin(record: Pick<WorkspaceCreated, 'origin'>): WorkspaceOrigin {
  return record.origin ?? 'imported';
}

// The session guard's oracle.
export function projectShownInPlace(path: string): boolean {
  const record = knownProject(path);
  return record !== undefined && isInPlaceWorkspace(record);
}

export function knownProject(path: string): ProjectRecord | undefined {
  const workspaces = domain.read().workspaces;
  return workspaces[normalizePath(path)] ?? (wslProject(path) === undefined ? undefined : locate(workspaces, path)?.record);
}

/** A folder shown in place with no app of its own to run: Onlook serves its files from outside it (ONL-3462). */
export function servesPlainFolder(path: string): boolean {
  const project = knownProject(path);
  return project !== undefined && isInPlaceWorkspace(project) && !existsSync(join(path, 'package.json')) && !existsSync(join(path, STARTER_SERVER_FILE));
}

/** Made with no repository: blank with no git, a folder shown in place that had none, or a copy of either. Git may have been started there since. */
export function madeWithoutHistory(record: ProjectRecord): boolean {
  return record.history === 'none' && (workspaceHeldOrigin(record) === 'blank' || isInPlaceWorkspace(record) || workspaceOrigin(record) === 'duplicate');
}

/** A copy Onlook made of a folder with no repository: its own folder in the projects folder, with no repository Onlook holds behind it. */
export function isCopyWithoutHistory(record: ProjectRecord): boolean {
  return record.history === 'none' && !isInPlaceWorkspace(record) && workspaceHeldOrigin(record) === undefined;
}

export function projectHasNoHistory(path: string): boolean {
  const project = knownProject(path);
  return project !== undefined && madeWithoutHistory(project) && !existsSync(join(path, '.git'));
}

// `canonicalPath` falls back to a lexical resolve once the directory is gone, which on macOS is a second key for one project; the stored path is the fallback (ONL-2315).
function locate(
  workspaces: Record<string, ProjectRecord>,
  workspacePath: string,
): { key: string; record: ProjectRecord } | undefined {
  const key = normalizePath(workspacePath);
  const direct = workspaces[key];
  if (direct) return { key, record: direct };
  const target = resolve(workspacePath);
  for (const [held, record] of Object.entries(workspaces)) {
    if (wslProject(workspacePath) !== undefined && normalizePath(record.workspacePath) === key) return { key: held, record };
    if (resolve(record.workspacePath) === target) return { key: held, record };
  }
  return undefined;
}

/** Answers for a project whose directory has already gone, which `knownProject` cannot (ONL-2315). */
export function registeredProject(workspacePath: string): ProjectRecord | undefined {
  return locate(domain.read().workspaces, workspacePath)?.record;
}

export function registeredProjectKey(workspacePath: string): string | undefined {
  return locate(domain.read().workspaces, workspacePath)?.key;
}

/** Each Project's path as the registry keys it, resolved when it was saved, so reading it never waits on a disk (ONL-3670). */
export function projectRoots(): { root: string; workspacePath: string }[] {
  return Object.entries(domain.read().workspaces)
    .filter(([, record]) => record.internal !== 'artifacts')
    .map(([root, { workspacePath }]) => ({ root, workspacePath }));
}

export function projectCount(): number {
  return Object.values(domain.read().workspaces).filter((record) => record.internal !== 'artifacts').length;
}

export function projectsOfRepo(repoIdentity: string): ProjectRecord[] {
  return forRepo(repoIdentity);
}

// The group's archived flag, name and order slot leave with its last project: a re-import would otherwise land in a collapsed disclosure the user never archived (ONL-2315).
export function forgetProject(workspacePath: string): void {
  domain.update((state) => {
    const found = locate(state.workspaces, workspacePath);
    if (!found) return state;
    const workspaces = { ...state.workspaces };
    delete workspaces[found.key];
    const { repoIdentity } = found.record;
    if (Object.values(workspaces).some((record) => record.repoIdentity === repoIdentity)) {
      return { ...state, workspaces };
    }
    const archivedRepos = { ...state.archivedRepos };
    const workspaceNames = { ...state.workspaceNames };
    const explicitWorkspaceNames = { ...state.explicitWorkspaceNames };
    const appChoices = { ...state.appChoices };
    delete archivedRepos[repoIdentity];
    delete workspaceNames[repoIdentity];
    delete explicitWorkspaceNames[repoIdentity];
    // The app chosen for a group that no longer exists would pre-fill the question on a re-import of the same repository (ONL-2523).
    delete appChoices[repoIdentity];
    return {
      ...state,
      workspaces,
      archivedRepos,
      workspaceNames,
      explicitWorkspaceNames,
      appChoices,
      workspaceOrder: state.workspaceOrder.filter((id) => id !== repoIdentity),
    };
  });
}

// Not a held project's `sourcePath`: a copied one's is the user's folder, and planning that again is the `already-copied` refusal (ONL-2442).
// An import whose folder the user moved answers its repository root instead: the gone path plans as a fresh copy and fails in the copy (ONL-2480).
export function newProjectSource(record: Pick<WorkspaceCreated, 'origin' | 'sourcePath' | 'sourceRepoRoot'>): string {
  if (workspaceOrigin(record) !== 'imported') return record.sourceRepoRoot;
  return existsSync(record.sourcePath) ? record.sourcePath : record.sourceRepoRoot;
}

export function workspaceHeldOrigin(record: WorkspaceCreated): HeldOrigin | undefined {
  const identityDir = dirname(workspacePathFor(record.repoIdentity, record.workspaceName, record.sourcePath));
  const classified = heldBy(basename(identityDir));
  if (classified === undefined || classified.repoIdentity !== record.repoIdentity) return undefined;
  const origin = workspaceOrigin(record);
  const heldOrigin = origin === 'duplicate'
    ? record.heldOrigin ?? classified.origin
    : origin === 'blank' || origin === 'copied' ? origin : undefined;
  if (heldOrigin !== classified.origin) return undefined;
  const canonicalBucket = normalizePath(identityDir);
  if (wslProject(record.sourcePath) === undefined && canonicalBucket !== join(normalizePath(workspaceRoot()), basename(identityDir))) return undefined;
  const source = existsSync(record.sourceRepoRoot)
    ? normalizePath(record.sourceRepoRoot)
    : join(normalizePath(dirname(record.sourceRepoRoot)), basename(record.sourceRepoRoot));
  const worktree = existsSync(record.workspacePath)
    ? normalizePath(record.workspacePath)
    : join(normalizePath(dirname(record.workspacePath)), basename(record.workspacePath));
  if (source !== join(canonicalBucket, 'source')) return undefined;
  if (worktree !== join(canonicalBucket, record.workspaceName)) return undefined;
  if (record.workspaceName === 'source') return undefined;
  return heldOrigin;
}

export function heldWorkspaceAt(repoRoot: string): (ProjectRecord & { heldOrigin: HeldOrigin }) | undefined {
  const key = normalizePath(repoRoot);
  for (const record of Object.values(domain.read().workspaces)) {
    if (normalizePath(record.sourceRepoRoot) !== key) continue;
    const heldOrigin = workspaceHeldOrigin(record);
    if (heldOrigin !== undefined) return { ...record, heldOrigin };
  }
  return undefined;
}

// An unknown path is ignored: a record minted here is a second way into the registry the isolation guard trusts.
export function touchProject(path: string): void {
  const key = normalizePath(path);
  const existing = domain.read().workspaces[key];
  if (!existing) return;
  const opened = { ...existing, lastOpenedAt: new Date().toISOString() };
  domain.update((state) => ({ ...state, workspaces: { ...state.workspaces, [key]: opened } }));
}

// An unknown path is ignored, as in `touchProject`.
export function setProjectHarness(path: string, harness: HarnessId): void {
  const key = normalizePath(path);
  if (domain.read().workspaces[key]?.harness === harness) return;
  domain.update((state) => {
    const existing = state.workspaces[key];
    if (!existing) return state;
    return { ...state, workspaces: { ...state.workspaces, [key]: { ...existing, harness } } };
  });
}

// An unknown path is ignored, as in `touchProject`.
export function rememberGithubImport(path: string, repository: string, clonedAt = new Date().toISOString()): void {
  update(path, (record) => ({ ...record, githubImport: { repository, clonedAt } }));
}

/** A clone's landing waits to be announced while its claim is unannounced and `windowMs` young. */
export function githubLandingPending(path: string, windowMs: number, now = Date.now()): boolean {
  const claim = registeredProject(path)?.githubImport;
  return claim !== undefined && claim.announcedAt === undefined && now - Date.parse(claim.clonedAt) <= windowMs;
}

export function takeGithubLanding(path: string, now = Date.now()): void {
  update(path, (record) => record.githubImport === undefined
    ? record
    : { ...record, githubImport: { ...record.githubImport, announcedAt: new Date(now).toISOString() } });
}

function update(path: string, change: (record: ProjectRecord) => ProjectRecord): void {
  domain.update((state) => {
    const found = locate(state.workspaces, path);
    if (!found) return state;
    return { ...state, workspaces: { ...state.workspaces, [found.key]: change(found.record) } };
  });
}

// Path breaks a `createdAt` tie: the v0/v1 migration stamps one timestamp across every record it carries (ONL-2480).
export function byFounding(a: ProjectRecord, b: ProjectRecord): number {
  return a.createdAt.localeCompare(b.createdAt) || a.workspacePath.localeCompare(b.workspacePath);
}

function byRecency(records: readonly ProjectRecord[]): ProjectRecord[] {
  return [...records].sort((a, b) => b.lastOpenedAt.localeCompare(a.lastOpenedAt));
}

function forRepo(repoIdentity: string): ProjectRecord[] {
  return Object.values(domain.read().workspaces).filter((r) => r.repoIdentity === repoIdentity);
}

// Injected, never imported: `main/canvas` reaches this module for the workspace root, so importing it back is a cycle.
let thumbnailFor: ((workspacePath: string) => string | undefined) | undefined;

export function setProjectThumbnailProvider(
  provider: ((workspacePath: string) => string | undefined) | undefined,
): void {
  thumbnailFor = provider;
}

function toProjectSummary(record: ProjectRecord, groupName: string): ProjectSummary {
  const derived =
    workspaceOrigin(record) === 'blank' || isInPlaceWorkspace(record)
      ? record.workspaceName
      : t('project.card.name', { repo: groupName, copy: record.workspaceName });
  // From the provider's own memory, not a stat: this recomputes for every project on every broadcast.
  const previewUrl = thumbnailFor?.(record.workspacePath);
  return {
    ...(previewUrl === undefined ? {} : { previewUrl }),
    workspacePath: record.workspacePath,
    name: record.displayName ?? derived,
    editableName: record.displayName ?? record.workspaceName,
    ...(record.displayName === undefined ? {} : { displayName: record.displayName }),
    branchName: record.branchName,
    repoIdentity: record.repoIdentity,
    lastOpenedAt: record.lastOpenedAt,
    createdAt: record.createdAt,
    // A gone directory stays listed.
    missing: !cachedExists(record.workspacePath),
    archived: record.archivedAt !== undefined,
  };
}

export function listWorkspaces(): WorkspaceSummary[] {
  const sourceFor = (record: ProjectRecord): string => workspaceOrigin(record) === 'imported' && cachedExists(record.sourcePath) ? record.sourcePath : record.sourceRepoRoot;
  const state = domain.read();
  const byRepo = new Map<string, ProjectRecord[]>();
  for (const record of Object.values(state.workspaces)) {
    if (record.internal === 'artifacts') continue;
    const group = byRepo.get(record.repoIdentity);
    if (group) group.push(record);
    else byRepo.set(record.repoIdentity, [record]);
  }

  const summaries: (WorkspaceSummary & { addedAt: string })[] = [];
  const defaultDrafts: { record: ProjectRecord; summary: WorkspaceSummary; named: boolean }[] = [];
  const occupied = new Set<string>();
  for (const [repoIdentity, records] of byRepo) {
    const newestFirst = byRecency(records);
    const newest = newestFirst[0];
    if (!newest) continue;
    // The founding project answers, so opening or archiving a sibling cannot move where the next one is cut from (ONL-2480).
    // The oldest whose source is still reachable, because nothing ever removes a record and a gone folder would answer forever.
    const ordered = [...records].sort(byFounding);
    const first = ordered[0] ?? newest;
    const founding = ordered.find((record) => cachedExists(sourceFor(record))) ?? newest;
    // From the folder, not `sourceRepoName`, which can predate the local-origin repair.
    const savedName = state.workspaceNames[repoIdentity];
    const draftDefault = (first.origin === 'blank' || first.heldOrigin === 'blank') &&
      savedName === first.sourceRepoName && state.explicitWorkspaceNames?.[repoIdentity] !== true;
    const projectName = draftDefault && records.length === 1 && newest.origin === 'blank' ? newest.displayName : undefined;
    const name = projectName ?? savedName ??
      (newest.sourceRepoRoot ? basename(newest.sourceRepoRoot) : newest.sourceRepoName);
    const summary = {
      repoIdentity,
      name,
      sourcePath: sourceFor(founding),
      lastOpenedAt: newest.lastOpenedAt,
      archived: state.archivedRepos[repoIdentity] !== undefined,
      addedAt: first.createdAt,
      projects: newestFirst.map((r) => toProjectSummary(r, name)),
    };
    summaries.push(summary);
    if (draftDefault) defaultDrafts.push({ record: first, summary, named: projectName !== undefined });
    else occupied.add(name);
  }

  const nextOrdinal = new Map<string, number>();
  defaultDrafts.sort((left, right) => Number(right.named) - Number(left.named) || byFounding(left.record, right.record));
  const collisions = defaultDrafts.filter(({ summary }) => {
    if (occupied.has(summary.name)) return true;
    occupied.add(summary.name);
    return false;
  });
  for (const { summary } of collisions) {
    const base = summary.name;
    let ordinal = nextOrdinal.get(base) ?? 2;
    while (occupied.has(summary.name)) {
      summary.name = `${base} ${String(ordinal)}`;
      ordinal += 1;
    }
    nextOrdinal.set(base, ordinal);
    occupied.add(summary.name);
  }

  // Added order under the user's drag order, not recency.
  const rank = new Map(state.workspaceOrder.map((id, i) => [id, i]));
  const place = (id: string): number => rank.get(id) ?? Number.MAX_SAFE_INTEGER;
  return summaries
    .sort((a, b) => place(a.repoIdentity) - place(b.repoIdentity) || a.addedAt.localeCompare(b.addedAt))
    .map(({ addedAt: _addedAt, ...summary }) => summary);
}

export function reorderWorkspaces(order: string[]): void {
  domain.update((state) => ({ ...state, workspaceOrder: [...order] }));
}

// No sibling fallback: the card names one worktree, and another puts the wrong branch on the canvas.
export function projectAt(
  workspacePath: string,
):
  | { ok: true; workspace: ProjectRecord }
  | { ok: false; reason: 'unknown-project' | 'workspace-missing' } {
  const record = locate(domain.read().workspaces, workspacePath)?.record;
  if (!record || record.internal === 'artifacts') return { ok: false, reason: 'unknown-project' };
  if (!existsSync(record.workspacePath)) return { ok: false, reason: 'workspace-missing' };
  return { ok: true, workspace: record };
}

/** The agent links only Projects Onlook made, so one at its own made path comes before a folder elsewhere with the same name (ONL-3670). */
export function projectForLink(target: TabLinkTarget): string | undefined {
  const named = byRecency(forRepo(target.repoIdentity)).filter((record) =>
    record.workspaceName === target.workspaceName && record.internal !== 'artifacts');
  const made = named.find((record) =>
    normalizePath(record.workspacePath) === normalizePath(workspacePathFor(record.repoIdentity, record.workspaceName, record.sourcePath)));
  return (made ?? named[0])?.workspacePath;
}

// Legacy resolution for locations stored before projects were addressable by path; `projectAt` is the current one.
export function resolveProject(
  repoIdentity: string,
):
  | { ok: true; workspace: ProjectRecord }
  | { ok: false; reason: 'unknown-project' | 'workspace-missing' } {
  const records = forRepo(repoIdentity).filter((record) => record.internal !== 'artifacts');
  if (records.length === 0) return { ok: false, reason: 'unknown-project' };

  const live = byRecency(records).find((r) => existsSync(r.workspacePath));
  if (!live) return { ok: false, reason: 'workspace-missing' };
  return { ok: true, workspace: live };
}

export function setProjectArchived(workspacePath: string, archived: boolean): void {
  const key = normalizePath(workspacePath);
  domain.update((state) => {
    const existing = state.workspaces[key];
    if (!existing) return state;
    const next: ProjectRecord = { ...existing };
    if (archived) next.archivedAt = new Date().toISOString();
    else delete next.archivedAt;
    return { ...state, workspaces: { ...state.workspaces, [key]: next } };
  });
}

// Presentation only: `workspaceName` keeps the folder, briefing and telemetry jobs, and no git is written.
/** False when no record took the name: a blank name, or no record under this path's key. */
export function renameProject(workspacePath: string, name: string, source: DisplayNameSource): boolean {
  const trimmed = name.trim();
  if (trimmed === '') return false;
  const key = normalizePath(workspacePath);
  let renamed = false;
  domain.update((state) => {
    const existing = state.workspaces[key];
    if (!existing) return state;
    renamed = true;
    return {
      ...state,
      workspaces: {
        ...state.workspaces,
        [key]: { ...existing, displayName: trimmed, displayNameSource: source },
      },
    };
  });
  return renamed;
}

// The record follows git; nothing here touches git (ONL-2181).
export function moveProjectBranch(workspacePath: string, branchName: string): void {
  const key = normalizePath(workspacePath);
  domain.update((state) => {
    const existing = state.workspaces[key];
    if (!existing || existing.branchName === branchName) return state;
    return { ...state, workspaces: { ...state.workspaces, [key]: { ...existing, branchName } } };
  });
}

export function renameWorkspace(repoIdentity: string, name: string): void {
  const trimmed = name.trim();
  if (trimmed === '') return;
  domain.update((state) => ({
    ...state,
    workspaceNames: { ...state.workspaceNames, [repoIdentity]: trimmed },
    explicitWorkspaceNames: { ...state.explicitWorkspaceNames, [repoIdentity]: true },
  }));
}

export function nameUnnamedWorkspace(repoIdentity: string, name: string): void {
  const trimmed = name.trim();
  if (trimmed === '') return;
  domain.update((state) =>
    state.workspaceNames[repoIdentity] === undefined
      ? { ...state, workspaceNames: { ...state.workspaceNames, [repoIdentity]: trimmed } }
      : state,
  );
}

export function appChoiceFor(repoIdentity: string): string | undefined {
  return domain.read().appChoices?.[repoIdentity];
}

// Written from the `server_running` report, not a parsed answer (ONL-2182).
export function rememberAppChoice(repoIdentity: string, relativePath: string): void {
  domain.update((state) => ({
    ...state,
    appChoices: { ...state.appChoices, [repoIdentity]: relativePath },
  }));
}

export function forgetAppChoice(repoIdentity: string): void {
  domain.update((state) => {
    if (state.appChoices?.[repoIdentity] === undefined) return state;
    const appChoices = { ...state.appChoices };
    delete appChoices[repoIdentity];
    return { ...state, appChoices };
  });
}

export function setWorkspaceArchived(repoIdentity: string, archived: boolean): void {
  domain.update((state) => {
    const archivedRepos = { ...state.archivedRepos };
    if (archived) archivedRepos[repoIdentity] = new Date().toISOString();
    else delete archivedRepos[repoIdentity];
    return { ...state, archivedRepos };
  });
}

export function resetWorkspaceCache(): void {
  invalidateAvailability();
  availability.clear();
  domain.reset();
}
