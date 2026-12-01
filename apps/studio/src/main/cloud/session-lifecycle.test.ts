import { expect, test } from 'bun:test';
import type { StudioIdentity } from '@studio/events';
import { createSessionLifecycle } from './session-lifecycle.js';

const first: StudioIdentity = { source: 'provider', subject: 'account-a', email: 'a@example.test' };
const second: StudioIdentity = { source: 'provider', subject: 'account-b', email: 'b@example.test' };

test('same-account identities and token refreshes retain the sync session and its owner', () => {
  const calls: boolean[] = [];
  const session = createSessionLifecycle((present) => { calls.push(present); });
  session.reportSession(true, first);
  const owner = session.owner();
  expect(session.reportIdentity({ ...first, email: 'updated@example.test' }, true)).toBe(false);
  session.reportSession(true, first);
  expect(calls).toEqual([true]);
  expect(session.current(owner)).toBe(true);
});

test('a different subject replaces the session once and sign-out invalidates its owner', () => {
  const calls: boolean[] = [];
  const session = createSessionLifecycle((present) => { calls.push(present); });
  session.reportSession(true, first);
  const original = session.owner();
  expect(session.reportIdentity(second, true)).toBe(true);
  expect(session.current(original)).toBe(false);
  expect(calls).toEqual([true, false, true]);
  session.reportSession(true, second);
  const replacement = session.owner();
  session.signOut();
  session.reportSession(false, null);
  expect(session.current(replacement)).toBe(false);
  expect(calls).toEqual([true, false, true, false]);
});

test('an identity gaining its subject enriches the session without replacing it', () => {
  const calls: boolean[] = [];
  const session = createSessionLifecycle((present) => { calls.push(present); });
  session.reportSession(true, { source: 'provider', email: first.email });
  const owner = session.owner();
  expect(session.reportIdentity(first, true)).toBe(false);
  expect(session.current(owner)).toBe(true);
  expect(calls).toEqual([true]);
  session.reportIdentity(second, true);
  expect(calls).toEqual([true, false, true]);
});

test('an ended session ignores token reports until a fresh sign-in identity arrives', () => {
  const calls: boolean[] = [];
  const session = createSessionLifecycle((present) => { calls.push(present); });
  session.reportSession(true, first);
  session.end();
  session.reportSession(true, first);
  session.reportSession(false, null);
  expect(session.ended()).toBe(true);
  expect(calls).toEqual([true, false]);
  session.reportIdentity(first, true);
  expect(session.ended()).toBe(false);
  expect(calls).toEqual([true, false, true]);
});

test('unavailable sessions and manual identities cannot retain a provider session', () => {
  const calls: boolean[] = [];
  const session = createSessionLifecycle((present) => { calls.push(present); });
  session.reportSession(true, first);
  session.reportSession(false, first);
  session.reportSession(true, first);
  session.reportIdentity({ source: 'manual', email: 'local@example.test' }, true);
  expect(calls).toEqual([true, false, true, false]);
  expect(session.signedIn()).toBe(false);
});

test('disposal invalidates pending work and rejects every later session event', () => {
  const calls: boolean[] = [];
  const session = createSessionLifecycle((present) => { calls.push(present); });
  session.reportSession(true, first);
  const owner = session.owner();
  session.dispose();
  session.reportSession(true, second);
  expect(session.reportIdentity(second, true)).toBe(false);
  session.signOut();
  session.end();
  session.dispose();
  expect(session.current(owner)).toBe(false);
  expect(calls).toEqual([true]);
});
