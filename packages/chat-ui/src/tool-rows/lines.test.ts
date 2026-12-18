import { describe, expect, it } from 'bun:test';
import { renamedProjectResult, type ToolCallView } from '@studio/events';
import { subjectRowFor } from '../ToolApproval.js';
import { leavesNoTrace } from '../ToolCalls.js';
import { classifyToolCalls, type ToolLineContext } from './classify.js';
import { TOOL_LINE_IDS, toolLineFor, type ToolLineStrings } from './lines.js';

const strings = Object.fromEntries(
  TOOL_LINE_IDS.map((id) => [id, { running: `${id}:running {name}{what}{url}{text}{file}`, done: `${id}:done {name}{what}{url}{text}{file}` }]),
) as ToolLineStrings;
const NAMES: Record<string, string> = { f1: 'Home', p1: 'Mobile', a1: 'Hero sketch' };
const lines: ToolLineContext = { strings, nameOf: (id) => NAMES[id] };
const verbs = Object.fromEntries(
  ['read', 'write', 'edit', 'search', 'find', 'run', 'fetch', 'searchWeb', 'use', 'rename'].map((v) => [v, { running: `${v}ing`, done: `${v}ed` }]),
) as Parameters<typeof subjectRowFor>[2] & object;

let seq = 0;
function call(name: string, extra: Partial<ToolCallView> = {}): ToolCallView {
  seq += 1;
  return { toolCallId: `c${String(seq)}`, name, kind: 'other', title: name, status: 'completed', displayStatus: 'completed', startedAt: 0, ...extra };
}
const studio = (leaf: string, input: unknown = {}, extra: Partial<ToolCallView> = {}) => call(`mcp__studio__${leaf}`, { input, ...extra });
const row = (c: ToolCallView) => {
  const node = classifyToolCalls([c], lines)[0];
  if (node?.kind !== 'row') return undefined;
  return node.sentence === undefined ? node : { ...node, sentence: unfilled(node.sentence) };
};
const unfilled = (text: string) => text.replace(/\{\w+\}/g, '');

