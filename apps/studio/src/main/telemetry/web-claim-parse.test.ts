import { describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import { parseDeepLink, registerAttributionLinks, webClaimToken, type OpenLinkParams } from './attribution-links.js';

describe('webClaimToken', () => {
  const valid = 'a'.repeat(64);

  it('accepts a valid 64-character lowercase hex token', () => {
    const params = new URLSearchParams({ token: valid });
    expect(webClaimToken(params)).toBe(valid);
  });

  it('accepts every hex digit', () => {
    const token = 'ab'.repeat(32);
    expect(webClaimToken(new URLSearchParams({ token }))).toBe(token);
    expect(webClaimToken(new URLSearchParams({ token: 'cf09'.repeat(16) }))).toBeDefined();
  });

  it('rejects uppercase hex', () => {
    const upper = 'A'.repeat(64);
    expect(webClaimToken(new URLSearchParams({ token: upper }))).toBeUndefined();
  });

  it('rejects mixed case hex', () => {
    const mixed = 'aA'.repeat(32);
    expect(webClaimToken(new URLSearchParams({ token: mixed }))).toBeUndefined();
  });

  it('rejects a token that is too short', () => {
    expect(webClaimToken(new URLSearchParams({ token: 'a'.repeat(63) }))).toBeUndefined();
  });

  it('rejects a token that is too long', () => {
    expect(webClaimToken(new URLSearchParams({ token: 'a'.repeat(65) }))).toBeUndefined();
  });

  it('rejects an empty token', () => {
    expect(webClaimToken(new URLSearchParams({ token: '' }))).toBeUndefined();
  });

  it('rejects extra keys alongside token', () => {
    expect(webClaimToken(new URLSearchParams({ token: valid, extra: 'value' }))).toBeUndefined();
  });

  it('rejects when token key is missing', () => {
    expect(webClaimToken(new URLSearchParams({ other: valid }))).toBeUndefined();
  });

  it('rejects duplicate token keys', () => {
    const params = new URLSearchParams();
    params.append('token', valid);
    params.append('token', valid);
    expect(webClaimToken(params)).toBeUndefined();
  });

  it('rejects non-hex characters', () => {
    const nonHex = 'g'.repeat(64);
    expect(webClaimToken(new URLSearchParams({ token: nonHex }))).toBeUndefined();
  });
});

describe('parseDeepLink with web-claim', () => {
  const valid = 'a'.repeat(64);

  it('parses a valid web-claim link', () => {
    const result = parseDeepLink(`onlook://web-claim?token=${valid}`);
    expect(result).toEqual({ kind: 'web-claim', token: valid });
  });

  it('rejects a web-claim link with extra query keys', () => {
    expect(parseDeepLink(`onlook://web-claim?token=${valid}&extra=value`)).toBeUndefined();
  });

  it('rejects a web-claim link with an invalid token', () => {
    expect(parseDeepLink('onlook://web-claim?token=bad')).toBeUndefined();
  });

  it('rejects a web-claim link with uppercase hex', () => {
    expect(parseDeepLink(`onlook://web-claim?token=${'A'.repeat(64)}`)).toBeUndefined();
  });

  it('rejects a web-claim link with duplicate token keys', () => {
    expect(parseDeepLink(`onlook://web-claim?token=${valid}&token=${valid}`)).toBeUndefined();
  });

  it('rejects a web-claim link with a path', () => {
    expect(parseDeepLink(`onlook://web-claim/extra?token=${valid}`)).toBeUndefined();
  });

  it('rejects a web-claim link with a hash', () => {
    expect(parseDeepLink(`onlook://web-claim?token=${valid}#fragment`)).toBeUndefined();
  });

  it('does not break existing web-link parsing', () => {
    const result = parseDeepLink('onlook://web-link?ph_id=test&first_utm_source=website');
    expect(result?.kind).toBe('attribution');
  });

  it('does not break existing attribution parsing', () => {
    const result = parseDeepLink('onlook://attribution?ph_id=test&utm_source=website');
    expect(result?.kind).toBe('attribution');
  });

  it('does not break existing open parsing', () => {
    const result = parseDeepLink('onlook://open?utm_source=website');
    expect(result?.kind).toBe('open');
  });
});

describe('registerAttributionLinks with web-claim', () => {
  const valid = 'a'.repeat(64);

  function fakeApp() {
    return Object.assign(new EventEmitter(), { isReady: () => true, isPackaged: true, setAsDefaultProtocolClient: () => true });
  }

  it('delivers a web-claim token from argv', () => {
    const app = fakeApp();
    const tokens: string[] = [];
    registerAttributionLinks(
      app as unknown as Parameters<typeof registerAttributionLinks>[0],
      () => {},
      () => {},
      { receiveWebClaim: (t) => tokens.push(t), argv: ['app', `onlook://web-claim?token=${valid}`] },
    );
    expect(tokens).toEqual([valid]);
  });

  it('delivers a web-claim token from open-url', () => {
    const app = fakeApp();
    const tokens: string[] = [];
    registerAttributionLinks(
      app as unknown as Parameters<typeof registerAttributionLinks>[0],
      () => {},
      () => {},
      { receiveWebClaim: (t) => tokens.push(t) },
    );
    app.emit('open-url', { preventDefault: () => {} }, `onlook://web-claim?token=${valid}`);
    expect(tokens).toEqual([valid]);
  });

  it('delivers a web-claim token from second-instance', () => {
    const app = fakeApp();
    const tokens: string[] = [];
    registerAttributionLinks(
      app as unknown as Parameters<typeof registerAttributionLinks>[0],
      () => {},
      () => {},
      { receiveWebClaim: (t) => tokens.push(t) },
    );
    app.emit('second-instance', {}, ['app', `onlook://web-claim?token=${valid}`]);
    expect(tokens).toEqual([valid]);
  });

  it('does not deliver web-claim tokens when no callback is provided', () => {
    const app = fakeApp();
    const opens: OpenLinkParams[] = [];
    const attributions: string[] = [];
    registerAttributionLinks(
      app as unknown as Parameters<typeof registerAttributionLinks>[0],
      (params) => { attributions.push(params.toString()); },
      (params) => { opens.push(params); },
      { argv: ['app', `onlook://web-claim?token=${valid}`] },
    );
    expect(opens).toHaveLength(0);
    expect(attributions).toHaveLength(0);
  });

  it('routes web-claim, attribution and open links to their respective callbacks', () => {
    const app = fakeApp();
    const tokens: string[] = [];
    const attributions: string[] = [];
    const opens: OpenLinkParams[] = [];
    registerAttributionLinks(
      app as unknown as Parameters<typeof registerAttributionLinks>[0],
      (params) => { attributions.push(params.get('ph_id')!); },
      (params) => { opens.push(params); },
      { receiveWebClaim: (t) => tokens.push(t), argv: ['app', `onlook://web-claim?token=${valid}`, 'onlook://open?utm_source=website', 'onlook://attribution?ph_id=test'] },
    );
    expect(tokens).toEqual([valid]);
    expect(opens).toEqual([{ utm_source: 'website' }]);
    expect(attributions).toEqual(['test']);
  });

  it('still accepts argv as the fourth argument for backward compatibility', () => {
    const app = fakeApp();
    const opens: OpenLinkParams[] = [];
    registerAttributionLinks(
      app as unknown as Parameters<typeof registerAttributionLinks>[0],
      () => {},
      (params) => { opens.push(params); },
      ['app', 'onlook://open?utm_source=website'],
    );
    expect(opens).toEqual([{ utm_source: 'website' }]);
  });
});
