import { describe, expect, it } from 'bun:test';
import { agentSetupCardVisible, projectsFootCard } from './agentSetupCta.js';

const shown = { isEnabled: true, isPrimed: true, isResolved: false, isResolvedInSession: false };

describe('the agent setup card on the Projects screen (ONL-3480)', () => {
  it('shows once settings have answered, while the feature is on and the card is unresolved', () => {
    expect(agentSetupCardVisible(shown)).toBe(true);
    expect(agentSetupCardVisible({ ...shown, isEnabled: false })).toBe(false);
    expect(agentSetupCardVisible({ ...shown, isPrimed: false })).toBe(false);
    expect(agentSetupCardVisible({ ...shown, isResolved: true })).toBe(false);
    expect(agentSetupCardVisible({ ...shown, isResolvedInSession: true })).toBe(false);
  });

  it('takes the foot of the sidebar alone when the discover card also qualifies', () => {
    expect(projectsFootCard({ agentSetup: true, discover: true })).toBe('agent-setup');
    expect(projectsFootCard({ agentSetup: false, discover: true })).toBe('discover');
    expect(projectsFootCard({ agentSetup: false, discover: false })).toBeUndefined();
  });
});
