import { atTabLimit, refusal, text, type ToolResult, type WhyNot } from './blank-projects.js';
import { PANELS_HIDDEN } from './folder.js';

export interface OpenProjectPorts {
  resolveProject(asked: string): string | undefined;
  whyNoProject(asked: string): WhyNot;
  ensureOpen(cwd: string): Promise<{ ok: true } | ({ ok: false } & WhyNot)>;
  /** Null once the Project's tab is in front; otherwise the sentence saying why it is not. */
  reveal(cwd: string): string | null;
  hidePanels(cwd: string): Promise<boolean>;
  onOpen(cwd: string): Promise<string>;
  /** Where the Project's files are, for an agent on this Mac. */
  filesLine(cwd: string): string | undefined;
}

export async function openProject(asked: string, ports: OpenProjectPorts, options: { hidePanels?: boolean } = {}): Promise<ToolResult> {
  const cwd = ports.resolveProject(asked);
  if (cwd === undefined) {
    const { reason, errorReason } = ports.whyNoProject(asked);
    return refusal(reason, errorReason);
  }
  const open = await ports.ensureOpen(cwd);
  if (!open.ok) return open.errorReason === 'tab_limit' ? atTabLimit(`Onlook opened nothing: ${open.reason}`) : refusal(open.reason, open.errorReason);
  const held = ports.reveal(cwd);
  const panels = options.hidePanels === true && (await ports.hidePanels(cwd)) ? ` ${PANELS_HIDDEN}` : '';
  const page = await ports.onOpen(cwd);
  const where = held === null ? `Project ${cwd} is open in the front tab.` : `Project ${cwd} is open. ${held}`;
  const files = ports.filesLine(cwd);
  return text(`${where}${panels}${page === '' ? '' : ` ${page}`}${files === undefined ? '' : ` ${files}`}`);
}

export function hidePanelsIn(host: { setRails(cwd: string, hidden: { left: boolean; right: boolean }): Promise<boolean> } | undefined, cwd: string): Promise<boolean> {
  return host?.setRails(cwd, { left: true, right: true }) ?? Promise.resolve(false);
}
