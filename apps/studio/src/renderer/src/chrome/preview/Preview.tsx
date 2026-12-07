import { useState } from 'react';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Button } from '@astryxdesign/core/Button';
import { PREVIEW_TAB_HEIGHT, PREVIEW_TOOLBAR_HEIGHT, normalizeDevUrl, previewUrl, type PreviewAction, type PreviewState } from '@studio/events';
import { t } from '@studio/i18n';
import { BackIcon, ForwardIcon, OpenExternalIcon, ReloadIcon, PlayGlyph, CloseSmallIcon } from '../../icons/glyphs.js';
import './preview.css';
import '../chrome.css';

interface PreviewProps {
  state: PreviewState;
  onAction: (action: PreviewAction) => void;
}

type Address = { phase: 'resting' } | { phase: 'editing'; draft: string };

export function Preview({ state, onAction }: PreviewProps): React.JSX.Element {
  const [address, setAddress] = useState<Address>({ phase: 'resting' });
  return (
    <main className="preview-surface" data-testid="preview-controls" data-phase={state.phase}>
      {state.placement === 'detached' && <header className="preview-tab-bar region-drag" style={{ height: PREVIEW_TAB_HEIGHT }}>
        <div className="preview-tab region-no-drag" role="tab" aria-selected="true">
          <Icon icon={PlayGlyph} size="sm" className="preview-play" />
          <span className="preview-tab-name">{state.name}</span>
          <IconButton size="sm" variant="ghost" label={t('frame.preview.close')} icon={<Icon icon={CloseSmallIcon} size="sm" />} onClick={() => onAction({ kind: 'close' })} />
        </div>
      </header>}
      <nav className="preview-toolbar" aria-label={t('frame.preview.title')} style={{ height: PREVIEW_TOOLBAR_HEIGHT }}>
        <IconButton size="sm" variant="ghost" label={t('frame.nav.back')} isDisabled={!state.canGoBack} icon={<Icon icon={BackIcon} size="sm" />} onClick={() => onAction({ kind: 'back' })} />
        <IconButton size="sm" variant="ghost" label={t('frame.nav.forward')} isDisabled={!state.canGoForward} icon={<Icon icon={ForwardIcon} size="sm" />} onClick={() => onAction({ kind: 'forward' })} />
        <IconButton size="sm" variant="ghost" label={t('frame.nav.reload')} icon={<Icon icon={ReloadIcon} size="sm" />} onClick={() => onAction({ kind: 'reload' })} />
        <form className="preview-address-form" onSubmit={event => {
          event.preventDefault();
          const input = event.currentTarget.elements.namedItem('address');
          if (!(input instanceof HTMLInputElement)) return;
          const normalized = normalizeDevUrl(input.value);
          const url = normalized === null ? undefined : previewUrl(normalized);
          if (url === undefined) { input.setCustomValidity(t('frame.preview.invalidAddress')); input.reportValidity(); return; }
          onAction({ kind: 'navigate', url });
          input.blur();
          setAddress({ phase: 'resting' });
        }}>
          <input
            name="address"
            className="preview-address"
            aria-label={t('frame.url.label')}
            value={address.phase === 'editing' ? address.draft : state.url}
            spellCheck={false}
            autoComplete="off"
            onFocus={event => { setAddress({ phase: 'editing', draft: state.url }); event.currentTarget.select(); }}
            onChange={event => { event.currentTarget.setCustomValidity(''); setAddress({ phase: 'editing', draft: event.currentTarget.value }); }}
            onBlur={event => { event.currentTarget.setCustomValidity(''); setAddress({ phase: 'resting' }); }}
            onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.currentTarget.setCustomValidity(''); event.currentTarget.blur(); setAddress({ phase: 'resting' }); } }}
          />
        </form>
        <output className="preview-load-status">{state.phase === 'loading' ? t('frame.preview.loading') : ''}</output>
        <IconButton size="sm" variant="ghost" label={t(state.placement === 'attached' ? 'frame.preview.detach' : 'frame.preview.attach')}
          data-testid="preview-transfer" icon={<Icon icon={OpenExternalIcon} size="sm" />} onClick={() => onAction({ kind: state.placement === 'attached' ? 'detach' : 'attach' })} />
      </nav>
      {state.phase === 'failed' && <section className="preview-error" role="alert">
        <h1>{t('frame.preview.failed')}</h1>
        <p>{t('frame.preview.failedDetail')}</p>
        <Button size="sm" variant="secondary" label={t('frame.nav.reload')} onClick={() => onAction({ kind: 'reload' })} />
      </section>}
    </main>
  );
}
