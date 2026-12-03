import { useStore } from '@xyflow/react';
import { Button } from '@astryxdesign/core/Button';
import { Center } from '@astryxdesign/core/Center';

import { t } from '@studio/i18n';
import { usePanelCover } from './panelCover.js';
import { RecenterIcon } from '../icons/glyphs.js';
import { useCameraControls } from './camera.js';
import { hasVisibleNodes } from './visibility.js';

function shouldShow(state: {
  nodes: readonly { position: { x: number; y: number }; width?: number | null; height?: number | null }[];
  transform: readonly [number, number, number];
  width: number;
  height: number;
}): boolean {
  const { nodes, transform, width, height } = state;
  return nodes.length > 0 && !hasVisibleNodes(nodes, transform, { width, height });
}

export function RecenterButton(): React.JSX.Element | null {
  const showButton = useStore(shouldShow);
  const { fitAll } = useCameraControls();
  const cover = usePanelCover();

  if (!showButton) return null;

  return (
    <Center
      style={{
        position: 'absolute',
        insetBlock: 0,
        insetInlineStart: cover.start,
        insetInlineEnd: cover.end,
        pointerEvents: 'none',
      }}
    >
      <Button
        variant="secondary"
        size="lg"
        label={t('canvas.recenter')}
        icon={<RecenterIcon />}
        onClick={fitAll}
        data-testid="canvas-recenter"
        style={{ pointerEvents: 'auto', cornerShape: 'superellipse(1.5)' } as React.CSSProperties}
      />
    </Center>
  );
}
