export interface FramePageBinding {
  current(): boolean | Promise<boolean>;
  evaluate(expression: string, frameId: string): Promise<unknown>;
  send(method: 'Page.getResourceTree' | 'Page.getResourceContent', params?: { frameId: string; url: string }): Promise<unknown>;
  paintedImage?(url: string): Promise<unknown>;
  rasterToPng(bytes: Buffer): Buffer | undefined;
}

type FramePagePrivacyFinding = 'machine-path' | 'local-address' | 'credential-like';
type FramePageOmission = 'active-content' | 'nested-document' | 'editable-content' | 'control-value' |
  'unsupported-content' | 'generated-content' | 'image-unavailable' | 'image-unsupported' | 'font-unavailable' |
  'font-unsupported' | 'capture-limit';

export interface FramePageCapture {
  html: string;
  findings: FramePagePrivacyFinding[];
  omissions: FramePageOmission[];
  preview?: { width: number; height: number; noticeOffset: number };
}

class FramePageCaptureError extends Error {
  constructor(readonly reason: 'cancelled' | 'stale' | 'timeout' | 'failed') {
    super(reason);
    this.name = 'FramePageCaptureError';
  }
}

const MAX_NODES = 8_000;
const MAX_DEPTH = 64;
const MAX_PAGE_TEXT = 4_000_000;
const MAX_ASSETS = 80;
const MAX_ASSET_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_ASSET_BYTES = 16 * 1024 * 1024;

const TAGS = 'address article aside b bdi bdo blockquote br caption cite code col colgroup dd del details dfn div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hgroup hr i img ins kbd li main mark menu nav ol p pre q rp rt ruby s samp section small span strong sub summary sup table tbody td tfoot th thead time tr u ul var wbr'.split(' ');
const VOID_TAGS = new Set(['br', 'col', 'hr', 'img', 'wbr']);
const PROPERTIES = `
  display position top right bottom left z-index float clear box-sizing width height min-width min-height max-width max-height
  margin-top margin-right margin-bottom margin-left padding-top padding-right padding-bottom padding-left
  border-top border-right border-bottom border-left border-radius border-collapse border-spacing outline outline-offset
  box-shadow opacity overflow-x overflow-y isolation color background-color background-size background-position
  background-repeat background-origin background-clip object-fit object-position aspect-ratio
  font-family font-size font-style font-weight font-stretch font-variant-caps line-height letter-spacing word-spacing
  text-align text-indent text-transform text-decoration text-shadow text-overflow vertical-align white-space
  overflow-wrap word-break hyphens direction unicode-bidi writing-mode list-style-type list-style-position
  flex-direction flex-wrap flex-grow flex-shrink flex-basis order align-items align-content align-self
  justify-content justify-items justify-self row-gap column-gap grid-template-columns grid-template-rows
  grid-auto-columns grid-auto-rows grid-auto-flow grid-column-start grid-column-end grid-row-start grid-row-end
  transform transform-origin table-layout caption-side
`.trim().split(/\s+/);

