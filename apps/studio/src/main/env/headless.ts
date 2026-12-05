import { devSwitches } from './dev-switches.js';

/** `STUDIO_BACKGROUNDING=person` leaves a never-shown window drawing nothing, as a person's hidden window does (ONL-3479). */
export function headlessChromiumSwitches(agentHeadless: string | undefined, backgrounding: string | undefined): string[] {
  if (agentHeadless === undefined || backgrounding === 'person') return [];
  return ['disable-renderer-backgrounding', 'disable-backgrounding-occluded-windows'];
}

/** True when main launched with the switches above, so a hidden or covered view still draws. */
export function hiddenViewsDraw(switches: Pick<typeof devSwitches, 'agentHeadless' | 'backgrounding'> = devSwitches): boolean {
  return headlessChromiumSwitches(switches.agentHeadless, switches.backgrounding).length > 0;
}
