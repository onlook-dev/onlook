import { isInPlaceWorkspace, type ProjectImportRefusalReason, type WorkspaceCreated } from '@studio/events';
import { flagOn } from '../flags/index.js';
import { canonicalPath } from '../lib/canonical-path.js';
import type { OutsideAgentErrorReason } from '../telemetry/events.js';
import { atTabLimit, refusal, text, type ToolResult, type WhyNot } from './blank-projects.js';
import { expandHome, folderAsked, importRefusal, PANELS_HIDDEN, servingWords, type FolderChecked, type Served } from './folder.js';

export interface OpenFolderPorts {
  resolveProject(asked: string): string | undefined;
  hasWindow(): boolean;
  hasTab(cwd: string): boolean;
  isAtProjectLimit(): boolean;
  tabCapText(): string;
  inPlaceList(): 'ok' | 'unreadable' | 'newer';
  checkFolder(asked: string): Promise<FolderChecked>;
  register(folder: string, history?: 'none'): Promise<{ ok: true; workspacePath: string } | { ok: false; reason: ProjectImportRefusalReason }>;
  ensureOpen(cwd: string): Promise<{ ok: true } | ({ ok: false } & WhyNot)>;
  project(cwd: string): Pick<WorkspaceCreated, 'placement' | 'branchName' | 'history'> | undefined;
  /** Null once the Project's tab is in front; otherwise the sentence saying why it is not. */
  reveal(cwd: string): string | null;
  hidePanels(cwd: string): Promise<boolean>;
  servePlainFolder(cwd: string): Promise<Served | 'stopped' | undefined>;
  servesPlainFolder(cwd: string): boolean;
  isStarterServed(cwd: string): boolean;
  /** The other Projects of the same repository, for an agent on this Mac. */
  elsewhere(cwd: string): string | undefined;
}

export type OpenFolderReply = { text: string; isError: false; errorReason?: 'tab_limit' } | { text: string; isError: true; errorReason: OutsideAgentErrorReason };

const LIST_REFUSALS = {
  unreadable: "Onlook changed nothing: it could not read its list of folders shown in place, so it can't add this one. Tell the person; restarting Onlook may help.",
  newer: "Onlook changed nothing: its list of folders shown in place was saved by a newer version of Onlook, which this one can't add to. Tell the person to update Onlook.",
} as const;

const NO_REPOSITORY =
  'The folder has no git repository, and Onlook started none: your edits land in its files with no history to undo them from. ' +
  "Onlook's publishing and pull requests need a repository; start one only if the person asks.";

type CheckedFolder = Extract<FolderChecked, { ok: true }>;
type Target = { kind: 'project'; cwd: string } | { kind: 'folder'; checked: CheckedFolder } | { kind: 'refused'; refusal: string; errorReason: OutsideAgentErrorReason };

/** A worktree or repository inside a Project is one of its own; anything else there, such as a subfolder, a submodule or a folder with no repository, opens that Project. */
async function targetOf(asked: string, ports: OpenFolderPorts): Promise<Target> {
  const holder = ports.resolveProject(asked);
  if (holder !== undefined && canonicalPath(asked) === canonicalPath(holder)) return { kind: 'project', cwd: holder };
  const checked = await ports.checkFolder(asked);
  if (holder !== undefined && (!checked.ok || checked.start !== undefined || checked.history === 'none' || checked.folder === canonicalPath(holder))) return { kind: 'project', cwd: holder };
  if (!checked.ok) return { kind: 'refused', refusal: checked.refusal, errorReason: checked.errorReason };
  return ports.project(checked.folder) === undefined ? { kind: 'folder', checked } : { kind: 'project', cwd: checked.folder };
}