describe('a tool line says what happened, never which tool did it (ONL-2960)', () => {
  it('only describes a single file as deleted when the delete completed', () => {
    for (const name of ['mcp__studio__delete_project_file', 'Delete']) {
      const input = { path: 'src/draft.css' };
      expect(row(call(name, { input }))).toMatchObject({ line: 'deleteFile', target: 'draft.css', status: 'completed' });
      expect(row(call(name, { input, displayStatus: 'in_progress' }))).toMatchObject({ line: 'deleteFile', status: 'running' });
      expect(row(call(name, { input, displayStatus: 'awaiting_approval' }))).toBeUndefined();
      for (const displayStatus of ['denied', 'failed', 'canceled'] as const) {
        expect(row(call(name, { input, displayStatus }))).toMatchObject({ line: 'deleteFileIncomplete', target: 'draft.css' });
      }
    }
  });

  it('never describes an unsuccessful batch deletion as completed', () => {
    const input = { paths: ['src/one.ts', 'src/two.ts'] };
    expect(row(studio('delete_project_file', input))?.line).toBe('deleteFiles');
    for (const displayStatus of ['failed', 'denied', 'canceled'] as const) {
      expect(row(studio('delete_project_file', input, { displayStatus }))?.line).toBe('deleteFilesIncomplete');
    }
  });
  it('uses the deletion result for partial success and treats one path as a single file', () => {
    const input = { paths: ['first.ts', 'second.ts', 'third.ts'] };
    const result = JSON.stringify({ ok: false, deleted: ['first.ts', 'third.ts'], notDeleted: [{ path: 'second.ts', reason: 'Permission denied.' }] });
    expect(row(studio('delete_project_file', input, { displayStatus: 'failed', result }))?.line).toBe('deleteFilesPartial');
    expect(toolLineFor(studio('delete_project_file', input, { displayStatus: 'failed', result }), lines.nameOf)).toEqual({ kind: 'line', id: 'deleteFilesPartial', params: { count: '3', deleted: '2' } });
    const single = row(studio('delete_project_file', { paths: ['src/only.ts'] }));
    expect(single?.line).toBe('deleteFile');
    expect(single?.target).toBe('only.ts');
  });
  it('names the project a rename gave it, read from the tool’s own result', () => {
    const named = row(studio('rename_project', { name: 'Reusable component thing' }, { result: renamedProjectResult('Reusable Component') }));
    expect(named?.line).toBe('projectNamed');
    expect(named?.sentence).toBe('projectNamed:done Reusable Component');
  });

  it('draws no line for a rename that was skipped, since nothing changed', () => {
    expect(row(studio('rename_project', { name: 'X' }, { result: 'Rename skipped: the user named this project' }))).toBeUndefined();
  });

  it('names the frame, page or artifact a call acts on when the canvas still has it, and falls back to a plain noun', () => {
    expect(row(studio('capture_frame', { frame_id: 'f1' }))?.line).toBe('frameLookNamed');
    expect(row(studio('capture_frame', { frame_id: 'gone' }))?.line).toBe('frameLook');
    expect(row(studio('delete_page', { page_id: 'p1' }))?.sentence).toBe('pageDeleteNamed:done Mobile');
    expect(row(studio('set_artifact', { artifactId: 'a1' }))?.sentence).toBe('artifactEditNamed:done Hero sketch');
  });

  it('links the name of the frame a look, check, resize, rename or new address acts on, so the person can go to it', () => {
    for (const c of [
      studio('capture_frame', { frame_id: 'f1', setup_script: 'pause()' }),
      studio('evaluate_in_frame', { frame_id: 'f1', script: '1' }),
      studio('move_frame', { frame_id: 'f1', width: 390 }),
      studio('set_frame_url', { frame_id: 'f1', url: '/pricing' }),
    ]) {
      expect(row(c)?.frameLink).toMatchObject({ frameId: 'f1', name: 'Home' });
    }
    expect(row(studio('rename_frame', { frame_id: 'f1', name: 'Landing' }))?.frameLink).toMatchObject({ frameId: 'f1', name: 'Landing' });
    const look = row(studio('capture_frame', { frame_id: 'f1' }));
    expect(look?.frameLink?.before).toBe('frameLookNamed:done ');
  });

  it('links no name when the frame is gone or was just removed, since there is nowhere to go', () => {
    expect(row(studio('capture_frame', { frame_id: 'gone' }))?.frameLink).toBeUndefined();
    expect(row(studio('remove_frame', { frame_id: 'f1' }))?.frameLink).toBeUndefined();
  });

  it('tells a resize from a move, and a start from a stop', () => {
    expect(row(studio('move_frame', { frame_id: 'f1', width: 390 }))?.line).toBe('frameResizeNamed');
    expect(row(studio('move_frame', { frame_id: 'f1', x: 10 }))?.line).toBe('frameMoveNamed');
    expect(row(studio('run_project_setup', { action: 'stop' }))?.line).toBe('appStop');
    expect(row(studio('run_project_setup', { action: 'start' }))?.line).toBe('appStart');
  });

  it('uses the running half while the call runs and the done half once it settles', () => {
    expect(row(studio('list_frames', {}, { displayStatus: 'in_progress' }))?.sentence).toBe('canvasList:running ');
    expect(row(studio('list_frames'))?.sentence).toBe('canvasList:done ');
  });

  it('reads a Studio tool on Codex, named bare, the same as on Claude', () => {
    expect(row(call('read_artifact', { input: { artifactId: 'a1' } }))?.line).toBe('artifactReadNamed');
  });

  it('gives an unknown tool and a connector a line that carries no tool name', () => {
    expect(row(studio('a_tool_from_the_future'))?.line).toBe('other');
    expect(row(call('SomeNewBuiltIn'))?.line).toBe('other');
    const connector = row(call('mcp__figma__get_node'));
    expect(connector?.line).toBe('connector');
    expect(connector?.sentence).not.toContain('get_node');
  });

  it('uses connector inventory names for project and built-in connector sentences and approval subjects', () => {
    const connectors = [{ id: 'project-a1b2c3', name: 'Palette tools', state: 'connected' as const }, { id: 'figma', name: 'Figma', state: 'connected' as const }];
    const named = { ...lines, connectors };
    for (const server of connectors) {
      for (const displayStatus of ['in_progress', 'completed', 'failed', 'canceled'] as const) {
        const connector = call(`mcp__${server.id}__palette`, { displayStatus });
        const node = classifyToolCalls([connector], named)[0];
        expect(node).toMatchObject({ kind: 'row', line: 'connector' });
        if (node?.kind !== 'row') throw new Error('expected connector row');
        expect(node.sentence).toContain(server.name);
        expect(node.sentence).not.toContain('project-a1b2c3');
        expect(subjectRowFor(connector, named, verbs).verb).toContain(server.name);
      }
    }
  });

  it('never uses a missing project connector id as a display name', () => {
    const connector = call('mcp__project-a1b2c3__palette');
    for (const connectors of [undefined, [], [{ id: 'different', name: 'Other tools', state: 'off' as const }]]) {
      const context = { ...lines, ...(connectors === undefined ? {} : { connectors }) };
      expect(classifyToolCalls([connector], context)[0]).toMatchObject({ kind: 'row', line: 'other' });
      expect(subjectRowFor(connector, context, verbs).verb).not.toContain('project-a1b2c3');
    }
  });

  it('asks a helper in the agent’s words, lowered to read mid-sentence', () => {
    expect(row(call('Task', { input: { description: 'Explore the header' } }))?.sentence).toBe('helper:done explore the header');
  });
});

