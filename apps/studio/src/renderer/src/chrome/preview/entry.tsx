import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { PreviewState } from '@studio/events';
import { htmlLang } from '@studio/i18n';
import { AstryxLanguage } from '../../AstryxLanguage.js';
import { registerStudioIcons } from '../../icons/registry.js';
import { trackInputModality } from '../../inputModality.js';
import { Preview } from './Preview.js';
import '../../styles.css';
import '../chrome.css';

document.documentElement.lang = htmlLang();
registerStudioIcons();
trackInputModality();

function PreviewWindow(): React.JSX.Element | null {
  const [state, setState] = useState<PreviewState | null>(null);
  useEffect(() => {
    let phase: 'reading' | 'live' | 'closed' = 'reading';
    const off = window.studioPreview.onState(next => {
      if (phase === 'closed') return;
      phase = 'live';
      setState(current => current === null || next.revision >= current.revision ? next : current);
    });
    void window.studioPreview.state().then(first => {
      if (phase === 'reading') setState(first);
    });
    return () => { phase = 'closed'; off(); };
  }, []);
  return state === null ? null : <Preview state={state} onAction={action => window.studioPreview.act(action)} />;
}

const container = document.getElementById('root');
if (container === null) throw new Error('#root missing from preview.html');
createRoot(container).render(<StrictMode><AstryxLanguage><PreviewWindow /></AstryxLanguage></StrictMode>);
