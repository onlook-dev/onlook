import { expect, it } from 'bun:test';
import { localPort, normalizeDevUrl, normalizePreviewUrl, rewritePreviewUrl, serverUrlMatches } from './canvas-url.js';

it('serializes port-only destinations exactly like native HTTP URLs', () => {
  for (const [input, expected] of [
    ['3000', 'http://localhost:3000/'],
    [' 03000 ', 'http://localhost:3000/'],
    ['80', 'http://localhost/'],
    ['443', 'http://localhost:443/'],
    ['1', 'http://localhost:1/'],
    ['65535', 'http://localhost:65535/'],
  ] as const) {
    expect(normalizeDevUrl(input), input).toBe(expected);
  }
});

it('rejects out-of-range ports and non-HTTP destinations', () => {
  for (const input of ['', '0', '00000', '65536', '99999', 'http://localhost:65536', 'ftp://localhost:3000', 'file://localhost/app']) {
    expect(normalizeDevUrl(input), input).toBeNull();
  }
});

it('preserves paths, queries and fragments while canonicalizing HTTP destinations', () => {
  expect(normalizeDevUrl('localhost:3000')).toBe('http://localhost:3000/');
  expect(normalizeDevUrl('HTTPS://EXAMPLE.TEST:443/design/../preview?theme=dark#card')).toBe('https://example.test/preview?theme=dark#card');
});

it('requires a full HTTP Preview URL and preserves its path, query and fragment', () => {
  expect(normalizePreviewUrl(' HTTPS://WEB.LOCALHOST:443/design/../preview?theme=dark#card ')).toBe('https://web.localhost/preview?theme=dark#card');
  expect(normalizePreviewUrl('http://localhost:3000/')).toBe('http://localhost:3000/');
  expect(normalizePreviewUrl('https://web.localhost/%E3%81%82')).toBe('https://web.localhost/%E3%81%82');
  for (const input of ['', '3000', 'web.localhost', '//web.localhost', 'https:web.localhost', 'https:///web.localhost', 'https://', 'https://web.localhost:65536', 'ftp://web.localhost', 'file://localhost/app', 'javascript:alert(1)', 'https://user:secret@web.localhost', 'https://@web.localhost', 'https://web.localhost/\nroute', '\thttps://web.localhost', 'https://web.localhost/\u007f', 'https://web.localhost/%0a', 'https://web.localhost/%C2%80', 'https://web.localhost\\@elsewhere.test', `https://web.localhost/${'a'.repeat(8192)}`]) {
    expect(normalizePreviewUrl(input), input).toBeNull();
  }
});

it('reserves numeric local ports for loopback hosts, not named localhost', () => {
  for (const [url, expected] of [
    ['https://web.localhost/path?q=1', null], ['http://api.web.localhost:1355', null],
    ['http://localhost:3000', 3000], ['http://127.0.0.1:3000', 3000], ['http://[::1]:3000', 3000], ['http://0.0.0.0:3000', 3000],
    ['https://notlocalhost', null], ['https://web.localhost.evil.test', null], ['https://.localhost', null],
    ['ftp://web.localhost:3000', null], ['file://localhost/etc/passwd', null], ['invalid', null],
  ] as const) expect(localPort(url), url).toBe(expected);
});

it.each([
  ['http://localhost:3000/', 'https://preview.example.test:8443/design?theme=dark#card', 'https://preview.example.test:8443/design?theme=dark#card'],
  ['http://localhost:3000/products?sort=new#details', 'https://preview.example.test/design', 'https://preview.example.test/products?sort=new#details'],
  ['http://localhost:3000/?sort=new', 'https://preview.example.test/design', 'https://preview.example.test/?sort=new'],
  ['http://localhost:3000/#details', 'https://preview.example.test/design', 'https://preview.example.test/#details'],
  ['http://user:secret@localhost:3000//elsewhere.test/route?#', 'https://preview.example.test/design', 'https://preview.example.test//elsewhere.test/route?#'],
])('rewrites %s to the claimed Preview URL %s without losing a non-root route', (homeUrl, destination, expected) => {
  expect(rewritePreviewUrl(homeUrl, { kind: 'manual', port: 80, url: destination })).toBe(expected);
});