const READ_PAGE = String.raw`(() => {
  const tags = new Set(${JSON.stringify(TAGS)});
  const properties = ${JSON.stringify(PROPERTIES)};
  const htmlNamespace = 'http://www.w3.org/1999/xhtml';
  const omissions = new Set();
  const families = new Set();
  let budget = ${MAX_PAGE_TEXT};
  let visited = 0;
  const result = { url: location.href, width: innerWidth, height: innerHeight, html: {}, body: {}, children: [], fonts: [], omissions: [] };
  if (!document.body || document.body.localName !== 'body' || document.documentElement?.namespaceURI !== htmlNamespace) return null;
  if (document.designMode.toLowerCase() === 'on' || document.documentElement.isContentEditable || document.body.isContentEditable) {
    result.omissions = ['editable-content'];
    return result;
  }
  function keep(value) {
    if (value.length <= budget) {
      budget -= value.length;
      return true;
    }
    omissions.add('capture-limit');
    return false;
  }
  function presentation(computed) {
    const style = {};
    const family = computed.getPropertyValue('font-family');
    if (family) for (const name of family.split(',')) families.add(fontName(name));
    for (const property of properties) {
      const value = computed.getPropertyValue(property);
      if (value && keep(value)) style[property] = value;
    }
    const background = computed.getPropertyValue('background-image');
    if (background && background !== 'none' && keep(background)) style['background-image'] = background;
    if (computed.listStyleImage && computed.listStyleImage !== 'none') omissions.add('image-unsupported');
    return style;
  }
  function fontName(value) {
    return value.trim().replace(/^(['"])(.*)\1$/, '$2').toLowerCase();
  }
  function visible(computed) {
    const clip = computed.getPropertyValue('clip');
    const clipPath = computed.getPropertyValue('clip-path');
    if ((clip && clip !== 'auto') || (clipPath && clipPath !== 'none')) {
      omissions.add('unsupported-content');
      return false;
    }
    return computed.display !== 'none' && computed.visibility !== 'hidden' && computed.visibility !== 'collapse' &&
      computed.contentVisibility !== 'hidden' && computed.opacity !== '0';
  }
  function readChildren(parent, depth) {
    const children = [];
    for (const child of parent.childNodes) {
      if (visited >= ${MAX_NODES}) { omissions.add('capture-limit'); break; }
      if (parent.localName === 'details' && !parent.open && child !== parent.firstElementChild) continue;
      const captured = readNode(child, depth);
      if (captured !== undefined) children.push(captured);
    }
    return children;
  }
  function readNode(node, depth) {
    visited++;
    if (depth > ${MAX_DEPTH}) { omissions.add('capture-limit'); return; }
    if (node.nodeType === 3) return keep(node.data) ? node.data : undefined;
    if (node.nodeType !== 1) return;
    const tag = node.localName;
    if (['iframe', 'frame', 'object', 'embed', 'portal', 'fencedframe'].includes(tag)) { omissions.add('nested-document'); return; }
    if (node.isContentEditable || node.hasAttribute('contenteditable') && node.getAttribute('contenteditable') !== 'false') {
      omissions.add('editable-content');
      return;
    }
    if (['script', 'noscript', 'template', 'style', 'link', 'meta', 'base'].includes(tag)) { omissions.add('active-content'); return; }
    if (node.namespaceURI !== htmlNamespace || ['canvas', 'video', 'audio', 'picture-in-picture', 'datalist', 'dialog'].includes(tag)) {
      omissions.add('unsupported-content'); return;
    }
    const computed = getComputedStyle(node);
    if (!visible(computed)) return;
    if (node.shadowRoot) omissions.add('unsupported-content');
    for (const pseudo of ['::before', '::after']) {
      const content = getComputedStyle(node, pseudo).content;
      if (content && content !== 'none' && content !== 'normal') omissions.add('generated-content');
    }
    const control = ['input', 'textarea', 'select', 'option', 'button', 'output'].includes(tag);
    if (control) omissions.add('control-value');
    if (tag === 'source' || tag === 'track') return;
    const style = presentation(computed);
    if (control && style.display === 'inline') style.display = 'inline-block';
    if (tag === 'img') {
      const src = node.complete && node.naturalWidth > 0 ? node.currentSrc : '';
      if (!src) omissions.add('image-unavailable');
      return { tag, style, src: src && keep(src) ? src : '', children: [] };
    }
    const capturedTag = tags.has(tag) && tag !== 'details' && tag !== 'summary' ? tag : control || tag === 'a' || tag === 'label' ? 'span' : 'div';
    const span = ['td', 'th', 'col', 'colgroup'].includes(tag) ? { rowSpan: node.rowSpan, colSpan: node.colSpan, span: node.span } : {};
    const children = node.shadowRoot || control && tag !== 'button' ? [] : readChildren(node, depth + 1);
    return { tag: capturedTag, style, children, ...span };
  }
  const htmlStyle = getComputedStyle(document.documentElement);
  result.html = presentation(htmlStyle);
  const bodyStyle = getComputedStyle(document.body);
  result.body = presentation(bodyStyle);
  if (visible(htmlStyle) && visible(bodyStyle)) result.children = readChildren(document.body, 0);

  const sheets = new Set();
  let rulesLeft = ${MAX_NODES};
  function readSheet(sheet, depth) {
    if (depth > 16 || rulesLeft <= 0) { omissions.add('capture-limit'); return; }
    if (sheets.has(sheet) || sheet.disabled) return;
    sheets.add(sheet);
    let rules;
    try { rules = sheet.cssRules; } catch { return; }
    readRules(rules, sheet.href || document.baseURI, depth);
  }
  function readRules(rules, base, depth) {
    if (depth > 16 && rules.length > 0) { omissions.add('capture-limit'); return; }
    for (const rule of rules) {
      if (--rulesLeft < 0) { omissions.add('capture-limit'); return; }
      if (rule.type === 3 && rule.styleSheet) readSheet(rule.styleSheet, depth + 1);
      else if (rule.type === 5) {
        const family = rule.style.getPropertyValue('font-family');
        if (!families.has(fontName(family))) continue;
        const src = rule.style.getPropertyValue('src');
        const urls = [];
        for (const match of src.matchAll(/url\(\s*(?:"([^"\\]*)"|'([^'\\]*)'|([^\s)'"\\]+))\s*\)/gi)) {
          try {
            const url = new URL(match[1] ?? match[2] ?? match[3], base).href;
            if (keep(url)) urls.push(url);
          } catch { omissions.add('font-unsupported'); }
        }
        if (!urls.length || !keep(family)) continue;
        const descriptors = {};
        for (const property of ['font-weight', 'font-style', 'font-stretch', 'unicode-range']) {
          const value = rule.style.getPropertyValue(property);
          if (value && keep(value)) descriptors[property] = value;
        }
        result.fonts.push({ family, urls, descriptors });
      } else if (rule.cssRules) readRules(rule.cssRules, base, depth + 1);
    }
  }
  for (const sheet of [...document.styleSheets, ...document.adoptedStyleSheets]) readSheet(sheet, 0);
  result.omissions = [...omissions];
  return result;
})()`;

