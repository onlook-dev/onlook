import { PANELS_HIDDEN } from './folder.js';

export interface OpenProjectPorts {
  resolveProject(asked: string): string | undefined;
  ensureOpen(cwd: string): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Null once the Project's tab is in front; otherwise the sentence saying why it is not. */
  reveal(cwd: string): string | null;
  hidePanels(cwd: string): Promise<boolean>;
  onOpen(cwd: string): Promise<string>;
}

export async function openProject(asked: string, ports: OpenProjectPorts, options: { hidePanels?: boolean } = {}): Promise<{ text: string; isError: boolean }> {
  const cwd = ports.resolveProject(asked);
  if (cwd === undefined) return { text: `Onlook has no Project at ${asked}. list_projects lists the Projects it has.`, isError: true };
  const open = await ports.ensureOpen(cwd);
  if (!open.ok) return { text: open.reason, isError: true };
  const held = ports.reveal(cwd);
  const panels = options.hidePanels === true && (await ports.hidePanels(cwd)) ? ` ${PANELS_HIDDEN}` : '';
  const page = await ports.onOpen(cwd);
  const where = held === null ? `Project ${cwd} is open in the front tab.` : `Project ${cwd} is open. ${held}`;
  return { text: `${where}${panels}${page === '' ? '' : ` ${page}`}`, isError: false };
}

export function hidePanelsIn(host: { setRails(cwd: string, hidden: { left: boolean; right: boolean }): Promise<boolean> } | undefined, cwd: string): Promise<boolean> {
  return host?.setRails(cwd, { left: true, right: true }) ?? Promise.resolve(false);
}
