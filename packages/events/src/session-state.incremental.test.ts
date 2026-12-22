import { expect, it } from 'bun:test';
import type { StudioEvent } from './events.js';
import { createSessionProjection, foldSessionState, transcriptStructureOf } from './session-state.js';

function recording(): StudioEvent[] {
  const events: StudioEvent[] = [];
  const add = (event: StudioEvent): void => { events.push(event); };
  for (let turn = 0; turn < 30; turn += 1) {
    const base = { sessionId: 'session', ts: 1000 + turn };
    const stamp = () => ({ ...base, eventId: `event-${events.length + 1}`, seq: events.length + 1 });
    add({ ...stamp(), type: 'turn.started', turnId: `turn-${turn}` });
    add({ ...stamp(), type: 'message.user', turnId: `turn-${turn}`, messageId: `prompt-${turn}`, text: 'Adjust the spacing' });
    add({ ...stamp(), type: 'text.start', blockId: `text-${turn}` });
    for (let delta = 0; delta < 50; delta += 1) add({ ...stamp(), type: 'text.delta', blockId: `text-${turn}`, delta: 'More text. ' });
    add({ ...stamp(), type: 'text.end', blockId: `text-${turn}`, text: '' });
    add({ ...stamp(), type: 'turn.ended', turnId: `turn-${turn}`, stopReason: 'end_turn' });
  }
  return events;
}

/** The rows the projection maintains by hand, rather than rebuilding each fold: tool groups, approval order, thinking runs, steered prompts and the session's own notices. */
function busyRecording(): StudioEvent[] {
  const events: StudioEvent[] = [];
  const add = (event: StudioEvent): void => { events.push(event); };
  for (let turn = 0; turn < 12; turn += 1) {
    const base = { sessionId: 'session', ts: 2000 + turn };
    const stamp = () => ({ ...base, eventId: `busy-${events.length + 1}`, seq: events.length + 1 });
    const read = `read-${turn}`;
    const edit = `edit-${turn}`;
    add({ ...stamp(), type: 'turn.started', turnId: `turn-${turn}` });
    add({ ...stamp(), type: 'message.user', turnId: `turn-${turn}`, messageId: `prompt-${turn}`, text: 'Widen the gutters' });
    add({ ...stamp(), type: 'thinking.start', blockId: `thought-${turn}` });
    add({ ...stamp(), type: 'tool.start', toolCallId: read, name: 'Read', kind: 'read', title: 'Read a file', status: 'in_progress' });
    add({ ...stamp(), type: 'thinking.delta', blockId: `thought-${turn}`, delta: 'Weighing the layout. ' });
    add({ ...stamp(), type: 'tool.start', toolCallId: edit, name: 'Edit', kind: 'edit', title: 'Edit a file', status: 'in_progress', parentToolUseId: read });
    add({ ...stamp(), type: 'permission.requested', toolCallId: edit, toolName: 'Edit', requestId: `ask-${turn}`, options: [] });
    add({ ...stamp(), type: 'thinking.end', blockId: `thought-${turn}`, text: 'Weighing the layout. ' });
    add({ ...stamp(), type: 'tool.update', toolCallId: edit, fileChanges: [{ path: `page-${turn}.tsx`, operation: 'edit', additions: 3, deletions: 1 }] });
    add({ ...stamp(), type: 'permission.resolved', requestId: `ask-${turn}`, toolCallId: edit, outcome: 'allow_once' });
    // Twice: the second resolve must change nothing, including the array identity the panel reads.
    add({ ...stamp(), type: 'permission.resolved', requestId: `ask-${turn}`, toolCallId: edit, outcome: 'allow_once' });
    add({ ...stamp(), type: 'tool.end', toolCallId: read, status: 'completed', result: 'Read it' });
    add({ ...stamp(), type: 'message.user', turnId: `turn-${turn}`, messageId: `steer-${turn}`, text: 'Keep the header', delivery: 'steering' });
    add({ ...stamp(), type: 'text.start', blockId: `reply-${turn}` });
    add({ ...stamp(), type: 'text.delta', blockId: `reply-${turn}`, delta: 'Widening them. ' });
    add({ ...stamp(), type: 'message.delivery', messageId: `steer-${turn}`, outcome: 'delivered' });
    add({ ...stamp(), type: 'tool.end', toolCallId: edit, status: 'completed', result: 'Edited it' });
    add({ ...stamp(), type: 'text.end', blockId: `reply-${turn}`, text: 'Widening them. ' });
    add({ ...stamp(), type: 'usage.limits', windows: [{ kind: 'five_hour', usedPercent: 10 + turn }] });
    if (turn % 4 === 3) add({ ...stamp(), type: 'session.error', message: 'The provider stopped answering' });
    if (turn % 6 === 5) add({ ...stamp(), type: 'session.boundary', message: 'This conversation ended', threadId: `thread-${turn}` });
    // An event no build of the renderer knows must not change what the fold produces for the rest.
    if (turn % 5 === 4) add({ ...stamp(), type: 'future.unknown' } as unknown as StudioEvent);
    add({ ...stamp(), type: 'turn.ended', turnId: `turn-${turn}`, stopReason: 'end_turn' });
  }
  return events;
}

