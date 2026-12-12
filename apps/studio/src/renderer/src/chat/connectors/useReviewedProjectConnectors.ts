import { useState } from 'react';
import type { ConnectorInventory } from '@studio/events';

interface ReviewedProjects { scope: string; definitions: ReadonlyMap<string, string> }
interface InventoryEvent { scope: string; inventory?: ConnectorInventory }

export function reviewedProjectConnectors(previous: ReviewedProjects, { scope, inventory }: InventoryEvent): ReviewedProjects {
  if (previous.scope === scope && inventory === undefined) return previous;
  const definitions = new Map<string, string>();
  for (const server of inventory?.servers ?? []) {
    if (!server.project) continue;
    const fingerprint = server.project.enabled ? server.project.fingerprint : previous.scope === scope ? previous.definitions.get(server.id) : undefined;
    if (fingerprint !== undefined) definitions.set(server.id, fingerprint);
  }
  if (previous.scope === scope && previous.definitions.size === definitions.size && [...definitions].every(([id, fingerprint]) => previous.definitions.get(id) === fingerprint)) return previous;
  return { scope, definitions };
}

export function useReviewedProjectConnectors(scope: string, inventory: ConnectorInventory | undefined): ReadonlyMap<string, string> | undefined {
  const [state, setState] = useState<ReviewedProjects>(() => ({ scope, definitions: new Map<string, string>() }));
  const reviewed = reviewedProjectConnectors(state, { scope, inventory });
  if (reviewed !== state) setState(reviewed);
  return reviewed.definitions;
}
