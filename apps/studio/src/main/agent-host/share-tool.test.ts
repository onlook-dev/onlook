import { expect, it } from 'bun:test';
import { createShareTool } from './share-tool.js';
import { appServerToolNames, appServerToolRunner, inertToolSinks } from './appserver/tools.js';
import { SHARE_CANVAS_ITEM_TOOL_NAME } from './tool-names.js';

it('only offers Share for a session with an action', () => {
  const tools = inertToolSinks();
  expect(appServerToolNames(tools)).not.toContain(SHARE_CANVAS_ITEM_TOOL_NAME);
  tools.shareCanvasItem = createShareTool(async () => async () => true);
  expect(appServerToolNames(tools)).toContain(SHARE_CANVAS_ITEM_TOOL_NAME);
});

it('requires its own affirmative answer for every invocation', async () => {
  const tools = inertToolSinks();
  const abort = new AbortController();
  let calls = 0;
  const action = async () => { calls++; return true; };
  const share = createShareTool(async () => action);
  tools.shareCanvasItem = share;
  const run = appServerToolRunner(tools);
  expect((await run(SHARE_CANVAS_ITEM_TOOL_NAME, { nodeId: 'frame' })).success).toBe(false);
  const prepared = await share.prepare('frame', abort.signal);
  expect(prepared).toBe(action);
  expect(calls).toBe(0);
  const approval = share.approve(action, abort.signal);
  expect((await run(SHARE_CANVAS_ITEM_TOOL_NAME, { approval })).success).toBe(true);
  expect((await run(SHARE_CANVAS_ITEM_TOOL_NAME, { approval })).success).toBe(false);
  expect(calls).toBe(1);
  const cancelled = share.approve(action, abort.signal);
  abort.abort();
  expect((await run(SHARE_CANVAS_ITEM_TOOL_NAME, { approval: cancelled })).success).toBe(false);
  expect(calls).toBe(1);
});
