import { previewClaimUrl, type PreviewClaim } from './server.js';

export function parseHttpUrl(value: string | undefined): URL | undefined {
  try {
    const url = new URL(value ?? '');
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : undefined;
  } catch { return undefined; }
}

export function normalizeDevUrl(input: string): string | null {
  const raw = input.trim();
  if (raw === '') return null;

  if (/^\d{1,5}$/.test(raw)) {
    const port = Number(raw);
    if (port < 1 || port > 65535) return null;
    return new URL(`http://localhost:${String(port)}`).toString();
  }

  // Any scheme, not just http(s): `ftp://x` must reach the protocol guard below (ONL-1883).
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  return parseHttpUrl(candidate)?.href ?? null;
}

export function normalizePreviewUrl(input: string): string | null {
  // Any host is intentional: a local proxy may use a name mapped in the hosts file.
  if (input.length > 8192 || /[\u0000-\u001f\u007f-\u009f]|%(?:0[0-9a-f]|1[0-9a-f]|7f)|%c2%[89][0-9a-f]/i.test(input)) return null;
  const raw = input.trim();
  if (!/^https?:\/\/[^/\\\s?#]+(?:[/?#]|$)/i.test(raw) || raw.includes('\\')) return null;
  try {
    const url = new URL(raw);
    if (!url.hostname || url.username || url.password || raw.slice(raw.indexOf('://') + 3).split(/[/?#]/, 1)[0]!.includes('@')) return null;
    const normalized = url.toString();
    return normalized.length <= 8192 ? normalized : null;
  } catch {
    return null;
  }
}

/** Display form, scheme stripped; not a navigable URL. */
export function displayUrl(input: string): string {
  try {
    const url = new URL(input);
    const path = url.pathname === '/' ? '' : url.pathname;
    return `${url.host}${path}${url.search}`;
  } catch {
    return input;
  }
}

/** `null` for an address with no origin to name — unreadable, or opaque. What that means is the caller's to decide (ONL-2518). */
export function urlOrigin(url: string): string | null {
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return null;
  }
  return origin === 'null' ? null : origin;
}

// `0.0.0.0` stays: dev servers print it and designers paste it.
export const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0']);

export function localPort(url: string): number | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  // Without the scheme check, `file://localhost/etc/passwd` reads as local.
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!LOCAL_HOSTS.has(parsed.hostname)) return null;
  // An empty `port` is the scheme default, not "no port".
  return parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : Number(parsed.port);
}

export function rewritePreviewUrl(homeUrl: string, claim: PreviewClaim, ownedLoopback = false): string {
  const home = new URL(homeUrl);
  const destination = new URL(previewClaimUrl(claim));
  const migratePort = ownedLoopback && claim.kind === 'port' && localPort(homeUrl) !== null;
  if (home.protocol !== 'http:' && home.protocol !== 'https:') return destination.href;
  if (home.origin !== destination.origin && claim.kind === 'port' && !migratePort) return destination.href;
  home.username = '';
  home.password = '';
  const route = home.href.slice(home.origin.length);
  return route === '/' && !migratePort ? destination.href : `${destination.origin}${route}`;
}

export function serverUrlMatches(url: string, claim: PreviewClaim): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const preview = claim.kind === 'port' ? null : normalizePreviewUrl(claim.url);
  if (preview !== null && !parsed.username && !parsed.password && parsed.origin === new URL(preview).origin) return true;
  return localPort(url) === claim.port;
}

/** Viewport size, chrome excluded (ONL-1862). */
export const DEFAULT_FRAME_SIZE = { width: 1512, height: 982 } as const;
