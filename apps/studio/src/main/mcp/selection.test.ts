import { describe, expect, it } from 'bun:test';
import type { CanvasDoc, CodeMapResult, ElementEvidence } from '@studio/events';
import { describeSelection, HTML_START_LIMIT, type MapSource } from './selection.js';

const doc = {
  schemaVersion: 1,
  docId: 'd',
  revision: 1,
  pages: { p1: { id: 'p1', name: 'Home', order: 0 } },
  nodes: {
    hero: { id: 'hero', pageId: 'p1', name: 'Hero', x: 0, y: 0, width: 400, height: 300, order: 0, kind: 'browser', content: { homeUrl: 'http://localhost:3000' } },
    note: { id: 'note', pageId: 'p1', name: '', x: 0, y: 400, width: 200, height: 100, order: 1, kind: 'text', content: { text: 'Hi' } },
  },
} as unknown as CanvasDoc;

const evidence = (id: string): ElementEvidence => ({
  kind: 'element',
  id,
  tag: 'button',
  domPath: 'html > body:nth-of-type(1) > button:nth-of-type(1)',
  outerHtmlSnippet: '<button class="cta">Join</button>',
  textContent: 'Join',
  classes: ['cta'],
  frameUrl: 'http://localhost:3000/',
});

const nothing = { nodeIds: [], elements: [] };

describe('what get_view reports as selected', () => {
  it('lists objects in selection order, naming a non-Frame kind and dropping ids the canvas no longer has', async () => {
    const { objects } = await describeSelection(doc, { nodeIds: ['note', 'gone', 'hero'], elements: [] });
    expect(objects).toEqual([
      { frame_id: 'note', name: 'note', kind: 'text' },
      { frame_id: 'hero', name: 'Hero' },
    ]);
  });

  it('reports an empty selection as two empty lists', async () => {
    expect(await describeSelection(doc, nothing)).toEqual({ objects: [], elements: [] });
  });

  it('asks for no source unless the agent did', async () => {
    const asked: string[] = [];
    const map: MapSource = (_frameId, picked) => {
      asked.push(picked.id);
      return Promise.resolve({ ok: false, decline: 'no-react' });
    };
    const { elements } = await describeSelection(doc, { nodeIds: [], elements: [{ frameId: 'hero', evidence: evidence('e1'), stale: false }] });
    expect(elements).toEqual([{ frame_id: 'hero', selector: 'html > body:nth-of-type(1) > button:nth-of-type(1)', tag: 'button', text: 'Join', html_start: '<button class="cta">Join</button>' }]);
    await describeSelection(doc, { nodeIds: [], elements: [{ frameId: 'hero', evidence: evidence('e1'), stale: false }] }, { map, totalMs: 1_000 });
    expect(asked).toEqual(['e1']);
  });

  it('gives a placed element its file and line, and a declined one the reason', async () => {
    const placed: CodeMapResult = {
      ok: true,
      mapping: { path: 'src/Hero.tsx', line: 42, column: 7, via: 'owner-stack', definition: null, grade: 'best-guess', component: 'Hero', others: [], uses: 0, produced: 1, producedComplete: true },
    };
    const answers: Record<string, CodeMapResult> = { placed, declined: { ok: false, decline: 'no-react' } };
    const map: MapSource = (_frameId, picked) => Promise.resolve(answers[picked.id]!);
    const { elements } = await describeSelection(doc, { nodeIds: [], elements: [{ frameId: 'hero', evidence: evidence('placed'), stale: false }, { frameId: 'hero', evidence: evidence('declined'), stale: false }] }, { map, totalMs: 1_000 });
    expect((elements[0] as { source: unknown }).source).toEqual({ file: 'src/Hero.tsx', line: 42, column: 7, component: 'Hero', confidence: 'guess' });
    expect(elements[1]).toMatchObject({ source: null, source_unknown: expect.stringContaining('component') });
  });

  it('never maps an element whose page has gone, and marks it', async () => {
    const map: MapSource = () => Promise.reject(new Error('mapped a gone element'));
    const { elements } = await describeSelection(doc, { nodeIds: [], elements: [{ frameId: 'hero', evidence: evidence('e1'), stale: true }] }, { map, totalMs: 1_000 });
    expect(elements[0]).toMatchObject({ gone: true });
    expect(elements[0]).not.toHaveProperty('source');
  });

  it('stops placing elements once the call has spent its budget, and says why', async () => {
    let now = 0;
    const map: MapSource = (_frameId, picked) => {
      if (picked.id === 'slow') {
        now += 50;
        return new Promise(() => undefined);
      }
      return Promise.reject(new Error('mapped an element past the budget'));
    };
    const pick = (id: string) => ({ frameId: 'hero', evidence: evidence(id), stale: false });
    const { elements } = await describeSelection(doc, { nodeIds: [], elements: [pick('slow'), pick('late')] }, { map, totalMs: 20 }, () => now);
    expect(elements).toEqual([
      expect.objectContaining({ source: null, source_unknown: expect.stringContaining('ran out of time') }),
      expect.objectContaining({ source: null, source_unknown: expect.stringContaining('ran out of time') }),
    ]);
  });

  it('never asks the mapper about an element in a Sample or on a page served elsewhere', async () => {
    const map: MapSource = () => Promise.reject(new Error('asked the mapper'));
    const artifactDoc: CanvasDoc = { ...doc, nodes: { ...doc.nodes, art: { ...doc.nodes['hero']!, id: 'art', kind: 'sample', content: { sampleId: 'sample', title: 'Sample' } } } };
    const remote = { ...evidence('r'), frameUrl: 'https://example.com/' };
    const { elements } = await describeSelection(artifactDoc, { nodeIds: [], elements: [{ frameId: 'art', evidence: evidence('a'), stale: false }, { frameId: 'hero', evidence: remote, stale: false }] }, { map, totalMs: 1_000 });
    expect(elements[0]).toMatchObject({ source: null, source_unknown: expect.stringContaining('Sample') });
    expect(elements[1]).toMatchObject({ source: null, source_unknown: expect.stringContaining("isn't served from this computer") });
  });

  it('keeps only the start of a long element', async () => {
    const long = { ...evidence('l'), outerHtmlSnippet: `<div>${'x'.repeat(1_000)}</div>` };
    const { elements } = await describeSelection(doc, { nodeIds: [], elements: [{ frameId: 'hero', evidence: long, stale: false }] });
    expect((elements[0] as { html_start: string }).html_start.length).toBe(HTML_START_LIMIT + 1);
  });
});
