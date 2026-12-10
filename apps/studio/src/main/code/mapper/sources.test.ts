import { describe, expect, it } from 'bun:test';
import {
  fetchTextFromFrame,
  inlineMapOf,
  mapCommentOf,
  originalPositionOf,
  resolveThroughMap,
  sidecarUrlOf,
  sourcePathOf,
  sourceSpellings,
} from './sources.js';

/* Generated line 5, column 10 maps to source line 2, column 4. Written out
   rather than generated, so the test does not depend on the library it checks. */
const MAP = JSON.stringify({
  version: 3,
  sources: ['src/Hero.jsx'],
  names: [],
  mappings: ';;;;UACI',
});

describe('fetching source text without following redirects', () => {
  for (const status of [301, 302, 303, 307, 308]) {
    it(`declines HTTP ${status} before requesting its destination`, async () => {
      const requests: string[] = [];
      const inline = `//# sourceMappingURL=data:application/json;base64,${Buffer.from(MAP, 'utf8').toString('base64')}`;
      const destination = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(request) {
          const path = new URL(request.url).pathname;
          requests.push(`other-origin:${path}`);
          return new Response(path.endsWith('.map') ? MAP : inline);
        },
      });
      try {
        const source = Bun.serve({
          hostname: '127.0.0.1',
          port: 0,
          fetch(request) {
            const url = new URL(request.url);
            const path = url.pathname;
            requests.push(path);
            if (path === '/inline.jsx' || path === '/target.jsx') return new Response(inline);
            if (path === '/Hero.jsx.map' || path === '/target.map') return new Response(MAP);
            if (path === '/Hero.jsx' || (path.startsWith('/sidecar/') && path.endsWith('/Hero.jsx'))) {
              return new Response('//# sourceMappingURL=Hero.jsx.map');
            }
            const target = path.endsWith('.map') ? '/target.map' : '/target.jsx';
            const origin = path.includes('/same-origin/') ? url.origin : destination.url.origin;
            return new Response(null, {
              status,
              headers: { location: new URL(target, origin).href },
            });
          },
        });
        try {
          for (const path of ['/inline.jsx', '/Hero.jsx']) {
            expect(await resolveThroughMap(
              { fetchText: fetchTextFromFrame },
              { url: new URL(path, source.url).href, line: 5, column: 11 },
            )).toEqual({ path: 'src/Hero.jsx', line: 2, column: 5 });
          }
          expect(requests).toEqual(['/inline.jsx', '/Hero.jsx', '/Hero.jsx.map']);
          for (const resource of ['module', 'sidecar']) {
            for (const origin of ['same-origin', 'other-origin']) {
              requests.length = 0;
              const path = `/${resource}/${origin}/Hero.jsx`;
              expect(await resolveThroughMap(
                { fetchText: fetchTextFromFrame },
                { url: new URL(path, source.url).href, line: 5, column: 11 },
              )).toBeNull();
              expect(requests).toEqual(resource === 'module' ? [path] : [path, `${path}.map`]);
            }
          }
        } finally {
          await source.stop(true);
        }
      } finally {
        await destination.stop(true);
      }
    });
  }
});

describe('finding the map a served module names (ONL-2563)', () => {
  it('reads the comment at the foot of a module', () => {
    expect(mapCommentOf('const a = 1\n//# sourceMappingURL=hero.js.map\n')).toBe('hero.js.map');
  });

  it('reads the block-comment spelling', () => {
    expect(mapCommentOf('const a = 1\n/*# sourceMappingURL=hero.js.map */')).toBe('hero.js.map');
  });

  /* A bundle carries its modules' own comments inside it; the one that
     describes the served file is the last. */
  it('takes the last comment, not the first', () => {
    expect(mapCommentOf('//# sourceMappingURL=inner.map\ncode\n//# sourceMappingURL=outer.map')).toBe(
      'outer.map',
    );
  });

  it('answers nothing for a module with no map', () => {
    expect(mapCommentOf('export const a = 1\n')).toBeNull();
  });
});

