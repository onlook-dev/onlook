// Menu labels are Title Case (macOS menus), the pill sentence case: separate keys, not one string (ONL-1844).

import { isDiskFull, type UpdateState, type UpdateStatus } from '@studio/events';
import type { StringKey } from './strings.js';

export interface StatusPresentation {
  menu: { key: StringKey; enabled: boolean };
  pill: StringKey | null;
}

export const UPDATE_PRESENTATION = {
  unsupported: { menu: { key: 'menu.update.unavailable', enabled: false }, pill: null },
  idle: { menu: { key: 'menu.update.check', enabled: true }, pill: null },
  checking: {
    menu: { key: 'menu.update.checking', enabled: false },
    pill: 'topbar.update.checking',
  },
  available: { menu: { key: 'menu.update.found', enabled: false }, pill: 'topbar.update.available' },
  downloading: {
    menu: { key: 'menu.update.downloadingPercent', enabled: false },
    pill: 'topbar.update.downloading',
  },
  downloaded: {
    menu: { key: 'menu.update.downloaded', enabled: false },
    pill: 'topbar.update.ready',
  },
  'up-to-date': {
    menu: { key: 'menu.update.upToDate', enabled: false },
    pill: 'topbar.update.upToDate',
  },
  error: { menu: { key: 'menu.update.check', enabled: true }, pill: 'topbar.update.failed' },
} satisfies Record<UpdateStatus, StatusPresentation>;

export function presentation(status: UpdateStatus, message?: string): StatusPresentation {
  if (status === 'error' && message === 'UPDATE_AUTHORIZATION_DENIED') {
    return { menu: UPDATE_PRESENTATION.error.menu, pill: 'topbar.update.authorizationDenied' };
  }
  if (status === 'error' && isDiskFull(message)) {
    return { menu: UPDATE_PRESENTATION.error.menu, pill: 'topbar.update.diskFull' };
  }
  return UPDATE_PRESENTATION[status];
}

export interface UpdateMenuRow {
  label: StringKey;
  /** Fills `{percent}` in the label that carries one. */
  percent: number;
  isDisabled?: true;
}

/** The one answer to what an update row reads and whether it is live, spread straight into the row each menu draws. A row that ignored it read "Check for Updates…" on a build that cannot update (ONL-3185). An undefined state is a renderer that has not heard from main yet, or whose read was refused: it names a check and offers none, because a press nothing can take is the defect itself. */
export function menuRow(state: UpdateState | undefined): UpdateMenuRow {
  if (state === undefined) return { label: UPDATE_PRESENTATION.idle.menu.key, percent: 0, isDisabled: true };
  const { key, enabled } = presentation(state.status).menu;
  return { label: key, percent: state.percent ?? 0, ...(enabled ? {} : { isDisabled: true }) };
}

/** A check and its all-clear are the user's answer, not news: unasked they widen the band for nothing (ONL-2620). */
const ONLY_WHEN_ASKED: readonly UpdateStatus[] = ['checking', 'up-to-date'];

/** The one decision on whether the band carries a pill at all; `null` is no pill. */
export function pillKey(state: UpdateState): StringKey | null {
  if (state.requested !== true && ONLY_WHEN_ASKED.includes(state.status)) return null;
  return presentation(state.status, state.message).pill;
}
