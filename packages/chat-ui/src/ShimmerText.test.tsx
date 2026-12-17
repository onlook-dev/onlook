import { expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ShimmerText } from './ShimmerText.js';

function layers(markup: string): string {
  const wrapper = markup.indexOf('studio-shimmer-wrapper');
  expect(wrapper).toBeGreaterThan(-1);
  return markup.slice(wrapper);
}

it('restates a break rule on both shimmering layers, which set their own by class (ONL-3650)', () => {
  const markup = renderToStaticMarkup(
    <ShimmerText isActive maxLines={2} style={{ wordBreak: 'auto-phrase', overflowWrap: 'normal' }}>
      Onboarding
    </ShimmerText>,
  );
  expect(layers(markup).match(/overflow-wrap:\s*normal/g)).toHaveLength(3);
  expect(layers(markup).match(/word-break:\s*auto-phrase/g)).toHaveLength(3);
});

it('leaves a resting label with the caller style on its one Text', () => {
  const markup = renderToStaticMarkup(
    <ShimmerText isActive={false} maxLines={2} style={{ overflowWrap: 'normal' }}>
      Onboarding
    </ShimmerText>,
  );
  expect(markup).toContain('overflow-wrap:normal');
  expect(markup).not.toContain('studio-shimmer-wrapper');
});