describe('the inline map Vite dev rides on the module', () => {
  it('decodes a base64 data url', () => {
    const comment = `data:application/json;base64,${Buffer.from(MAP, 'utf8').toString('base64')}`;
    expect(inlineMapOf(comment)).toBe(MAP);
  });

  it('decodes the charset spelling', () => {
    const comment = `data:application/json;charset=utf-8;base64,${Buffer.from('{}', 'utf8').toString('base64')}`;
    expect(inlineMapOf(comment)).toBe('{}');
  });

  it('decodes an unencoded data url', () => {
    expect(inlineMapOf(`data:application/json,${encodeURIComponent('{"a":1}')}`)).toBe('{"a":1}');
  });

  it('is not an inline map when it is a file name', () => {
    expect(inlineMapOf('hero.js.map')).toBeNull();
  });
});

describe('the sidecar map’s url, which the page names', () => {
  const module = 'http://localhost:5319/src/Hero.jsx';

  it('resolves a relative name against the module', () => {
    expect(sidecarUrlOf('Hero.jsx.map', module)).toBe('http://localhost:5319/src/Hero.jsx.map');
  });

  it('resolves a root-relative name against the module’s origin', () => {
    expect(sidecarUrlOf('/maps/Hero.map', module)).toBe('http://localhost:5319/maps/Hero.map');
  });

  /* The whole point of the guard: main has no origin and no CORS, so a
     compromised dependency naming another host would get main to fetch it. */
  it('refuses another origin', () => {
    expect(sidecarUrlOf('http://evil.example/steal', module)).toBeNull();
    expect(sidecarUrlOf('http://localhost:9999/other', module)).toBeNull();
  });

  it('refuses a module that is not on a local address', () => {
    expect(sidecarUrlOf('Hero.map', 'https://example.com/src/Hero.jsx')).toBeNull();
    expect(sidecarUrlOf('Hero.map', 'https://web.localhost/src/Hero.jsx')).toBeNull();
  });

  it('admits a claimed preview but never a sidecar on another claimed origin', () => {
    const ownsPage = (url: string): boolean => ['https://preview.example.test', 'https://other.example.test'].includes(new URL(url).origin);
    const moduleUrl = 'https://preview.example.test/src/Hero.jsx';
    expect(sidecarUrlOf('Hero.map', moduleUrl, ownsPage)).toBe('https://preview.example.test/src/Hero.map');
    expect(sidecarUrlOf('https://other.example.test/Hero.map', moduleUrl, ownsPage)).toBeNull();
    expect(sidecarUrlOf('Hero.map', 'https://unclaimed.localhost/src/Hero.jsx', ownsPage)).toBeNull();
  });

  /* A name that is not a url is a relative path, and resolving one cannot leave
     the origin — which is the property the guard is for, not the name's shape. */
  it('keeps a nonsense name on the module’s own origin', () => {
    expect(sidecarUrlOf('::::', module)).toBe('http://localhost:5319/src/::::');
  });

  it('refuses a protocol-relative name, which changes host without a scheme', () => {
    expect(sidecarUrlOf('//evil.example/map', module)).toBeNull();
  });
});

