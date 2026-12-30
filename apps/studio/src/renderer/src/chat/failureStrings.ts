import type { ChatFailureStrings, ChatLoadFailureStrings } from '@studio/chat-ui';
import { t } from '@studio/i18n';
import { formatReset } from './limitCopy.js';

/** `{when}` and `{status}` survive this pass unsubstituted; the row's `fill()` takes them (ONL-2903). */
export function failureStrings(agent: string, other: string): ChatFailureStrings {
  return {
    limitTitle: t('chat.error.limit.title', { agent }),
    limitSession: t('chat.error.limit.session', { agent }),
    limitUntil: t('chat.error.limit.until', { agent }),
    limitWeekly: t('chat.error.limit.weekly', { agent }),
    limitUnknown: t('chat.error.limit.unknown', { agent }),
    limitSwitch: t('chat.error.limit.switch', { other }),
    retryAt: t('chat.error.limit.retryAt'),
    tooManyTitle: t('chat.error.tooMany.title', { agent }),
    tooManyBody: t('chat.error.tooMany.body', { agent }),
    tooManyStatus: t('chat.error.tooMany.status', { agent }),
    billingTitle: t('chat.error.billing.title', { agent }),
    billingBody: t('chat.error.billing.body', { agent }),
    billingOpen: t('chat.error.billing.open', { agent }),
    keyTitle: t('chat.error.key.title', { agent }),
    keyBody: t('chat.error.key.body', { agent }),
    serviceTitle: t('chat.error.service.title', { agent }),
    serviceStatus: t('chat.error.service.status', { agent }),
    serviceBody: t('chat.error.service.body', { agent }),
    crashTitle: t('chat.error.crash.title', { agent }),
    crashBody: t('chat.error.crash.body', { agent }),
    failedTitle: t('chat.error.failed.title', { agent }),
    failedBody: t('chat.error.failed.body', { agent }),
    useOther: t('chat.error.useOther', { other }),
    line: {
      overloaded: t('chat.failureLine.overloaded'),
      serviceStatus: t('chat.failureLine.serviceStatus'),
      service: t('chat.failureLine.service'),
      stoppedStatus: t('chat.failureLine.stoppedStatus'),
      stopped: t('chat.failureLine.stopped'),
      lostOverloaded: t('chat.failureLine.lostOverloaded', { agent }),
      lostStatus: t('chat.failureLine.lostStatus', { agent }),
      lost: t('chat.failureLine.lost', { agent }),
      partOverloaded: t('chat.failureLine.partOverloaded', { agent }),
      partStatus: t('chat.failureLine.partStatus', { agent }),
      part: t('chat.failureLine.part', { agent }),
      landedFile: t('chat.failureLine.landedFile'),
      landedChange: t('chat.failureLine.landedChange'),
      continueHint: t('chat.failureLine.continueHint'),
      retryHint: t('chat.failureLine.retryHint'),
      cutOff: t('chat.failureLine.cutOff'),
      continue: t('chat.failureLine.continue'),
      stoppedHere: t('chat.failureLine.stoppedHere'),
      notNow: t('chat.failureLine.notNow'),
      crashReason: t('chat.failureLine.crashReason', { agent }),
      crashRetry: t('chat.failureLine.crashRetry'),
      failedReason: t('chat.failureLine.failedReason', { agent }),
      failedRetry: t('chat.failureLine.failedRetry'),
      signedOut: t('chat.failureLine.signedOut', { agent }),
      signInRejected: t('chat.failureLine.signInRejected', { agent }),
      signedOutDetail: t('chat.failureLine.signedOutDetail', { agent }),
      signIn: t('chat.failureLine.signIn'),
      noticeBilling: t('chat.errorNotice.billing', { agent }),
      noticeLimitSession: t('chat.errorNotice.limitSession', { agent }),
      noticeLimitUntil: t('chat.errorNotice.limitUntil', { agent }),
      noticeLimitWeekly: t('chat.errorNotice.limitWeekly', { agent }),
      noticeLimitUnknown: t('chat.errorNotice.limitUnknown', { agent }),
      noticeSwitch: t('chat.errorNotice.switch', { other }),
      tooMany: t('chat.failureLine.tooMany', { agent }),
      tooManyStatus: t('chat.failureLine.tooManyStatus', { agent }),
    },
    formatWhen: (at, now, weekday) => formatReset(at, now, undefined, weekday),
  };
}

export function loadFailureStrings(): ChatLoadFailureStrings {
  return {
    title: t('chat.loadFailed.title'),
    body: t('chat.loadFailed.body'),
    newChat: t('chat.loadFailed.newChat'),
    retry: t('chat.loadFailed.retry'),
  };
}