it('incremental projection matches a full replay through a long recorded session', () => {
  const events = recording();
  const projection = createSessionProjection();
  for (let end = 1; end <= events.length; end += 7) {
    const start = end - 1;
    const batch = events.slice(start, start + 7);
    expect(projection.append(batch)).toEqual(foldSessionState(events.slice(0, start + batch.length)));
  }
});

it('matches a full replay through tools, approvals, thinking, steering and notices at every batch boundary', () => {
  const events = busyRecording();
  for (const stride of [1, 3, 7]) {
    const projection = createSessionProjection();
    for (let start = 0; start < events.length; start += stride) {
      const batch = events.slice(start, start + stride);
      expect(projection.append(batch)).toEqual(foldSessionState(events.slice(0, start + batch.length)));
    }
  }
});

it('keeps a completed text block streaming until its turn ends without mutating snapshots', () => {
  const projection = createSessionProjection();
  const base = { sessionId: 'session', ts: 1000 };
  const events: StudioEvent[] = [
    { ...base, seq: 1, eventId: 'turn-start', type: 'turn.started', turnId: 'turn' },
    { ...base, seq: 2, eventId: 'text-start', type: 'text.start', blockId: 'reply' },
    { ...base, seq: 3, eventId: 'text-end', type: 'text.end', blockId: 'reply', text: 'A completed reply', untilTurnEnd: true },
    { ...base, seq: 4, eventId: 'turn-end', type: 'turn.ended', turnId: 'turn', stopReason: 'end_turn' },
  ];
  projection.append(events.slice(0, 2));
  const pending = projection.append(events.slice(2, 3));
  expect(pending).toEqual(foldSessionState(events.slice(0, 3)));
  expect(pending.items[0]).toMatchObject({ kind: 'assistant-text', text: 'A completed reply', isStreaming: true });
  const finished = projection.append(events.slice(3));
  expect(finished).toEqual(foldSessionState(events));
  expect(finished.items[0]).toMatchObject({ kind: 'assistant-text', text: 'A completed reply', isStreaming: false });
  expect(pending.items[0]).toMatchObject({ isStreaming: true });
  expect(finished.items[0]).not.toBe(pending.items[0]);
});

it('publishes immutable snapshots and preserves finished row identities without reading their contents', () => {
  const events = recording();
  const projection = createSessionProjection();
  const first = projection.append(events.slice(0, 56));
  const before = structuredClone(first);
  const next = projection.append(events.slice(56, 80));
  expect(first).toEqual(before);
  expect(next.items[0]).toBe(first.items[0]);
  expect(next.items[1]).toBe(first.items[1]);
  expect(projection.append([])).toBe(next);
});

it('invalidates placement only when transcript structure changes, not for text deltas', () => {
  const projection = createSessionProjection();
  const events = recording();
  const started = projection.append(events.slice(0, 3));
  const text = projection.append(events.slice(3, 40));
  expect(text.items).not.toBe(started.items);
  expect(transcriptStructureOf(text.items)).toBe(transcriptStructureOf(started.items));
  const ended = projection.append(events.slice(40, 56));
  expect(transcriptStructureOf(ended.items)).not.toBe(transcriptStructureOf(started.items));
});