describe('normalising the four ways a map spells a source', () => {
  it('takes a plain relative path unchanged', () => {
    expect(sourcePathOf('src/Hero.jsx')).toBe('src/Hero.jsx');
  });

  it('takes an absolute path, which Vite writes', () => {
    expect(sourcePathOf('/Users/d/proj/src/Hero.jsx')).toBe('/Users/d/proj/src/Hero.jsx');
  });

  it('turns a file url into a path', () => {
    expect(sourcePathOf('file:///Users/d/proj/src/My%20Hero.jsx')).toBe(
      '/Users/d/proj/src/My Hero.jsx',
    );
  });

  it('strips webpack’s namespace and its dot prefix', () => {
    expect(sourcePathOf('webpack://my-app/./src/Hero.jsx')).toBe('src/Hero.jsx');
    expect(sourcePathOf('webpack:///./src/Hero.jsx')).toBe('src/Hero.jsx');
  });

  it('strips Turbopack’s bracketed root', () => {
    expect(sourcePathOf('turbopack://[project]/src/Hero.tsx')).toBe('src/Hero.tsx');
    expect(sourcePathOf('turbopack://[project]/src/My%20Hero.tsx')).toBe('src/My Hero.tsx');
  });

  it('takes the path out of a served url', () => {
    expect(sourcePathOf('http://localhost:5319/src/Hero.jsx')).toBe('/src/Hero.jsx');
  });

  it('drops a dev server’s cache-busting query and any fragment', () => {
    expect(sourcePathOf('src/Hero.jsx?t=1759')).toBe('src/Hero.jsx');
    expect(sourcePathOf('src/Hero.jsx#frag')).toBe('src/Hero.jsx');
  });

  it('answers nothing rather than an empty path', () => {
    expect(sourcePathOf('')).toBeNull();
    expect(sourcePathOf('?t=1')).toBeNull();
  });
});

describe('resolving a position through the map', () => {
  /* The bug this guards: a map counts columns from 0 and V8 from 1, so an
     off-by-one here silently returns the wrong token's mapping. */
  it('moves the column to the map’s base and back again', () => {
    expect(originalPositionOf(MAP, { url: 'x', line: 5, column: 11 })).toEqual({
      path: 'src/Hero.jsx',
      line: 2,
      column: 5,
    });
  });

  it('answers nothing for a generated position the map does not cover', () => {
    expect(originalPositionOf(MAP, { url: 'x', line: 99, column: 1 })).toBeNull();
  });

  it('answers nothing for a map that is not json', () => {
    expect(originalPositionOf('not json', { url: 'x', line: 1, column: 1 })).toBeNull();
  });
});

