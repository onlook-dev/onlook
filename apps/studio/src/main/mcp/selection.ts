import { localPort, type CanvasDoc, type CodeMapDecline, type CodeMapResult, type ElementEvidence, type OutsideAgentViewAnswer } from '@studio/events';

type Selected = OutsideAgentViewAnswer['selected'];

export type MapSource = (frameId: string, evidence: ElementEvidence) => Promise<CodeMapResult>;

export interface SourceBudget {
  map: MapSource;
  /** For every element together, so a reply comes inside an MCP client's call timeout. */
  totalMs: number;
}

export const SOURCE_BUDGET_MS = 30_000;
export const HTML_START_LIMIT = 300;

const KIND_WORD: Record<string, string | undefined> = { text: 'text', image: 'image', artifact: 'artifact', section: 'section' };

const CONFIDENCE = { exact: 'exact', likely: 'likely', 'best-guess': 'guess' } as const;

type Unplaced = CodeMapDecline | 'artifact' | 'remote' | 'out-of-time';

const NOT_PLACED: Record<Unplaced, string> = {
  'no-react': "Onlook couldn't read which component drew it",
  'no-element': 'the element is no longer on the page',
  unmapped: "Onlook couldn't place it in the Project's files",
  failed: "Onlook couldn't read the Frame's page",
  unaddressable: "the Frame's page isn't open right now",
  'attachment-unavailable': "something else, such as the page's developer tools, is attached to the Frame's page, so Onlook couldn't inspect it",
  artifact: 'it is in an artifact, which has no file in the Project',
  remote: "the Frame shows a page that isn't served from this computer, so it has no file in the Project",
  'out-of-time': 'Onlook ran out of time in this call before placing it',
};

function nameOf(doc: CanvasDoc | null, id: string): string {
  const node = doc?.nodes[id];
  return node === undefined || node.name.trim() === '' ? id : node.name;
}

function htmlStart(html: string): string {
  return html.length <= HTML_START_LIMIT ? html : `${html.slice(0, HTML_START_LIMIT)}…`;
}

const unplaced = (why: Unplaced): Record<string, unknown> => ({ source: null, source_unknown: NOT_PLACED[why] });

async function sourceOf(map: MapSource, frameId: string, evidence: ElementEvidence, remainingMs: number): Promise<Record<string, unknown>> {
  if (remainingMs <= 0) return unplaced('out-of-time');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((done) => {
    timer = setTimeout(() => done('late'), remainingMs);
  });
  const answer = await Promise.race([map(frameId, evidence).catch((): CodeMapResult => ({ ok: false, decline: 'failed' })), late]);
  clearTimeout(timer);
  if (answer === 'late') return unplaced('out-of-time');
  if (!answer.ok) return unplaced(answer.decline);
  const { path, line, column, component, grade } = answer.mapping;
  return { source: { file: path, line, column, ...(component === null ? {} : { component }), confidence: CONFIDENCE[grade] } };
}

/** What the person has selected, as get_view reports it; with `sources`, each element still on its page is placed in the Project's files. */
export async function describeSelection(doc: CanvasDoc | null, selected: Selected, sources?: SourceBudget, now: () => number = Date.now): Promise<{ objects: unknown[]; elements: unknown[] }> {
  const objects = selected.nodeIds
    .filter((id) => doc?.nodes[id] !== undefined)
    .map((id) => {
      const kind = KIND_WORD[doc!.nodes[id]!.kind];
      return { frame_id: id, name: nameOf(doc, id), ...(kind === undefined ? {} : { kind }) };
    });
  const deadline = now() + (sources?.totalMs ?? 0);
  const elements: unknown[] = [];
  for (const { frameId, evidence, stale } of selected.elements) {
    const placed = async (): Promise<Record<string, unknown>> => {
      if (sources === undefined) return {};
      if (doc?.nodes[frameId]?.kind === 'artifact') return unplaced('artifact');
      if (localPort(evidence.frameUrl) === null) return unplaced('remote');
      return sourceOf(sources.map, frameId, evidence, deadline - now());
    };
    elements.push({
      frame_id: frameId,
      selector: evidence.domPath,
      tag: evidence.tag,
      text: evidence.textContent,
      html_start: htmlStart(evidence.outerHtmlSnippet),
      ...(stale ? { gone: true } : await placed()),
    });
  }
  return { objects, elements };
}
