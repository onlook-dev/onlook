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
      <ToolCalls calls={calls} strings={chatStrings('ChatGPT', 'codex', false)} chevronIcon={ForwardIcon} onRespond={noop} />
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
  stories: [{ id: 'canvas-editor-polish', title: 'Failed steps, Page rename and keyboard recovery', wide: true, render: () => <EditorPolish /> }],
};