export async function openFolder(named: string, ports: OpenFolderPorts, options: { hidePanels?: boolean; runTools?: boolean } = {}): Promise<OpenFolderReply> {
  const asked = expandHome(named);
  const refuse = (errorReason: OutsideAgentErrorReason, text: string): OpenFolderReply => ({ text, isError: true, errorReason });
  if (!ports.hasWindow()) return refuse('no_window', 'Onlook has no window.');
  const target = await targetOf(asked, ports);
  if (target.kind === 'refused') return refuse(target.errorReason, target.refusal);
  const list = target.kind === 'folder' ? ports.inPlaceList() : 'ok';
  if (list !== 'ok') return refuse('project_list_unreadable', LIST_REFUSALS[list]);
  if ((target.kind === 'folder' || !ports.hasTab(target.cwd)) && ports.isAtProjectLimit()) {
    return { text: `Onlook changed nothing: the folder opens in a tab of its own. ${ports.tabCapText()}`, isError: false, errorReason: 'tab_limit' };
  }
  const lines: string[] = [];
  let cwd: string;
  if (target.kind === 'folder') {
    const { folder, start, history } = target.checked;
    const started = await start?.();
    if (started?.ok === false) return refuse(started.errorReason, started.refusal);
    const registered = await ports.register(folder, history);
    if (!registered.ok) {
      const { refusal, errorReason } = importRefusal(registered.reason, folder);
      return refuse(errorReason, [...(started === undefined ? [] : [started.change]), refusal].join(' '));
    }
    cwd = registered.workspacePath;
    lines.push(`Onlook now shows ${cwd} as a Project, in place: no copy, no new branch.`);
    if (canonicalPath(asked) !== folder) lines.push(`${asked} is inside ${cwd}, so Onlook opened ${cwd}. Use ${cwd} as the project argument.`);
    lines.push(started === undefined ? 'Onlook changed nothing in the folder.' : `What Onlook changed in the folder: ${started.change}`);
    if (history === 'none') lines.push(NO_REPOSITORY);
  } else {
    cwd = target.cwd;
    lines.push(
      canonicalPath(asked) === canonicalPath(cwd)
        ? `Onlook already shows ${cwd} as a Project.`
        : `${asked} is inside the Project at ${cwd}, so Onlook opened that Project. Use ${cwd} as the project argument.`,
    );
  }
  const open = await ports.ensureOpen(cwd);
  if (!open.ok) return refuse(open.errorReason, [...lines, open.reason].join('\n'));
  const record = ports.project(cwd);
  if (record === undefined) return refuse('unknown_project', [...lines, 'Onlook has no Project at that path.'].join('\n'));
  if (isInPlaceWorkspace(record) && record.branchName === '' && record.history !== 'none') {
    const state = target.kind === 'folder' ? 'is not on a branch. A' : "was not on a branch when Onlook first opened it. If it still isn't, a";
    lines.push(`${cwd} ${state} commit made there belongs to no branch and can be lost if the folder is removed, so make a branch there before you commit work to keep.`);
  }
  const held = ports.reveal(cwd);
  if (held !== null) lines.push(held);
  if (options.hidePanels === true && (await ports.hidePanels(cwd))) lines.push(PANELS_HIDDEN);
  if (isInPlaceWorkspace(record)) {
    const isPlain = ports.servesPlainFolder(cwd);
    const part = isPlain && folderAsked(asked) !== canonicalPath(cwd) ? { asked, project: cwd } : undefined;
    const served = part === undefined ? await ports.servePlainFolder(cwd) : undefined;
    lines.push(...servingWords({ kind: 'in-place', isPlain, ...(part === undefined ? {} : { part }), chat: flagOn('in-place-chat'), runTools: options.runTools === true, ...(served === undefined ? {} : { served }) }));
  } else {
    lines.push(...servingWords({ kind: 'onlook', isStarter: ports.isStarterServed(cwd), runTools: options.runTools === true }));
  }
  const elsewhere = ports.elsewhere(cwd);
  if (elsewhere !== undefined) lines.push(elsewhere);
  return { text: lines.join('\n'), isError: false };
}

export function openFolderAnswer(reply: OpenFolderReply): ToolResult {
  if (reply.isError) return refusal(reply.text, reply.errorReason);
  return reply.errorReason === 'tab_limit' ? atTabLimit(reply.text) : text(reply.text);
}
