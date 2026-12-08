import { useEffect, useReducer } from 'react';
import type { ConnectorInventory } from '@studio/events';

interface ReviewedProjects { scope: string; definitions: ReadonlyMap<string, string> }
interface InventoryEvent { scope: string; inventory?: ConnectorInventory }

export function reviewedProjectConnectors(previous: ReviewedProjects, { scope, inventory }: InventoryEvent): ReviewedProjects {
  if (previous.scope === scope && inventory === undefined) return previous;
  const definitions = new Map<string, string>();
  for (const server of inventory?.servers ?? []) {
    if (server.project && (server.project.enabled || (previous.scope === scope && previous.definitions.get(server.id) === server.project.fingerprint))) definitions.set(server.id, server.project.fingerprint);
  }
  if (previous.scope === scope && previous.definitions.size === definitions.size && [...definitions].every(([id, fingerprint]) => previous.definitions.get(id) === fingerprint)) return previous;
  return { scope, definitions };
}

export function useReviewedProjectConnectors(scope: string, inventory: ConnectorInventory | undefined): ReadonlyMap<string, string> | undefined {
  const [state, dispatch] = useReducer(reviewedProjectConnectors, { scope, definitions: new Map<string, string>() });
  useEffect(() => { dispatch({ scope, inventory }); }, [scope, inventory]);
  return state.scope === scope ? state.definitions : undefined;
}
