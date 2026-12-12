import { failureOwner, isDiskFull } from '@studio/events';
import { captureError, type ErrorOwner } from '../errors/index.js';
import { messageOf } from '../errors/message.js';
import { capture } from '../telemetry/index.js';

const NETWORK_CODE = /^net::(ERR_[A-Z0-9_]+)/;
const AUTHORIZATION_CODE = /\bOSStatus(?: error)?\s+(-6000[56])\b/i;
const SOCKET_CODES = new Set(['ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE']);
const NS_FILE_WRITE_OUT_OF_SPACE = 640;

function cocoaDiskFull(error: unknown): boolean {
  try {
    return error !== null && typeof error === 'object' && 'code' in error && error.code === NS_FILE_WRITE_OUT_OF_SPACE
      && 'domain' in error && error.domain === 'NSCocoaErrorDomain';
  } catch {
    return false;
  }
}

export function updateDiskFull(error: unknown): boolean {
  return isDiskFull(error) || cocoaDiskFull(error);
}

/** The updater's retry and its failure owner read one predicate, so a socket drop cannot be transient to one and ours to the other (ONL-3385). */
export function updateSocketFailure(error: unknown): boolean {
  const code = error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined;
  if (typeof code === 'string' && SOCKET_CODES.has(code)) return true;
  return error instanceof Error && error.message === 'socket hang up';
}

export function updateAuthorizationDenied(error: unknown): boolean {
  if (error !== null && typeof error === 'object' && 'code' in error && (error.code === -60005 || error.code === '-60005')) return true;
  return /(?:^|[\s(（])(?:OSStatus[^\d/\\\r\n]{0,32}|Code\s*=\s*)-60005[.。]?[)）]*(?=$|[\s"',;:]|[.。](?=$|\s))/i.test(messageOf(error));
}

export function updateHttpStatus(error: unknown): number | undefined {
  if (error !== null && typeof error === 'object' && 'statusCode' in error && typeof error.statusCode === 'number') {
    return error.statusCode;
  }
  const message = messageOf(error);
  const status = /^(?:HttpError: )?(\d{3})\b/.exec(message)?.[1]
    ?? /^Cannot download "[^"\n]+", status (\d{3})\b/.exec(message)?.[1];
  return status === undefined ? undefined : Number(status);
}

export function updateFailureOwner(error: unknown): ErrorOwner {
  const status = updateHttpStatus(error);
  if (status === 403 || (status !== undefined && status >= 500 && status <= 599)) return 'environment';
  if (updateAuthorizationDenied(error) || AUTHORIZATION_CODE.test(messageOf(error))) return 'environment';
  if (/^Code signature at URL .+ did not pass validation\b/i.test(messageOf(error))) return 'environment';
  if (NETWORK_CODE.test(messageOf(error))) return 'environment';
  if (updateSocketFailure(error)) return 'environment';
  if (messageOf(error).startsWith('Cannot update while running on a read-only volume.')) return 'environment';
  if (cocoaDiskFull(error)) return 'environment';
  return failureOwner(error);
}

export function updateFailureReason(error: unknown): string {
  if (updateAuthorizationDenied(error)) return 'authorization-denied';
  if (AUTHORIZATION_CODE.test(messageOf(error))) return 'authorization-canceled';
  return NETWORK_CODE.exec(messageOf(error))?.[1] ?? 'other';
}

export type UpdateFailureStage = 'check' | 'download' | 'install';

export function reportUpdateFailure(stage: UpdateFailureStage, error: unknown): void {
  captureError(error, { owner: updateFailureOwner(error), subsystem: 'updater' });
  capture('update_check_failed', { stage, reason: updateFailureReason(error) });
}