const POLICY = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'; frame-src 'none'";
const TAG_SET = new Set(TAGS);
const OMISSIONS: readonly FramePageOmission[] = ['active-content', 'nested-document', 'editable-content', 'control-value',
  'unsupported-content', 'generated-content', 'image-unavailable', 'image-unsupported', 'font-unavailable', 'font-unsupported', 'capture-limit'];
const FONT_DESCRIPTORS = ['font-weight', 'font-style', 'font-stretch', 'unicode-range'];
const CSS_FUNCTIONS = new Set(`rgb rgba hsl hsla hwb lab lch oklab oklch color calc min max clamp repeat minmax fit-content
  matrix matrix3d translate translatex translatey translatez translate3d scale scalex scaley scalez scale3d rotate rotatex
  rotatey rotatez rotate3d skew skewx skewy perspective linear-gradient radial-gradient conic-gradient
  repeating-linear-gradient repeating-radial-gradient repeating-conic-gradient`.split(/\s+/));

type ResourceKind = 'image' | 'font';
type LoadedResource = { url: string; mime: string };

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function httpUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || value.length > 16_384) return;
  try {
    const url = new URL(value);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return;
    url.hash = '';
    return url;
  } catch {
    return;
  }
}

function loadedResources(value: unknown, origin: string): Record<ResourceKind, Map<string, LoadedResource>> {
  const resources = { image: new Map<string, LoadedResource>(), font: new Map<string, LoadedResource>() };
  for (const raw of list(value)) {
    const { url, type, mimeType, failed, canceled } = record(raw);
    const key = httpUrl(url);
    if (typeof url !== 'string' || key?.origin !== origin || failed || canceled || (type !== 'Image' && type !== 'Font')) continue;
    resources[type === 'Image' ? 'image' : 'font'].set(key.href, { url, mime: typeof mimeType === 'string' ? mimeType.toLowerCase().split(';')[0]! : '' });
  }
  return resources;
}

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function cssValue(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value.length > 2_048 || /[;:<>{}\\@\r\n\0]|\/\*|\*\//.test(value)) return;
  if ([...value.matchAll(/([\w-]+)\(/g)].some(match => !CSS_FUNCTIONS.has(match[1]!.toLowerCase()))) return;
  return value;
}

function fontData(bytes: Buffer): string | undefined {
  if (bytes.length < 44) return;
  const signature = bytes.toString('latin1', 0, 4);
  const flavor = bytes.readUInt32BE(4);
  const tables = bytes.readUInt16BE(12);
  const expanded = bytes.readUInt32BE(16);
  if ((flavor !== 0x00010000 && flavor !== 0x4f54544f) || bytes.readUInt32BE(8) !== bytes.length ||
      !tables || tables > 128 || bytes.readUInt16BE(14) !== 0 || expanded < 12 + tables * 16 || expanded > MAX_TOTAL_ASSET_BYTES) return;
  if (signature === 'wOF2') return validWoff2Body(bytes, tables) ? `data:font/woff2;base64,${bytes.toString('base64')}` : undefined;
  if (signature !== 'wOFF' || !bytes.subarray(24, 44).every(byte => byte === 0)) return;
  const directoryEnd = 44 + 20 * tables;
  if (bytes.length <= directoryEnd) return;
  let expandedTables = 12 + tables * 16;
  const ranges: { start: number; end: number }[] = [];
  for (let offset = 44; offset < directoryEnd; offset += 20) {
    const start = bytes.readUInt32BE(offset + 4);
    const compressed = bytes.readUInt32BE(offset + 8);
    const original = bytes.readUInt32BE(offset + 12);
    const end = start + Math.ceil(compressed / 4) * 4;
    if (start % 4 || start < directoryEnd || end > bytes.length || !compressed || compressed > original || original > expanded) return;
    if (!bytes.subarray(start + compressed, end).every(byte => byte === 0)) return;
    if (compressed < original) {
      try {
        const entry = bytes.subarray(start, start + compressed);
        if (inflateSync(entry, { maxOutputLength: original }).length !== original) return;
      } catch {
        return;
      }
    }
    ranges.push({ start, end });
    expandedTables += Math.ceil(original / 4) * 4;
  }
  ranges.sort((left, right) => left.start - right.start);
  if (expandedTables !== expanded || ranges[0]?.start !== directoryEnd || ranges.at(-1)?.end !== bytes.length ||
      ranges.some((range, index) => index > 0 && range.start !== ranges[index - 1]!.end)) return;
  return `data:font/woff;base64,${bytes.toString('base64')}`;
}

function validWoff2Body(bytes: Buffer, tables: number): boolean {
  if (bytes.length <= 48 || !bytes.subarray(28, 48).every(byte => byte === 0)) return false;
  const compressed = bytes.readUInt32BE(20);
  if (!compressed || compressed >= bytes.length - 48) return false;
  const directoryLimit = bytes.length - compressed;
  let position = 48;
  let transformedTotal = 0;
  const readLength = (): number | undefined => {
    let length = 0;
    for (let index = 0; index < 5 && position < directoryLimit; index++) {
      const byte = bytes[position++]!;
      if (index === 0 && byte === 128) return;
      length = length * 128 + (byte & 127);
      if (length > MAX_TOTAL_ASSET_BYTES) return;
      if (byte < 128) return length;
    }
  };
  for (let index = 0; index < tables; index++) {
    if (position >= directoryLimit) return false;
    const flags = bytes[position++]!;
    const tag = flags & 63;
    const version = flags >> 6;
    if (tag === 63) position += 4;
    const original = readLength();
    if (original === undefined) return false;
    const glyfOrLoca = tag === 10 || tag === 11;
    if (glyfOrLoca ? version !== 0 && version !== 3 : version !== 0 && !(tag === 3 && version === 1)) return false;
    const transformed = (glyfOrLoca ? version === 0 : version !== 0) ? readLength() : original;
    if (transformed === undefined || (tag === 11 && version === 0 && transformed !== 0)) return false;
    transformedTotal += transformed;
    if (transformedTotal > MAX_TOTAL_ASSET_BYTES) return false;
  }
  const end = position + compressed;
  if (!transformedTotal || bytes.length - end > 3 || !bytes.subarray(end).every(byte => byte === 0)) return false;
  try {
    return brotliDecompressSync(bytes.subarray(position, end), { maxOutputLength: transformedTotal }).length === transformedTotal;
  } catch {
    return false;
  }
}

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function rasterSignature(bytes: Buffer): boolean {
  return bytes.subarray(0, 8).equals(PNG) || bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255])) ||
    /^(?:GIF87a|GIF89a)$/.test(bytes.toString('latin1', 0, 6)) ||
    (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP');
}

