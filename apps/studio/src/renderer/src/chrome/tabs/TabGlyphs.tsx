import { Icon } from '@astryxdesign/core/Icon';
import { CloseSmallIcon, PlayGlyph } from '../../icons/glyphs.js';

export function PreviewPlay(): React.JSX.Element {
  return <Icon icon={PlayGlyph} size="xsm" color="primary" data-testid="tab-preview-play" style={{ flexShrink: 0 }} />;
}

export function TabCloseGlyph(): React.JSX.Element {
  return <Icon icon={CloseSmallIcon} size="lg" color="inherit" data-testid="tab-close-glyph" />;
}
