import { expect, it } from 'bun:test';
import { previewBlob, previewImages } from './previewImages.js';

it('decodes PNG transport bytes into a Blob and gives display its own object URL', async () => {
  const picture = previewImages.create('data:image/png;base64,Zm9v');
  expect(picture.image).toStartWith('blob:');
  expect(picture.blob.type).toBe('image/png');
  expect(picture.blob.size).toBe(3);
  expect(await picture.blob.text()).toBe('foo');
  previewImages.revoke(picture.image);
});

it('reuses a stored Blob but creates a fresh display URL for a reload', () => {
  const blob = new Blob(['preview'], { type: 'image/png' });
  const first = previewImages.create(blob);
  const second = previewImages.create(blob);
  expect(first.blob).toBe(blob);
  expect(second.blob).toBe(blob);
  expect(second.image).not.toBe(first.image);
  previewImages.revoke(first.image);
  previewImages.revoke(second.image);
});

it('rejects non-PNG transport and malformed base64 before allocating a URL', () => {
  expect(() => previewBlob('data:text/html;base64,Zm9v')).toThrow();
  expect(() => previewBlob('data:image/png;base64,???')).toThrow();
});
