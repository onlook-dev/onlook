import { useSyncExternalStore, type ReactNode } from 'react';

export interface ComposerSource {
  getSnapshot: () => string;
  subscribe: (listener: () => void) => () => void;
}

export function ComposerValue({ source, children }: { source: ComposerSource; children: (value: string) => ReactNode }): ReactNode {
  const value = useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot);
  return children(value);
}
