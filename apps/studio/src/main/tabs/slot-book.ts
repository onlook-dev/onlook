import { GIT_PILL_SHIPPED_DEFAULTS, type ChromeSlots } from '@studio/events';

import type { TabPurpose } from './purpose.js';

export function slotsForSession(slots: ChromeSlots, hasSession: boolean): ChromeSlots {
  return hasSession ? slots : { blendsIntoScreen: true, tabsHidden: true };
}

type SlotState =
  | { phase: 'frozen'; owner?: number; slots?: ChromeSlots }
  | { phase: 'thawing' | 'live'; owner: number; slots?: ChromeSlots };

export class SlotBook {
  private readonly byTab = new Map<string, SlotState>();

  adopt(tabId: string, owner: number): void {
    const slots = this.byTab.get(tabId)?.slots;
    this.byTab.set(tabId, { phase: 'thawing', owner, ...(slots === undefined ? {} : { slots }) });
  }

  freeze(tabId: string, owner: number): void {
    const current = this.byTab.get(tabId);
    if (current === undefined || current.phase === 'frozen' || current.owner !== owner) return;
    this.byTab.set(tabId, { ...current, phase: 'frozen' });
  }

  resume(tabId: string, owner: number): void {
    const current = this.byTab.get(tabId);
    if (current === undefined || current.owner !== owner || current.slots === undefined) return;
    this.byTab.set(tabId, { phase: 'live', owner, slots: current.slots });
  }

  record(tabId: string, owner: number, slots: ChromeSlots, phase: 'thawing' | 'live' = 'live'): boolean {
    const current = this.byTab.get(tabId);
    if (current === undefined || current.phase === 'frozen' || current.owner !== owner) return false;
    this.byTab.set(tabId, phase === 'live' ? { phase, owner, slots } : { ...current, phase });
    return true;
  }

  rekey(from: string, to: string): void {
    const current = this.byTab.get(from);
    this.byTab.delete(from);
    this.byTab.delete(to);
    if (current !== undefined) this.byTab.set(to, { phase: 'frozen', ...(current.slots === undefined ? {} : { slots: current.slots }) });
  }

  forget(tabId: string): void {
    this.byTab.delete(tabId);
  }

  /** The renderer that published the band on screen, and only while it still owns the Tab: a thawing one has published nothing yet. */
  settledOwner(tabId: string): number | undefined {
    const current = this.byTab.get(tabId);
    return current?.phase === 'live' ? current.owner : undefined;
  }

  forTab(tabId: string, purpose: TabPurpose, hasReachedProduct: boolean): ChromeSlots {
    if (!hasReachedProduct) return { blendsIntoScreen: true };
    const recorded = this.byTab.get(tabId)?.slots;
    if (recorded !== undefined) return recorded;
    return purpose === 'project' ? scaffold() : { showFolder: true };
  }
}

/** No `rails` and no `git`: both toggles take their inert look, and a reserved pill would answer a press on a Canvas nobody can see (ONL-3777). */
export function previewSlots(): ChromeSlots {
  return { showFolder: true };
}

/** The git pill is reserved in its first-paint form, not absent, so the cluster never reflows. */
function scaffold(): ChromeSlots {
  return {
    showFolder: true,
    rails: { left: false, right: false },
    git: { defaults: GIT_PILL_SHIPPED_DEFAULTS, isWorking: false, canSubmit: false },
  };
}
