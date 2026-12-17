import { expect, it } from 'bun:test';
import { previewClaimUrl } from './server.js';

it('resolves port claims and preserves manual and detected URLs', () => {
  expect(previewClaimUrl({ kind: 'port', port: 3000 })).toBe('http://localhost:3000');
  for (const kind of ['manual', 'detected'] as const) {
    expect(previewClaimUrl({ kind, port: 3000, url: 'https://web.localhost/design?mode=dark' })).toBe('https://web.localhost/design?mode=dark');
  }
});
