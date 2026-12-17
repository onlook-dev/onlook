import { previewUrl } from '@studio/events';
import { portHeldByOtherProject } from '../server/book.js';

const previews = new WeakMap<object, string>();

export function registerPreviewPage(contents: object, worktreePath: string): void {
  previews.set(contents, worktreePath);
}

export function previewPageAllows(contents: object, url: string): boolean {
  const worktreePath = previews.get(contents);
  return worktreePath !== undefined && previewUrl(url) !== undefined && !portHeldByOtherProject(worktreePath, url);
}