it('uses the port address when the destination has no explicit claim for a different origin', () => {
  const destination = { kind: 'port', port: 80 } as const;
  const route = '/products?sort=new#details';
  expect(rewritePreviewUrl(`https://preview.example.test:8443${route}`, destination)).toBe('http://localhost/');
  expect(rewritePreviewUrl(`http://localhost:3000${route}`, destination)).toBe('http://localhost/');
  expect(rewritePreviewUrl(`http://localhost:80${route}`, destination)).toBe(`http://localhost${route}`);
  expect(rewritePreviewUrl(`http://127.0.0.1:3000${route}`, destination, true)).toBe(`http://localhost${route}`);
  expect(rewritePreviewUrl(`https://preview.example.test:3000${route}`, destination, true)).toBe('http://localhost/');
});

it.each([
  ['an encoded multiline query', 'first%0Asecond'],
  ['a query longer than the Preview URL limit', 'query'.repeat(2048)],
])('keeps port-only server matching for %s', (_case, query) => {
  for (const host of ['localhost', '127.0.0.1', '[::1]', '0.0.0.0']) {
    const url = `http://${host}:3000/search?q=${query}`;
    expect(normalizeDevUrl(url)).toBe(url);
    expect(normalizePreviewUrl(url)).toBeNull();
    expect(serverUrlMatches(url, { kind: 'port', port: 3000 })).toBe(true);
    expect(serverUrlMatches(url, { kind: 'port', port: 3001 })).toBe(false);
  }
  const namedUrl = `https://web.localhost/search?q=${query}`;
  expect(serverUrlMatches(namedUrl, { kind: 'manual', port: 3000, url: 'https://web.localhost/' })).toBe(true);
  expect(serverUrlMatches(namedUrl, { kind: 'detected', port: 3000, url: namedUrl })).toBe(false);
});

it('matches alias origins across routes without confusing named hosts on a shared proxy port', () => {
  expect(serverUrlMatches('https://web.localhost/other?new=1', { kind: 'manual', port: 3000, url: 'https://web.localhost/initial?old=1' })).toBe(true);
  expect(serverUrlMatches('https://web.localhost:443/other', { kind: 'detected', port: 3000, url: 'https://web.localhost/' })).toBe(true);
  for (const url of ['https://api.localhost/other', 'http://web.localhost/other', 'https://web.localhost:444/other', 'https://web.localhost.evil.test/other']) {
    expect(serverUrlMatches(url, { kind: 'detected', port: 443, url: 'https://web.localhost/' }), url).toBe(false);
  }
  expect(serverUrlMatches('https://web.localhost', { kind: 'port', port: 443 })).toBe(false);
  expect(serverUrlMatches('http://web.localhost:1355', { kind: 'port', port: 1355 })).toBe(false);
  expect(serverUrlMatches('http://localhost:3000/route', { kind: 'manual', port: 3000, url: 'https://web.localhost' })).toBe(true);
  expect(serverUrlMatches('http://127.0.0.1:3000/route', { kind: 'port', port: 3000 })).toBe(true);
  expect(serverUrlMatches('http://[::1]:3000/route', { kind: 'port', port: 3000 })).toBe(true);
  expect(serverUrlMatches('http://0.0.0.0:3000/route', { kind: 'port', port: 3000 })).toBe(true);
  expect(serverUrlMatches('http://localhost:3001/route', { kind: 'port', port: 3000 })).toBe(false);
  expect(serverUrlMatches('ftp://localhost:3000', { kind: 'port', port: 3000 })).toBe(false);
  expect(serverUrlMatches('file://localhost/etc/passwd', { kind: 'port', port: 80 })).toBe(false);
  expect(serverUrlMatches('file://localhost/etc/passwd', { kind: 'manual', port: 80, url: 'http://localhost/' })).toBe(false);
  expect(serverUrlMatches('invalid', { kind: 'port', port: 3000 })).toBe(false);
  expect(serverUrlMatches('https://user:secret@web.localhost', { kind: 'manual', port: 3000, url: 'https://web.localhost' })).toBe(false);
});
