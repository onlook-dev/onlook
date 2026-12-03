import type { BackgroundEventKind, NoticeKind } from '@studio/events';
import { t, type StringKey } from './index.js';

const EVENT_KEYS = {
  finished: 'notifications.event.finished',
  failed: 'notifications.event.failed',
  question: 'notifications.event.question',
  approval: 'notifications.event.approval',
} satisfies Record<BackgroundEventKind, StringKey>;

/** A ready line's slot always holds a repository's full name, so it fills its own (ONL-3182). */
export function notificationLine(kind: NoticeKind, name: string): string {
  return kind === 'ready' ? t('github.ready', { repository: name }) : t(EVENT_KEYS[kind], { name });
}

const ACTION_KEYS = {
  finished: 'notifications.action.view',
  failed: 'notifications.action.view',
  question: 'notifications.action.answer',
  approval: 'notifications.action.review',
  ready: 'notifications.open',
} satisfies Record<NoticeKind, StringKey>;

export function notificationAction(kind: NoticeKind): string {
  return t(ACTION_KEYS[kind]);
}

/** Background events name the Project as its Tab shows it; only a ready line names the repository (ONL-3175). */
export function noticeName(notice: { kind: NoticeKind; name: string; repository?: string }): string {
  return notice.kind === 'ready' ? notice.repository ?? notice.name : notice.name;
}