describe('the whole resolution', () => {
  const inline = `//# sourceMappingURL=data:application/json;base64,${Buffer.from(MAP, 'utf8').toString('base64')}`;

  it('resolves modules and sidecars on the project’s claimed arbitrary host', async () => {
    const fetched: string[] = [];
    const checked: string[] = [];
    const moduleUrl = 'https://preview.example.test/src/Hero.jsx';
    const answer = await resolveThroughMap({
      ownsPage: (url) => {
        checked.push(url);
        return new URL(url).origin === 'https://preview.example.test';
      },
      fetchText: async (url) => {
        fetched.push(url);
        return url.endsWith('.map') ? MAP : '//# sourceMappingURL=Hero.jsx.map';
      },
    }, { url: moduleUrl, line: 5, column: 11 });
    expect(answer).toEqual({ path: 'src/Hero.jsx', line: 2, column: 5 });
    expect(fetched).toEqual([moduleUrl, `${moduleUrl}.map`]);
    expect(checked).toContain(`${moduleUrl}.map`);
  });

  it('does not fetch unclaimed named hosts, including localhost subdomains', async () => {
    const fetched: string[] = [];
    for (const url of ['https://preview.example.test/src/Hero.jsx', 'https://unclaimed.localhost/src/Hero.jsx']) {
      const fetchText = async (target: string): Promise<string> => { fetched.push(target); return inline; };
      expect(await resolveThroughMap({ fetchText }, { url, line: 5, column: 11 })).toBeNull();
      expect(await resolveThroughMap({ fetchText, ownsPage: () => false }, { url, line: 5, column: 11 })).toBeNull();
    }
    expect(fetched).toEqual([]);
  });

  it('resolves through an inline map with no second fetch', async () => {
    const asked: string[] = [];
    const answer = await resolveThroughMap(
      {
        fetchText: async (url) => {
          asked.push(url);
          return inline;
        },
      },
      { url: 'http://localhost:5319/src/Hero.jsx', line: 5, column: 11 },
    );
    expect(answer).toEqual({ path: 'src/Hero.jsx', line: 2, column: 5 });
    expect(asked).toEqual(['http://localhost:5319/src/Hero.jsx']);
  });

  it('fetches a sidecar map from the module’s own origin', async () => {
    const asked: string[] = [];
    const answer = await resolveThroughMap(
      {
        fetchText: async (url) => {
          asked.push(url);
          return url.endsWith('.map') ? MAP : '//# sourceMappingURL=Hero.jsx.map';
        },
      },
      { url: 'http://localhost:5319/src/Hero.jsx', line: 5, column: 11 },
    );
    expect(answer).toEqual({ path: 'src/Hero.jsx', line: 2, column: 5 });
    expect(asked).toEqual([
      'http://localhost:5319/src/Hero.jsx',
      'http://localhost:5319/src/Hero.jsx.map',
    ]);
  });

  it('never fetches a sidecar from another origin', async () => {
    const asked: string[] = [];
    const answer = await resolveThroughMap(
      {
        fetchText: async (url) => {
          asked.push(url);
          return '//# sourceMappingURL=http://evil.example/map';
        },
      },
      { url: 'http://localhost:5319/src/Hero.jsx', line: 5, column: 11 },
    );
    expect(answer).toBeNull();
    expect(asked).toEqual(['http://localhost:5319/src/Hero.jsx']);
  });

  it('never fetches anything for a module that is not on a local address', async () => {
    const asked: string[] = [];
    const answer = await resolveThroughMap(
      {
        fetchText: async (url) => {
          asked.push(url);
          return inline;
        },
      },
      { url: 'https://cdn.example.com/app.js', line: 5, column: 11 },
    );
    expect(answer).toBeNull();
    expect(asked).toEqual([]);
  });

  /* The React 18 field names the file outright, so there is nothing served to
     fetch and nothing to map. */
  it('takes a position that is already a path without fetching', async () => {
    const answer = await resolveThroughMap(
      {
        fetchText: async () => {
          throw new Error('should not fetch');
        },
      },
      { url: 'src/Old.jsx', line: 7, column: 2 },
    );
    expect(answer).toEqual({ path: 'src/Old.jsx', line: 7, column: 2 });
  });

  it('answers nothing when the module carries no map', async () => {
    expect(
      await resolveThroughMap(
        { fetchText: async () => 'export const a = 1' },
        { url: 'http://localhost:5319/src/Hero.jsx', line: 5, column: 11 },
      ),
    ).toBeNull();
  });
});

describe('the two ways a dev server spells one source (ONL-2563)', () => {
  /* Vite dev's own shape: the module is served at `/src/main.jsx` and its map names `main.jsx`,
     which at the worktree root is a file that does not exist. */
  it('resolves a bare name against the module it came from, and keeps the raw spelling too', () => {
    expect(sourceSpellings('main.jsx', 'http://127.0.0.1:5173/src/main.jsx')).toEqual([
      'src/main.jsx',
      'main.jsx',
    ]);
  });

  it('offers the project-relative spelling first, so a doubled folder falls through to it', () => {
    expect(sourceSpellings('src/main.jsx', 'http://127.0.0.1:5173/src/main.jsx')).toEqual([
      'src/src/main.jsx',
      'src/main.jsx',
    ]);
  });

  it('tries an absolute entry as written first', () => {
    expect(sourceSpellings('/Users/me/app/src/main.jsx', 'http://127.0.0.1:5173/src/main.jsx')).toEqual([
      '/Users/me/app/src/main.jsx',
      'Users/me/app/src/main.jsx',
    ]);
  });

  /* `sourceRoot: "/src/"` makes every entry absolute against the SERVER, not the disk, and taking
     that as a filesystem path finds nothing. */
  it('also offers a server-absolute entry relative to the project', () => {
    expect(sourceSpellings('/src/main.jsx', 'http://127.0.0.1:5173/assets/index-abc.js')).toEqual([
      '/src/main.jsx',
      'src/main.jsx',
    ]);
  });

  it('answers the entry as written when the module url cannot be parsed', () => {
    expect(sourceSpellings('main.jsx', 'not a url')).toEqual(['main.jsx']);
  });
});
