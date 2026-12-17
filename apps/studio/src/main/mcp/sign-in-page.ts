const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);

/** `apps/studio/resources/brand/wordmark-white.svg`, inline: the page's policy loads nothing. */
const WORDMARK =
  '<svg class="mark" viewBox="0 0 555 62" role="img" aria-label="Onlook" xmlns="http://www.w3.org/2000/svg"><g fill="currentColor" fill-rule="evenodd" clip-rule="evenodd">' +
  '<path d="M111 11.5V61.0001H100V0.5H115.53L172.5 49.1922V1H183.5V61.5H169.97L111.47 11.5H111Z"/>' +
  '<path d="M196.5 61.5V1.0001H207.5V50.5L267.5 50.5001V61.5001L196.5 61.5Z"/>' +
  '<path d="M0.5 31.0001C0.5 14.7077 13.7076 1.5001 30 1.5001H60C76.2924 1.5001 89.5 14.7077 89.5 31.0001C89.5 47.2925 76.2924 60.5001 60 60.5001H30C13.7076 60.5001 0.5 47.2925 0.5 31.0001ZM30 12.5001C19.7827 12.5001 11.5 20.7828 11.5 31.0001C11.5 41.2174 19.7827 49.5001 30 49.5001H60C70.2173 49.5001 78.5 41.2174 78.5 31.0001C78.5 20.7828 70.2173 12.5001 60 12.5001H30Z"/>' +
  '<path d="M272.5 31.0001C272.5 14.7077 285.708 1.5001 302 1.5001H332C348.292 1.5001 361.5 14.7077 361.5 31.0001C361.5 47.2925 348.292 60.5001 332 60.5001H302C285.708 60.5001 272.5 47.2925 272.5 31.0001ZM302 12.5001C291.783 12.5001 283.5 20.7828 283.5 31.0001C283.5 41.2174 291.783 49.5001 302 49.5001H332C342.217 49.5001 350.5 41.2174 350.5 31.0001C350.5 20.7828 342.217 12.5001 332 12.5001H302Z"/>' +
  '<path d="M370.5 31.0001C370.5 14.7077 383.708 1.5001 400 1.5001H430C446.292 1.5001 459.5 14.7077 459.5 31.0001C459.5 47.2925 446.292 60.5001 430 60.5001H400C383.708 60.5001 370.5 47.2925 370.5 31.0001ZM400 12.5001C389.783 12.5001 381.5 20.7828 381.5 31.0001C381.5 41.2174 389.783 49.5001 400 49.5001H430C440.217 49.5001 448.5 41.2174 448.5 31.0001C448.5 20.7828 440.217 12.5001 430 12.5001H400Z"/>' +
  '<path d="M536.224 1.0001L512.456 21.5H483.5V1.0001H472.5V61H483.5V32.5H512.139L539.214 61H554.386L522.462 27.3958L553.066 1.0001H536.224Z"/>' +
  '</g></svg>';

const STYLE =
  ':root{color-scheme:dark}' +
  '*{margin:0}' +
  'html,body{height:100%}' +
  'body{display:grid;place-items:center;padding:24px 24px 12vh;box-sizing:border-box;background:#262626;color:#fff;font:13px/1.5 Inter,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}' +
  'main{width:100%;max-width:440px}' +
  '.mark{display:block;height:12px;width:auto;margin-bottom:40px}' +
  'h1{font-size:19px;line-height:1.3;font-weight:500;margin-bottom:4px;text-wrap:balance}' +
  'p{color:#acacac}' +
  ':lang(ja){word-break:auto-phrase}';

export function signInPageHtml(page: { lang: string; title: string; text: string; refreshTo?: string }): string {
  const title = escapeHtml(page.title);
  const refresh = page.refreshTo === undefined ? '' : `<meta http-equiv="refresh" content="1;url=${escapeHtml(page.refreshTo)}">`;
  return `<!doctype html><html lang="${escapeHtml(page.lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refresh}<title>${title}</title><style>${STYLE}</style></head><body><main>${WORDMARK}<h1>${title}</h1><p>${escapeHtml(page.text)}</p></main></body></html>`;
}
