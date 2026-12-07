import type { StudioTab } from './Tab.js';

export function projectIndex(tabs: readonly StudioTab[], id: string, toIndex: number): number {
  const order = tabs.filter(tab => tab.id !== id);
  const moving = tabs.find(tab => tab.id === id);
  if (moving === undefined) return toIndex;
  order.splice(toIndex, 0, moving);
  return order.filter(tab => tab.purpose !== 'preview').findIndex(tab => tab.id === id);
}