function loadedBytes(value: unknown): Buffer | undefined {
  const { content, base64Encoded } = record(value);
  if (base64Encoded !== true || typeof content !== 'string' || !content || content.length > Math.ceil(MAX_ASSET_BYTES / 3) * 4 ||
      content.length % 4 !== 0 || !/^[a-z\d+/]+={0,2}$/i.test(content)) return;
  const bytes = Buffer.from(content, 'base64');
  return bytes.length <= MAX_ASSET_BYTES ? bytes : undefined;
}

function privacyFindings(payload: string): FramePagePrivacyFinding[] {
  const findings: FramePagePrivacyFinding[] = [];
  if (/(?:\bfile:\/\/|\b[a-z]:[\\/](?:Users|Windows|Program Files|Documents and Settings|workspace)[\\/]|\/(?:Users|home|private|var|tmp|Volumes|mnt|workspace|opt|etc)\/[^\s<]+)/i.test(payload)) findings.push('machine-path');
  if (/(?:\blocalhost\b|\b[\w-]{1,63}\.(?:local|internal)\b|\[(?:::1|(?:fc|fd|fe80)[\da-f:]+)\]|\b(?:127\.\d{1,3}|10\.\d{1,3}|169\.254|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b|\b0\.0\.0\.0\b)/i.test(payload)) findings.push('local-address');
  if (/(?:\b(?:bearer\s+[\w.+/=-]{8,}|(?:api[_ -]?key|access[_ -]?token|password|passwd|secret|authorization)["']?\s*[:=]\s*["']?[^\s<>"']{4,}|(?:sk-(?:proj-)?|gh[pousr]_)[\w-]{12,}|AKIA[A-Z\d]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bhttps?:\/\/[^\s:/@<]+:[^\s/@<]+@)/i.test(payload)) findings.push('credential-like');
  return findings;
}

async function offlinePage(reading: Record<string, unknown>, note: string, asset: (kind: ResourceKind, url: unknown) => Promise<string | undefined>, omissions: Set<FramePageOmission>): Promise<FramePageCapture> {
  const visibleText: string[] = [];
  let nodes = 0;
  let textBudget = MAX_PAGE_TEXT;
  let embeddedBytesLeft = MAX_TOTAL_ASSET_BYTES;
  const embeddedAsset = async (kind: ResourceKind, url: unknown): Promise<string | undefined> => {
    if (embeddedBytesLeft <= 0) { omissions.add('capture-limit'); return; }
    const data = await asset(kind, url);
    if (!data) return;
    if (data.length > embeddedBytesLeft) { omissions.add('capture-limit'); return; }
    embeddedBytesLeft -= data.length;
    return data;
  };
  const styleOf = async (raw: unknown): Promise<string> => {
    const style = record(raw);
    const declarations = PROPERTIES.flatMap(property => {
      const value = cssValue(style[property]);
      return value === undefined ? [] : [`${property}:${value}`];
    });
    const background = style['background-image'];
    if (typeof background === 'string' && background !== 'none') {
      const match = /^url\(\s*(?:"([^"\\]*)"|'([^'\\]*)'|([^\s)'"\\]+))\s*\)$/i.exec(background);
      if (match) {
        const data = await embeddedAsset('image', match[1] ?? match[2] ?? match[3]);
        if (data) declarations.push(`background-image:url(${data})`);
      } else {
        const gradient = cssValue(background);
        if (gradient && /^(?:repeating-)?(?:linear|radial|conic)-gradient\(/i.test(gradient)) declarations.push(`background-image:${gradient}`);
        else omissions.add('image-unsupported');
      }
    }
    return declarations.length ? ` style="${escapeHtml(declarations.join(';'))}"` : '';
  };
  const childrenOf = async (raw: unknown, depth: number): Promise<string> => {
    const parts: string[] = [];
    for (const node of list(raw)) {
      if (++nodes > MAX_NODES || depth > MAX_DEPTH || textBudget < 0) { omissions.add('capture-limit'); break; }
      if (typeof node === 'string') {
        textBudget -= node.length;
        if (textBudget < 0) { omissions.add('capture-limit'); break; }
        visibleText.push(node);
        parts.push(escapeHtml(node));
        continue;
      }
      const { tag, style, src, children, rowSpan, colSpan, span } = record(node);
      if (typeof tag !== 'string' || !TAG_SET.has(tag)) continue;
      const attrs = await styleOf(style);
      if (tag === 'img') {
        const data = src ? await embeddedAsset('image', src) : undefined;
        parts.push(data ? `<img${attrs} src="${data}" alt="">` : `<span${attrs}></span>`);
        continue;
      }
      const tableAttrs = tag === 'td' || tag === 'th' ? `${spanAttr('rowspan', rowSpan)}${spanAttr('colspan', colSpan)}` :
        tag === 'col' || tag === 'colgroup' ? spanAttr('span', span) : '';
      parts.push(`<${tag}${attrs}${tableAttrs}>${VOID_TAGS.has(tag) ? '' : `${await childrenOf(children, depth + 1)}</${tag}>`}`);
    }
    return parts.join('');
  };
  const htmlStyle = await styleOf(reading.html);
  const bodyStyle = await styleOf(reading.body);
  const children = await childrenOf(reading.children, 0);
  const fonts: string[] = [];
  if (list(reading.fonts).length > MAX_ASSETS) omissions.add('capture-limit');
  for (const raw of list(reading.fonts).slice(0, MAX_ASSETS)) {
    const { family, descriptors, urls } = record(raw);
    const name = cssValue(family)?.trim().replace(/^(['"])(.*)\1$/, '$2');
    if (!name || !/^[\p{L}\p{M}\p{N} _.-]+$/u.test(name)) { omissions.add('font-unsupported'); continue; }
    const source = record(descriptors);
    const attributes = FONT_DESCRIPTORS.flatMap(property => {
      const value = cssValue(source[property]);
      return value === undefined ? [] : [`;${property}:${value}`];
    }).join('');
    for (const url of list(urls).slice(0, MAX_ASSETS)) {
      const data = await embeddedAsset('font', url);
      if (!data) continue;
      fonts.push(`@font-face{font-family:"${name}";src:url(${data})${attributes}}`);
      break;
    }
  }
  const notice = 'position:fixed;z-index:2147483647;inset:auto 8px 8px auto;max-width:calc(100% - 16px);' +
    'box-sizing:border-box;padding:6px 9px;border-radius:4px;background:#171717;color:#fff;font:12px/1.4 system-ui;pointer-events:none';
  const page = `<!doctype html><html${htmlStyle}><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${POLICY}">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">${fonts.length ? `<style>${fonts.join('')}</style>` : ''}` +
    `</head><body${bodyStyle}>${children}`;
  const html = `${page}<aside style="${notice}">${escapeHtml(note)}</aside></body></html>`;
  const markup = html.replace(/data:(?:image\/png|font\/woff2?);base64,[\w+/=]+/g, '');
  const findings = privacyFindings(`${markup}\n${visibleText.join('')}\n${note}`);
  const { width, height } = reading;
  const preview = typeof width === 'number' && Number.isSafeInteger(width) && width > 0 &&
    typeof height === 'number' && Number.isSafeInteger(height) && height > 0
    ? { width, height, noticeOffset: page.length } : undefined;
  return { html, findings, omissions: OMISSIONS.filter(omission => omissions.has(omission)), preview };
}

function spanAttr(attribute: string, value: unknown): string {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 65534 && value !== 1 ? ` ${attribute}="${value}"` : '';
}

export async function captureFramePage(binding: FramePageBinding, options: { staticNote: string; signal?: AbortSignal; timeoutMs?: number }): Promise<FramePageCapture> {
  const { staticNote, signal } = options;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const deadline = performance.now() + timeoutMs;
  let ended = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  const active = () => {
    if (signal?.aborted) throw new FramePageCaptureError('cancelled');
    if (ended || performance.now() >= deadline) throw new FramePageCaptureError('timeout');
  };
  const guard = async () => {
    active();
    const current = await binding.current();
    active();
    if (!current) throw new FramePageCaptureError('stale');
  };
  const checked = async (read: () => Promise<unknown>): Promise<unknown> => {
    await guard();
    active();
    try {
      return await read();
    } finally {
      await guard();
    }
  };

  try {
    active();
    return await Promise.race([
      new Promise<never>((_resolve, reject) => {
        cancel = () => reject(new FramePageCaptureError('cancelled'));
        signal?.addEventListener('abort', cancel, { once: true });
        timer = setTimeout(() => reject(new FramePageCaptureError('timeout')), timeoutMs);
      }),
      (async () => {
        const tree = record(record(await checked(() => binding.send('Page.getResourceTree'))).frameTree);
        const { id: frameId, url: frameUrl } = record(tree.frame);
        const page = httpUrl(frameUrl);
        if (typeof frameId !== 'string' || !frameId || !page) throw new FramePageCaptureError('failed');
        const resources = loadedResources(tree.resources, page.origin);
        const reading = record(await checked(() => binding.evaluate(READ_PAGE, frameId)));
        if (typeof reading.url !== 'string') throw new FramePageCaptureError('failed');
        if (httpUrl(reading.url)?.href !== page.href) throw new FramePageCaptureError('stale');
        if (!Array.isArray(reading.children)) throw new FramePageCaptureError('failed');

        const omissions = new Set(OMISSIONS.filter(omission => list(reading.omissions).includes(omission)));
        const attempted = new Map<string, string | undefined>();
        let bytesLeft = MAX_TOTAL_ASSET_BYTES;
        const asset = async (kind: ResourceKind, url: unknown): Promise<string | undefined> => {
          active();
          const key = httpUrl(url);
          if (!key || key.origin !== page.origin) { omissions.add(`${kind}-unsupported`); return; }
          const cacheKey = `${kind}:${key.href}`;
          if (attempted.has(cacheKey)) return attempted.get(cacheKey);
          const resource = resources[kind].get(key.href);
          if (attempted.size >= MAX_ASSETS || bytesLeft <= 0) { omissions.add('capture-limit'); return; }
          attempted.set(cacheKey, undefined);
          if (kind === 'image' && resource?.mime && !['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/octet-stream'].includes(resource.mime)) {
            omissions.add('image-unsupported'); return;
          }
          let body: unknown;
          try {
            if (resource) body = await checked(() => binding.send('Page.getResourceContent', { frameId, url: resource.url }));
          } catch (error) {
            if (error instanceof FramePageCaptureError) throw error;
          }
          active();
          let bytes = loadedBytes(body);
          const readPainted = binding.paintedImage;
          if (!bytes && kind === 'image' && readPainted) {
            const painted = await checked(() => readPainted(key.href));
            bytes = loadedBytes({ content: painted, base64Encoded: true });
          }
          if (!bytes) { omissions.add(`${kind}-unavailable`); return; }
          let data: string | undefined;
          if (kind === 'font') data = fontData(bytes);
          else if (rasterSignature(bytes)) {
            try {
              const pixels = binding.rasterToPng(bytes);
              if (pixels && pixels.length <= MAX_ASSET_BYTES && pixels.subarray(0, 8).equals(PNG)) {
                data = `data:image/png;base64,${pixels.toString('base64')}`;
              }
            } catch {
              data = undefined;
            }
          }
          if (!data) { omissions.add(`${kind}-unsupported`); return; }
          if (data.length > bytesLeft) { omissions.add('capture-limit'); return; }
          bytesLeft -= data.length;
          attempted.set(cacheKey, data);
          return data;
        };
        const result = await offlinePage(reading, staticNote, asset, omissions);
        await guard();
        active();
        return result;
      })(),
    ]);
  } catch (error) {
    throw error instanceof FramePageCaptureError ? error : new FramePageCaptureError('failed');
  } finally {
    ended = true;
    clearTimeout(timer);
    if (cancel) signal?.removeEventListener('abort', cancel);
  }
}
import { brotliDecompressSync, inflateSync } from 'node:zlib';
