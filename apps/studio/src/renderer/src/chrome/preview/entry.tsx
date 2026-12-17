import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { PreviewState } from '@studio/events';
import { htmlLang } from '@studio/i18n';
import { AstryxLanguage } from '../../AstryxLanguage.js';
import { registerStudioIcons } from '../../icons/registry.js';
import { trackInputModality } from '../../inputModality.js';
import { Preview } from './Preview.js';
import { installRendererErrorHooks } from '../../errors.js';
import { RegionErrorBoundary } from '../../RegionErrorBoundary.js';
import { updateSubscription, type Subscription } from '../state.js';
import '../../styles.css';
import '../chrome.css';

installRendererErrorHooks('preview');
document.documentElement.lang = htmlLang();
registerStudioIcons();
trackInputModality();

function PreviewWindow(): React.JSX.Element | null {
  const [state, setState] = useState<Subscription<PreviewState | null>>({ phase: 'read', value: null });
  useEffect(() => {
    let current: Subscription<PreviewState | null> = { phase: 'read', value: null };
    const apply = (kind: 'read' | 'push' | 'close', next: PreviewState | null): void => {
      current = updateSubscription(current, kind, next, next === null || current.value === null || next.revision >= current.value.revision);
      if (current.phase !== 'closed') setState(current);
    };
    const off = window.studioPreview.onState(next => apply('push', next));
    void window.studioPreview.state().then(first => apply('read', first));
    return () => { apply('close', current.value); off(); };
  }, []);
  return state.value === null ? null : <Preview state={state.value} onAction={action => window.studioPreview.act(action)} />;
}

const container = document.getElementById('root');
if (container === null) throw new Error('#root missing from preview.html');
createRoot(container).render(<StrictMode><AstryxLanguage><RegionErrorBoundary region="preview"><PreviewWindow /></RegionErrorBoundary></AstryxLanguage></StrictMode>);