describe('a call whose work shows in its own surface draws no line (ONL-2960)', () => {
  const question = call('AskUserQuestion', {
    displayStatus: 'awaiting_approval',
    status: 'pending',
    permission: { requestId: 'r1', options: [], questions: [{ question: 'Which component?', header: 'Component', options: [] }] },
  });

  it('draws no shimmering row above an open question, and keeps the call so its card renders', () => {
    expect(classifyToolCalls([question], lines)).toEqual([]);
    expect(leavesNoTrace(question, lines)).toBe(false);
  });

  it('draws no row for an answered question, only its answers', () => {
    const answered = { ...question, displayStatus: 'completed' as const, status: 'completed' as const, permission: undefined, answeredQuestions: { questions: [], answers: {} } };
    expect(classifyToolCalls([answered], lines).map((node) => node.kind)).toEqual(['answered']);
    expect(leavesNoTrace(answered, lines)).toBe(false);
  });

  it('draws no row above any card waiting on approval, until it is approved', () => {
    const asking = call('Bash', { input: { command: 'rm -rf dist' }, displayStatus: 'awaiting_approval', status: 'pending', permission: { requestId: 'r2', options: [] } });
    expect(classifyToolCalls([asking], lines)).toEqual([]);
    expect(classifyToolCalls([{ ...asking, displayStatus: 'in_progress', status: 'in_progress' }], lines)).toHaveLength(1);
  });

  it('leaves Studio’s own bookkeeping out of the chat entirely', () => {
    for (const leaf of ['waiting_on', 'frame_working', 'server_running', 'clear_frame_quote']) {
      expect(leavesNoTrace(studio(leaf), lines)).toBe(true);
    }
    for (const name of ['TaskCreate', 'TaskUpdate', 'ToolSearch']) expect(leavesNoTrace(call(name), lines)).toBe(true);
  });

  it('keeps a row for work the chat is the only record of', () => {
    expect(leavesNoTrace(studio('create_frame', { name: 'Pricing' }), lines)).toBe(false);
  });
});

describe('an approval card names the action in the same words (ONL-2960)', () => {
  it('says what a command would do instead of the shell’s name', () => {
    const asking = call('Bash', { title: 'Bash', input: { command: 'git push', description: 'Push the branch' }, displayStatus: 'awaiting_approval', permission: { requestId: 'r', options: [] } });
    expect(subjectRowFor(asking, lines, verbs).verb).toBe('runing');
  });

  it('says what a Studio tool would do', () => {
    const asking = studio('delete_page', { page_id: 'p1' }, { title: 'studio', target: 'delete page', displayStatus: 'awaiting_approval', permission: { requestId: 'r', options: [] } });
    expect(unfilled(subjectRowFor(asking, lines, verbs).verb)).toBe('pageDeleteNamed:running Mobile');
  });
});
