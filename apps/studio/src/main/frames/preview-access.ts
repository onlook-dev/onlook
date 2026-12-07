import { previewUrl } from '@studio/events';

const previews = new WeakSet<object>();

export function registerPreviewPage(contents: object): void {
  previews.add(contents);
}

export function previewPageAllows(contents: object, url: string): boolean {
  return previews.has(contents) && previewUrl(url) !== undefined;
}
