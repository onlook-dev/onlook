import { describe, expect, it } from 'bun:test';
import { runInNewContext } from 'node:vm';
import { brotliCompressSync } from 'node:zlib';
import { captureFramePage, type FramePageBinding } from './frame-page.js';

const PAGE = 'http://localhost:3100/view';
const IMAGE = new URL('/image.png?variant=2', PAGE).href;
const FONT = new URL('/fonts/demo.woff', PAGE).href;
const NOTE = 'Static capture <not interactive>';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jN0sAAAAASUVORK5CYII=', 'base64');

function resource(url: string, type: string, mimeType: string) {
  return { url, type, mimeType };
}

function content(bytes: Buffer) {
  return { content: bytes.toString('base64'), base64Encoded: true };
}

function woff() {
  const bytes = Buffer.alloc(68);
  bytes.write('wOFF');
  bytes.writeUInt32BE(0x00010000, 4);
  bytes.writeUInt32BE(bytes.length, 8);
  bytes.writeUInt16BE(1, 12);
  bytes.writeUInt32BE(32, 16);
  bytes.write('test', 44);
  bytes.writeUInt32BE(64, 48);
  bytes.writeUInt32BE(4, 52);
  bytes.writeUInt32BE(4, 56);
  return bytes;
}

function bench(resources: unknown[] = [], reading: object = { url: PAGE, children: [] }, bodies = new Map<string, unknown>()) {
  const requests: string[] = [];
  const calls: string[] = [];
  let current = true;
  const binding: FramePageBinding = {
    current: () => current,
    evaluate: async (_expression, frameId) => {
      calls.push(`evaluate:${frameId}`);
      return reading;
    },
    send: async (method, params) => {
      calls.push(method);
      if (method === 'Page.getResourceTree') return { frameTree: { frame: { id: 'root', url: PAGE }, resources } };
      if (params?.frameId !== 'root') throw new Error('wrong frame');
      requests.push(params.url);
      return bodies.get(params.url);
    },
    rasterToPng: () => PNG,
  };
  return {
    binding, requests, calls,
    stale: () => { current = false; },
    capture: (options: { signal?: AbortSignal; timeoutMs?: number } = {}) => captureFramePage(binding, { staticNote: NOTE, ...options }),
  };
}

function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>(done => { resolve = done; });
  return { promise, resolve };
}

type FixtureNode = { nodeType: 3; data: string } | {
  nodeType: 1;
  namespaceURI: string;
  localName: string;
  childNodes: FixtureNode[];
  properties: Record<string, string>;
  isContentEditable: boolean;
  hasAttribute(): boolean;
};

function text(data: string) {
  return { nodeType: 3 as const, data };
}

function element(localName: string, childNodes: FixtureNode[] = [], properties: Record<string, string> = {}) {
  return {
    nodeType: 1 as const, namespaceURI: 'http://www.w3.org/1999/xhtml', localName, childNodes, properties,
    isContentEditable: false, hasAttribute: () => false,
  };
}

function guestGlobals(root: FixtureNode[], sheets: unknown[] = []) {
  const computed = (node: ReturnType<typeof element>, pseudo?: string) => ({
    display: node.properties.display ?? 'block',
    getPropertyValue: (property: string) => pseudo ? '' : node.properties[property] ?? '',
  });
  return {
    document: {
      designMode: 'off', documentElement: element('html'), body: element('body', root),
      styleSheets: sheets, adoptedStyleSheets: [], baseURI: PAGE,
      get cookie() { throw new Error('read cookie'); },
    },
    getComputedStyle: computed, location: { href: PAGE }, URL, innerWidth: 320, innerHeight: 250,
    get localStorage() { throw new Error('read storage'); },
    get sessionStorage() { throw new Error('read storage'); },
    fetch: () => { throw new Error('made a new request'); },
  };
}

