import { PICKER_INK, type OutsideAgentPresence } from '@studio/events';

/** Only once the drawn cursor rests on the Frame, so the box never runs ahead of the cursor. */
export function agentOutlineFor(presence: OutsideAgentPresence | null, landedMove: number | null, frameId: string): string | null {
  const target = presence?.target ?? null;
  if (presence === null || target === null) return null;
  if (presence.parked || landedMove !== presence.move || target.nodeId !== frameId) return null;
  return target.selector ?? null;
}

/** The canvas teal as a value: the guest page cannot read Onlook's CSS variables. */
export function agentInk(): string {
  const probe = document.createElement('div');
  probe.setAttribute('data-accent', 'canvas');
  probe.style.display = 'none';
  document.body.appendChild(probe);
  const ink = getComputedStyle(probe).getPropertyValue('--color-accent').trim();
  probe.remove();
  return ink === '' ? PICKER_INK : ink;
}