it('updates tool rows copy-on-write and keeps approval order independent of batching', () => {
  const base = { sessionId: 'session', ts: 1000 };
  const events: StudioEvent[] = [
    { ...base, seq: 1, eventId: 'start-a', type: 'tool.start', toolCallId: 'a', name: 'Read', kind: 'read', title: 'Read file', status: 'in_progress' },
    { ...base, seq: 2, eventId: 'start-b', type: 'tool.start', toolCallId: 'b', name: 'Edit', kind: 'edit', title: 'Edit file', status: 'in_progress' },
    { ...base, seq: 3, eventId: 'ask-b', type: 'permission.requested', toolCallId: 'b', toolName: 'Edit', requestId: 'permission-b', options: [] },
    { ...base, seq: 4, eventId: 'ask-a', type: 'permission.requested', toolCallId: 'a', toolName: 'Read', requestId: 'permission-a', options: [] },
    { ...base, seq: 5, eventId: 'end-a', type: 'tool.end', toolCallId: 'a', status: 'completed', result: 'Read' },
  ];
  const projection = createSessionProjection();
  const before = projection.append(events.slice(0, 2));
  const serialized = structuredClone(before);
  const first = projection.append(events.slice(2, 3));
  const second = projection.append(events.slice(3, 4));
  expect(second.awaitingApproval.map(call => call.toolCallId)).toEqual(['a', 'b']);
  expect(second).toEqual(foldSessionState(events.slice(0, 4)));
  projection.append(events.slice(4));
  expect(before).toEqual(serialized);
  expect(first.awaitingApproval[0]?.permission?.stale).toBeUndefined();
  const beforeGroup = before.items[0];
  const afterGroup = first.items[0];
  if (beforeGroup?.kind !== 'tools' || afterGroup?.kind !== 'tools') throw new Error('Expected tool groups');
  expect(afterGroup.calls[0]).toBe(beforeGroup.calls[0]);
});

it('preserves transcript arrays and placement when only session metadata changes', () => {
  const projection = createSessionProjection();
  const events = recording();
  const first = projection.append(events.slice(0, 56));
  const next = projection.append([{ type: 'session.settings', modelSelection: { kind: 'picked', model: 'model' }, sessionId: 'session', eventId: 'settings', seq: 57, ts: 1000 }]);
  expect(next.items).toBe(first.items);
  expect(transcriptStructureOf(next.items)).toBe(transcriptStructureOf(first.items));
  expect(next.awaitingApproval).toBe(first.awaitingApproval);
  const beforeRows = createSessionProjection();
  const settings = beforeRows.append([{ type: 'session.settings', modelSelection: { kind: 'picked', model: 'model' }, sessionId: 'session', eventId: 'settings', seq: 1, ts: 1000 }]);
  beforeRows.append(events.slice(0, 3));
  expect(settings.items).toEqual([]);
});

it('publishes a successful tool-only turn without invalidating transcript placement', () => {
  const projection = createSessionProjection();
  const base = { sessionId: 'session', ts: 1000 };
  const before = projection.append([
    { ...base, seq: 1, eventId: 'start-turn', type: 'turn.started', turnId: 'turn' },
    { ...base, seq: 2, eventId: 'start-tool', type: 'tool.start', toolCallId: 'command', name: 'Bash', kind: 'other', title: 'Run command', status: 'in_progress' },
    { ...base, seq: 3, eventId: 'end-tool', type: 'tool.end', toolCallId: 'command', status: 'failed', result: 'Failed' },
  ]);
  const after = projection.append([{ ...base, seq: 4, eventId: 'end-turn', type: 'turn.ended', turnId: 'turn', stopReason: 'completed' }]);
  expect(before.items[0]).toMatchObject({ kind: 'tools', turnPhase: 'running' });
  expect(after.items[0]).toMatchObject({ kind: 'tools', turnPhase: 'succeeded' });
  expect(transcriptStructureOf(after.items)).toBe(transcriptStructureOf(before.items));
});

it('publishes the suggestion outcome and tool group success together for their turn', () => {
  const projection = createSessionProjection();
  const base = { sessionId: 'session', ts: 1000 };
  const before = projection.append([
    { ...base, seq: 1, eventId: 'start-turn', type: 'turn.started', turnId: 'turn' },
    { ...base, seq: 2, eventId: 'prompt', type: 'message.user', messageId: 'prompt', turnId: 'turn', origin: 'suggestion', text: 'Add a contact form' },
    { ...base, seq: 3, eventId: 'start-tool', type: 'tool.start', toolCallId: 'edit', name: 'Edit', kind: 'edit', title: 'Edit a file', status: 'in_progress' },
    { ...base, seq: 4, eventId: 'end-tool', type: 'tool.end', toolCallId: 'edit', status: 'completed' },
  ]);
  const stale = projection.append([{ ...base, seq: 5, eventId: 'stale-end', type: 'turn.ended', turnId: 'other', stopReason: 'completed' }]);
  const after = projection.append([{ ...base, seq: 6, eventId: 'end-turn', type: 'turn.ended', turnId: 'turn', stopReason: 'completed' }]);
  expect(stale.items).toBe(before.items);
  expect(after.items).toMatchObject([
    { kind: 'user', text: 'Add a contact form', suggestionOutcome: 'succeeded' },
    { kind: 'tools', turnPhase: 'succeeded' },
  ]);
  expect(transcriptStructureOf(after.items)).not.toBe(transcriptStructureOf(before.items));
});
