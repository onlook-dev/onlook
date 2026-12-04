import { readFileSync } from 'node:fs';
import { expect, test } from 'bun:test';
import { LAYER } from '../overlay/layers.js';

const source = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');

test('panel limits use the normal bounds without measuring the mode switch', () => {
  const text = source.slice(source.indexOf('const panelResizeConfig'), source.indexOf('const designs'));
  expect(text).toContain('minSizePx: PANEL_LIMITS[panel].min');
  expect(text).toContain('maxSizePx: PANEL_LIMITS[panel].max');
  expect(text).not.toContain('clearance');
  expect(source).not.toContain('useSwitchClearance');
});

test('the mode switch belongs to the canvas stacking context beneath both panels', () => {
  const canvas = source.slice(source.indexOf('data-testid="canvas-region"'), source.indexOf('<TipsToast />'));
  expect(canvas).toStartWith('data-testid="canvas-region"\n          style={{ position: \'absolute\', inset: 0, zIndex: LAYER.base }}');
  expect(canvas).toContain('<CanvasModeSwitch />\n          </Stack>\n        </Stack>');
  const panels = source.slice(source.indexOf('const panelStyle'), source.indexOf('const resizePhase'));
  expect(panels).toContain('zIndex: LAYER.raised');
  expect(LAYER.base).toBeLessThan(LAYER.raised);
  expect(source.match(/style=\{panelStyle\('(left|right)'\)\}/g)).toHaveLength(2);
});
