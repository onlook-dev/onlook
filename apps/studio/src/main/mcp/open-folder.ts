import { isInPlaceWorkspace, type ProjectImportRefusalReason, type WorkspaceCreated } from '@studio/events';
import { flagOn } from '../flags/index.js';
import { canonicalPath } from '../lib/canonical-path.js';
import { PANELS_HIDDEN, refusalWords, servingWords, type FolderPrepared, type Served } from './folder.js';

export interface OpenFolderPorts {
  resolveProject(asked: string): string | undefined;
  hasWindow(): boolean;
  hasTab(cwd: string): boolean;
  isAtProjectLimit(): boolean;
  tabCapText(): string;
  inPlaceList(): 'ok' | 'unreadable' | 'newer';
  prepareFolder(asked: string): Promise<FolderPrepared>;
  register(folder: string): Promise<{ ok: true; workspacePath: string } | { ok: false; reason: ProjectImportRefusalReason }>;
  ensureOpen(cwd: string): Promise<{ ok: true } | { ok: false; reason: string }>;
  project(cwd: string): Pick<WorkspaceCreated, 'placement'> | undefined;
  /** Null once the Project's tab is in front; otherwise the sentence saying why it is not. */
  reveal(cwd: string): string | null;
  hidePanels(cwd: string): Promise<boolean>;
  servePlainFolder(cwd: string): Promise<Served | undefined>;
  servesPlainFolder(cwd: string): boolean;
  isStarterServed(cwd: string): boolean;
  /** The other Projects of the same repository, for an agent on this Mac. */
  elsewhere(cwd: string): string | undefined;
}

export interface OpenFolderReply {
  text: string;
  isError: boolean;
}

const LIST_REFUSALS = {
  unreadable: "Onlook changed nothing: it could not read its list of folders shown in place, so it can't add this one. Tell the person; restarting Onlook may help.",
  newer: "Onlook changed nothing: its list of folders shown in place was saved by a newer version of Onlook, which this one can't add to. Tell the person to update Onlook.",
} as const;

export async function openFolder(asked: string, ports: OpenFolderPorts, options: { hidePanels?: boolean; runTools?: boolean } = {}): Promise<OpenFolderReply> {
  const refuse = (text: string): OpenFolderReply => ({ text, isError: true });
  let cwd = ports.resolveProject(asked);
  if (!ports.hasWindow()) return refuse('Onlook has no window.');
  if ((cwd === undefined || !ports.hasTab(cwd)) && ports.isAtProjectLimit()) {
    return refuse(`Onlook changed nothing: the folder opens in a tab of its own. ${ports.tabCapText()}`);
  }
  const lines: string[] = [];
  if (cwd === undefined) {
    const list = ports.inPlaceList();
    if (list !== 'ok') return refuse(LIST_REFUSALS[list]);
    const prepared = await ports.prepareFolder(asked);
    if (!prepared.ok) return refuse(prepared.refusal);
    const registered = await ports.register(prepared.folder);
    if (!registered.ok) return refuse([...prepared.changes, refusalWords(registered.reason, prepared.folder)].join(' '));
    cwd = registered.workspacePath;
    lines.push(`Onlook now shows ${cwd} as a Project, in place: no copy, no new branch.`);
    lines.push(prepared.changes.length === 0 ? 'Onlook changed nothing in the folder.' : `What Onlook changed in the folder: ${prepared.changes.join(' ')}`);
  } else if (canonicalPath(asked) !== canonicalPath(cwd)) {
    lines.push(`${asked} is inside the Project at ${cwd}, so Onlook opened that Project. Use ${cwd} as the project argument.`);
  } else {
    lines.push(`Onlook already shows ${cwd} as a Project.`);
  }
  const open = await ports.ensureOpen(cwd);
  if (!open.ok) return refuse([...lines, open.reason].join('\n'));
  const record = ports.project(cwd);
  if (record === undefined) return refuse([...lines, 'Onlook has no Project at that path.'].join('\n'));
  const held = ports.reveal(cwd);
  if (held !== null) lines.push(held);
  if (options.hidePanels === true && (await ports.hidePanels(cwd))) lines.push(PANELS_HIDDEN);
  if (isInPlaceWorkspace(record)) {
    const served = await ports.servePlainFolder(cwd);
    lines.push(...servingWords({ kind: 'in-place', isPlain: ports.servesPlainFolder(cwd), chat: flagOn('in-place-chat'), runTools: options.runTools === true, ...(served === undefined ? {} : { served }) }));
  } else {
    lines.push(...servingWords({ kind: 'onlook', isStarter: ports.isStarterServed(cwd), runTools: options.runTools === true }));
  }
  const elsewhere = ports.elsewhere(cwd);
  if (elsewhere !== undefined) lines.push(elsewhere);
  return { text: lines.join('\n'), isError: false };
}