describe('captureFramePage', () => {
  it('records the Frame viewport and separates only the generated copy notice from its page', async () => {
    const test = bench();
    const globals = guestGlobals([element('aside', [text('Trail information')])]);
    test.binding.evaluate = async expression => runInNewContext(expression, globals, { timeout: 1_000 });
    const { html, preview } = await test.capture();

    expect(preview).toMatchObject({ width: 320, height: 250 });
    const offset = preview!.noticeOffset;
    expect(html.slice(0, offset)).toContain('<aside>Trail information</aside>');
    expect(html.slice(0, offset)).not.toContain('Static capture');
    expect(html.slice(offset)).toContain('Static capture &lt;not interactive&gt;</aside></body></html>');
  });

  it('reads an allowlisted DOM without evaluating control, storage, or cookie values', async () => {
    const input = element('input', [], { width: '100px', border: '1px solid black' });
    Object.defineProperty(input, 'value', { get: () => { throw new Error('read input value'); } });
    const link = Object.assign(element('a', [text('Visible link')]), { href: 'https://example.test/private-link' });
    const globals = guestGlobals([
      element('h1', [text('Visible <heading>')], { display: 'block', color: 'rgb(0, 20, 30)' }),
      input,
      element('textarea', [text('seeded-initial-control-value')]),
      element('select', [element('option', [text('seeded-selected-option')])]),
      element('button', [text('Visible button')]),
      Object.assign(element('div', [text('seeded-editable-value')]), { isContentEditable: true }),
      element('div', [text('seeded-hidden-value')], { display: 'none' }),
      element('div', [text('seeded-clipped-value')], { clip: 'rect(0px, 0px, 0px, 0px)' }),
      element('div', [text('seeded-clip-path-value')], { 'clip-path': 'inset(50%)' }),
      element('script', [text('seeded-script-value')]),
      element('iframe', [text('seeded-frame-value')]),
      link,
    ]);
    const test = bench();
    test.binding.evaluate = async expression => runInNewContext(expression, globals, { timeout: 1_000 });

    const result = await test.capture();

    expect(result.html).toContain('<h1 style="display:block;color:rgb(0, 20, 30)">Visible &lt;heading&gt;</h1>');
    expect(result.html).toContain('width:100px');
    expect(result.html).toContain('Visible button');
    expect(result.html).toContain('Visible link');
    expect(result.html).toContain('Static capture &lt;not interactive&gt;');
    expect(result.html).toContain("default-src 'none'");
    expect(result.html).toContain("form-action 'none'");
    expect(result.html).not.toMatch(/seeded-|private-link|<(?:input|textarea|select|button|iframe|script|a)\b/);
    expect(result.omissions).toEqual(['active-content', 'nested-document', 'editable-content', 'control-value', 'unsupported-content']);
    expect(result.findings).toEqual([]);
  });

  it('embeds only requested loaded same-origin resources and emits the raster codec output', async () => {
    const inputRaster = Buffer.concat([PNG, Buffer.from('seeded-image-metadata')]);
    const image = Object.assign(element('img', [], { width: '12px' }), { complete: true, naturalWidth: 1, currentSrc: IMAGE });
    const descriptors: Record<string, string> = {
      'font-family': 'Demo', src: 'url("./demo.woff") format("woff")', 'font-weight': '400 700',
    };
    const fontRule = { type: 5, style: { getPropertyValue: (property: string) => descriptors[property] ?? '' } };
    const font = woff();
    const globals = guestGlobals([
      element('div', [image], { 'font-family': 'Demo, sans-serif', 'background-image': `url("${IMAGE}")` }),
    ], [{ href: new URL('/fonts/site.css', PAGE).href, cssRules: [fontRule] }]);
    const test = bench([resource(IMAGE, 'Image', 'image/png'), resource(FONT, 'Font', 'font/woff'),
      resource(new URL('/unused.png', PAGE).href, 'Image', 'image/png')], {}, new Map([
      [IMAGE, content(inputRaster)], [FONT, content(font)],
    ]));
    test.binding.evaluate = async (expression, frameId) => {
      expect(frameId).toBe('root');
      expect(test.calls).toEqual(['Page.getResourceTree']);
      return runInNewContext(expression, globals, { timeout: 1_000 });
    };
    const rasterInputs: Buffer[] = [];
    test.binding.rasterToPng = bytes => { rasterInputs.push(bytes); return PNG; };

    const result = await test.capture();

    expect(test.requests).toEqual([IMAGE, FONT]);
    expect(rasterInputs).toEqual([inputRaster]);
    expect(result.html).toContain(`src="data:image/png;base64,${PNG.toString('base64')}"`);
    expect(result.html).toContain(`background-image:url(data:image/png;base64,${PNG.toString('base64')})`);
    expect(result.html).toContain(`@font-face{font-family:"Demo";src:url(data:font/woff;base64,${font.toString('base64')});font-weight:400 700}`);
    expect(result.html).not.toContain(inputRaster.toString('base64'));
    expect(result.html).not.toContain('localhost');
    expect(result.omissions).toEqual([]);
  });

  it('does not read unlisted, failed, child-frame, cross-origin, or unsupported image bodies', async () => {
    const otherPort = 'http://localhost:3101/image.png';
    const missing = new URL('/unlisted.png', PAGE).href;
    const failed = new URL('/failed.png', PAGE).href;
    const child = new URL('/child.png', PAGE).href;
    const svg = new URL('/inline.svg', PAGE).href;
    const disguised = new URL('/disguised.png', PAGE).href;
    const unauthenticated = new URL('/evicted.png', PAGE).href;
    const userInfo = 'http://user:seeded-password@localhost:3100/image.png';
    const images = [otherPort, missing, failed, child, svg, disguised, unauthenticated, userInfo];
    const test = bench([], { url: PAGE, children: images.map(src => ({ tag: 'img', src })) }, new Map([
      [disguised, content(Buffer.from('<svg></svg>'))],
    ]));
    const send = test.binding.send;
    test.binding.send = async (method, params) => method === 'Page.getResourceTree' ? {
      frameTree: {
        frame: { id: 'root', url: PAGE },
        resources: [
          resource(otherPort, 'Image', 'image/png'), { ...resource(failed, 'Image', 'image/png'), failed: true },
          resource(svg, 'Image', 'image/svg+xml'), resource(disguised, 'Image', 'image/png'),
          resource(unauthenticated, 'Image', 'image/png'), resource(userInfo, 'Image', 'image/png'),
        ],
        childFrames: [{ frame: { id: 'child', url: PAGE }, resources: [resource(child, 'Image', 'image/png')] }],
      },
    } : send(method, params);
    const result = await test.capture();

    expect(test.requests).toEqual([disguised, unauthenticated]);
    expect(result.html).not.toMatch(/data:image|seeded-password|https?:\/\//);
    expect(result.omissions).toEqual(['image-unavailable', 'image-unsupported']);
  });

  it('rejects non-font data and filters markup and CSS even at the serialization boundary', async () => {
    const font = woff();
    font.writeUInt32BE(64, 40);
    const test = bench([resource(FONT, 'Font', 'font/woff')], {
      url: PAGE,
      children: [{ tag: 'script', children: ['not serialized'] }, { tag: 'div', style: {
        color: 'red; background: url(https://example.test/)', width: 'attr(secret px)', 'background-image': 'image-set(url(https://example.test/))',
        'background-color': 'rgb(5, 6, 7)',
      }, children: ['<img src=x onerror=alert(1)>'] }],
      fonts: [{ family: 'Demo', urls: [FONT] }],
    }, new Map([[FONT, content(font)]]));
    const result = await test.capture();

    expect(result.html).toContain('background-color:rgb(5, 6, 7)');
    expect(result.html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(result.html).not.toMatch(/<script|not serialized|https:\/\/example|attr\(secret|data:font/);
    expect(result.omissions).toEqual(['image-unsupported', 'font-unsupported']);
  });

  it('admits a bounded WOFF2 container and omits malformed compressed data', async () => {
    const source = new URL('/fonts/demo.woff2', PAGE).href;
    const corruptSource = new URL('/fonts/broken.woff2', PAGE).href;
    const compressed = brotliCompressSync(Buffer.from([0, 1, 2, 3]));
    const font = Buffer.alloc(50 + compressed.length);
    font.write('wOF2');
    font.writeUInt32BE(0x00010000, 4);
    font.writeUInt32BE(font.length, 8);
    font.writeUInt16BE(1, 12);
    font.writeUInt32BE(32, 16);
    font.writeUInt32BE(compressed.length, 20);
    font[48] = 0;
    font[49] = 4;
    compressed.copy(font, 50);
    const corrupt = Buffer.from(font);
    corrupt.fill(255, 50);
    const test = bench([resource(source, 'Font', 'font/woff2'), resource(corruptSource, 'Font', 'font/woff2')], {
      url: PAGE, children: [], fonts: [{ family: 'Demo', urls: [source] }, { family: 'Broken', urls: [corruptSource] }],
    }, new Map([[source, content(font)], [corruptSource, content(corrupt)]]));

    const result = await test.capture();

    expect(result.html).toContain(`data:font/woff2;base64,${font.toString('base64')}`);
    expect(result.html).not.toContain('Broken');
    expect(result.omissions).toEqual(['font-unsupported']);
  });

  it('reports only deduplicated categories for private-looking authored text', async () => {
    const test = bench([], { url: PAGE, children: [
      '/tmp/example/private folder, 192.168.0.1, localhost:3100, API key: fake-sample-token',
      { tag: 'p', children: ['password=', { tag: 'span', children: ['fake-authored-value'] }] },
    ] });

    const result = await test.capture();

    expect(result.findings).toEqual(['machine-path', 'local-address', 'credential-like']);
  });

  it('rejects a document URL mismatch without requesting bodies', async () => {
    const test = bench([resource(IMAGE, 'Image', 'image/png')], { url: `${PAGE}/new`, children: [{ tag: 'img', src: IMAGE }] });
    await expect(test.capture()).rejects.toMatchObject({ reason: 'stale' });
    expect(test.requests).toEqual([]);
  });

  it('uses painted pixels without a resource body and does not request cross-origin pixels', async () => {
    const test = bench([], { url: PAGE, children: [
      { tag: 'img', src: IMAGE }, { tag: 'img', src: 'http://localhost:4200/private.png' },
    ] });
    const requested: string[] = [];
    test.binding.paintedImage = async (url) => {
      requested.push(url);
      return PNG.toString('base64');
    };
    const result = await test.capture();
    expect(requested).toEqual([IMAGE]);
    expect(test.requests).toEqual([]);
    expect(result.html).toContain(`src="data:image/png;base64,${PNG.toString('base64')}"`);
    expect(result.html).not.toContain('private.png');
    expect(result.omissions).toEqual(['image-unsupported']);
  });

  it('discards a resource body when its owner becomes stale and issues no subsequent reads', async () => {
    const test = bench([resource(IMAGE, 'Image', 'image/png'), resource(FONT, 'Font', 'font/woff')], {
      url: PAGE, children: [{ tag: 'img', src: IMAGE }], fonts: [{ family: 'Demo', urls: [FONT] }],
    });
    const started = deferred();
    const body = deferred();
    const send = test.binding.send;
    test.binding.send = async (method, params) => {
      if (method === 'Page.getResourceTree') return send(method, params);
      test.requests.push(params!.url);
      started.resolve(undefined);
      return body.promise;
    };
    let decoded = false;
    test.binding.rasterToPng = () => { decoded = true; return PNG; };
    const capture = test.capture();
    await started.promise;
    test.stale();
    body.resolve(content(PNG));

    await expect(capture).rejects.toMatchObject({ reason: 'stale' });
    expect(decoded).toBe(false);
    expect(test.requests).toEqual([IMAGE]);
  });

  it('rejects cancellation and ignores a late DOM result', async () => {
    const test = bench([resource(IMAGE, 'Image', 'image/png')]);
    const controller = new AbortController();
    const started = deferred();
    const reading = deferred();
    test.binding.evaluate = async () => { started.resolve(undefined); return reading.promise; };
    const capture = test.capture({ signal: controller.signal });
    await started.promise;
    controller.abort();
    await expect(capture).rejects.toMatchObject({ reason: 'cancelled' });
    reading.resolve({ url: PAGE, children: [{ tag: 'img', src: IMAGE }] });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(test.requests).toEqual([]);
  });

  it('times out a pending tree read and does not evaluate when it finally returns', async () => {
    const test = bench();
    const tree = deferred();
    test.binding.send = async () => tree.promise;
    await expect(test.capture({ timeoutMs: 15 })).rejects.toMatchObject({ reason: 'timeout' });
    tree.resolve({ frameTree: { frame: { id: 'root', url: PAGE }, resources: [] } });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(test.calls).toEqual([]);
  });
});
