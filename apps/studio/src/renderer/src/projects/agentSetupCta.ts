export function agentSetupCardVisible(state: { isEnabled: boolean; isPrimed: boolean; isResolved: boolean; isResolvedInSession: boolean }): boolean {
  return state.isEnabled && state.isPrimed && !state.isResolved && !state.isResolvedInSession;
}

export type ProjectsFootCard = 'agent-setup' | 'discover';

export function projectsFootCard(visible: { agentSetup: boolean; discover: boolean }): ProjectsFootCard | undefined {
  if (visible.agentSetup) return 'agent-setup';
  return visible.discover ? 'discover' : undefined;
}
