import { useLayoutEffect } from 'react';
import { ToolCalls } from '@studio/chat-ui';
import type { ToolCallView } from '@studio/events';
import { t } from '@studio/i18n';
import { PagesList } from '../../sidebar/PagesList.js';
import { useCanvasStore } from '../../canvas/store.js';
import { FrameRecoverySurface } from '../../canvas/frame/FrameRecovery.js';
import { FrameLoadFailedCover } from '../../canvas/frame/FrameNode.js';
import { ForwardIcon } from '../../icons/glyphs.js';
import { chatStrings } from '../../chat/chatStrings.js';
import { noop, type Category } from './Showroom.js';

const calls: ToolCallView[] = Array.from({ length: 6 }, (_, index) => ({
  toolCallId: `step-${String(index)}`, name: 'mcp__studio__create_frame', kind: 'other', title: 'Create frame',
  status: index < 2 ? 'failed' : 'completed', displayStatus: index < 2 ? 'failed' : 'completed', startedAt: 0,
  input: { name: `Option ${String(index + 1)}`, url: 'http://localhost:3000' },
}));

/* Three commands in one grouped row and one frame step: the collapsed row counts the rows it shows, not the calls inside them (ONL-3453). */
const groupedCalls: ToolCallView[] = [
  ...Array.from({ length: 3 }, (_, index) => ({
    toolCallId: `command-${String(index)}`, name: 'Bash', kind: 'other' as const, title: 'Bash',
    status: 'completed' as const, displayStatus: 'completed' as const, startedAt: 0,
    input: { command: `bun run build --filter page-${String(index + 1)}` },
  })),
  {
    toolCallId: 'frame', name: 'mcp__studio__create_frame', kind: 'other', title: 'Create frame',
    status: 'completed', displayStatus: 'completed', startedAt: 0,
    input: { name: 'Pricing', url: 'http://localhost:3000' },
  },
];

const loneFailedCall: ToolCallView[] = [{
  toolCallId: 'lone', name: 'mcp__studio__create_frame', kind: 'other', title: 'Create frame',
  status: 'failed', displayStatus: 'failed', startedAt: 0,
  input: { name: 'Pricing', url: 'http://localhost:3000' },
}];

function StepCounts(): React.JSX.Element {
  const strings = chatStrings('ChatGPT', 'codex', false);
  return <div style={{ width: 400, display: 'grid', gap: 24 }}>
    <div data-testid="polish-grouped-activity">
      <ToolCalls calls={groupedCalls} strings={strings} chevronIcon={ForwardIcon} onRespond={noop} />
    </div>
    <div data-testid="polish-lone-failed-activity">
      <ToolCalls calls={loneFailedCall} strings={strings} chevronIcon={ForwardIcon} onRespond={noop} />
    </div>
  </div>;
}

function EditorPolish(): React.JSX.Element {
  useLayoutEffect(() => {
    const previous = useCanvasStore.getState();
    useCanvasStore.setState({
      doc: { schemaVersion: 1, docId: 'editor-polish', revision: 1, pages: { home: { id: 'home', name: 'Home', order: 0 } }, nodes: {} },
      currentPageId: 'home', nodes: [], selectedNodeIds: [], renamingPageId: null,
    });
    return () => useCanvasStore.setState(previous);
  }, []);
  return <div style={{ width: 720, display: 'grid', gap: 24 }}>
    <div style={{ width: 400 }} data-testid="polish-activity">
      <ToolCalls calls={calls} turnPhase="failed" strings={chatStrings('ChatGPT', 'codex', false)} chevronIcon={ForwardIcon} onRespond={noop} />
    </div>
    <div style={{ width: 240 }} data-testid="polish-pages"><PagesList /></div>
    <div style={{ position: 'relative', width: 440, height: 260 }} data-testid="polish-recovery">
      <FrameRecoverySurface title={t('frame.covers.pageCrashed.title')} note={t('frame.covers.pageCrashed.body')} showsActions={false} onAsk={noop} onRestart={noop} />
    </div>
    <div style={{ position: 'relative', width: 440, height: 180 }} data-testid="polish-load-failed">
      <FrameLoadFailedCover failure={{ url: 'http://localhost:3000/missing', code: -105, description: 'ERR_NAME_NOT_RESOLVED' }} homeUrl="http://localhost:3000" onBack={noop} />
    </div>
  </div>;
}

export const EDITOR_POLISH_CATEGORY: Category = {
  id: 'editor-polish', title: 'Editor recovery',
  stories: [
    { id: 'canvas-editor-polish', title: 'Failed steps, Page rename and keyboard recovery', wide: true, render: () => <EditorPolish /> },
    { id: 'canvas-editor-polish-counts', title: 'A grouped run with nothing failed, and one failed step', render: () => <StepCounts /> },
  ],
};
