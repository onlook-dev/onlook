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
  ':lang(ja){word-break:auto-phrase}' +
  '.scene{position:relative;margin:24px 0;height:248px;border-radius:10px;background:#060606;overflow:hidden}' +
  '.scene::after{content:"";position:absolute;inset:0;border-radius:inherit;box-shadow:inset 0 0 0 0.5px #ffffff40;pointer-events:none}' +
  '.rail{position:absolute;inset:20px auto 0 0;width:96px;border-right:0.5px solid #ffffff1a;padding:16px 12px;box-sizing:border-box}' +
  '.rail i{display:block;height:6px;border-radius:3px;background:#ffffff14;margin-bottom:10px}' +
  '.rail i:first-child{width:48px;background:#ffffff33;margin-bottom:18px}' +
  '.canvas{position:absolute;inset:20px 0 0 96px;background:#1a1a1a;border-top-left-radius:8px}' +
  '.alert{position:absolute;left:calc(48px + 50%);top:calc(10px + 50%);transform:translate(-50%,-50%);width:264px;box-sizing:border-box;box-shadow:0 12px 32px #0009}' +
  '.alert b{display:block;font-weight:600}' +
  '.mac{padding:16px;border-radius:12px;background:#323232;box-shadow:inset 0 0 0 0.5px #ffffff33,0 12px 32px #0009;text-align:center;font-size:11px;line-height:1.35}' +
  '.mac .icon{display:block;width:32px;height:32px;margin:0 auto 10px;border-radius:8px;background:#060606;color:#fff;padding:6px;box-sizing:border-box}' +
  '.lines{display:block;margin-top:8px}' +
  '.lines i{display:block;height:5px;border-radius:3px;margin-top:4px;background:currentColor;opacity:.18}' +
  '.mac .lines i{margin-inline:auto;width:80%}' +
  '.lines i+i{width:60%}' +
  '.mac .lines i+i{width:56%}' +
  '.mac .buttons{display:flex;gap:6px;margin-top:12px}' +
  '.mac .buttons span{flex:1;padding:4px 0;border-radius:6px;background:#ffffff1f}' +
  '.mac .buttons .allow{background:#0a84ff}' +
  '.win{background:#fff;color:#000;font:11px/1.35 "Segoe UI",system-ui,sans-serif;border:0.5px solid #0004}' +
  '.win .bar{padding:6px 8px;border-bottom:0.5px solid #0001;font-size:10px;display:flex;justify-content:space-between}' +
  '.win .body{padding:10px 12px 12px 34px;position:relative}' +
  '.win .info{position:absolute;left:10px;top:10px;width:16px;height:16px;border-radius:50%;background:#0067c0;color:#fff;font:600 11px/16px serif;text-align:center}' +
  '.win b{color:#003e92;font-weight:400;font-size:12px}' +
  '.win .buttons span{display:block;margin-top:6px;padding:3px 6px;color:#003e92;font-size:12px}' +
  '.win .buttons .allow{outline:1px solid #003e92;outline-offset:-1px;background:#e8f1fb}' +
  '.switch{display:inline-block;padding:7px 14px;border-radius:4px;background:#fff;color:#000;font-weight:500;text-decoration:none}' +
  '.switch:focus-visible{outline:2px solid #fff;outline-offset:2px}';

const LOGOMARK =
  '<svg class="icon" viewBox="0 0 180 180" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="M136.871 166.847C162.737 151.037 180 122.534 180 90C180 40.2944 139.706 0 90 0C40.2944 0 0 40.2944 0 90C0 111.296 7.39648 130.864 19.7606 146.276L52.6117 120.052V83.5641V67.1531L32.5355 47.0762H52.6117H128.129C135.286 47.0762 141.089 52.8786 141.089 60.0362V83.2146C134.327 78.5336 129.459 74.7685 129.459 74.7685L106.612 88.6146L145.728 121.845L136.871 166.847ZM92.5088 57.1567H119.847C119.847 57.1567 120.873 68.5379 105.92 68.5379C92.5083 57.1559 92.5088 57.1567 92.5088 57.1567Z"/></svg>';

interface AlertPicture {
  platform: 'mac' | 'windows';
  appName: string;
  message: string;
  allow: string;
  deny: string;
  label: string;
}

function alertPicture(picture: AlertPicture): string {
  const [message, allow, deny] = [picture.message, picture.allow, picture.deny].map(escapeHtml);
  const alert = picture.platform === 'mac'
    ? `<div class="alert mac">${LOGOMARK}<b>${message}</b><span class="lines"><i></i><i></i></span><div class="buttons"><span>${deny}</span><span class="allow">${allow}</span></div></div>`
    : `<div class="alert win"><div class="bar"><span>${escapeHtml(picture.appName)}</span><span>✕</span></div><div class="body"><span class="info">i</span><b>${message}</b><span class="lines"><i></i><i></i></span><div class="buttons"><span class="allow">→ ${allow}</span><span>→ ${deny}</span></div></div></div>`;
  return `<div class="scene" role="img" aria-label="${escapeHtml(picture.label)}"><div class="rail"><i></i><i></i><i></i><i></i></div><div class="canvas"></div>${alert}</div>`;
}

export interface SignInPage {
  lang: string;
  title: string;
  text: string;
  refreshTo?: string;
  picture?: AlertPicture;
  switchTo?: { label: string; href: string };
}

export function signInPageHtml(page: SignInPage): string {
  const title = escapeHtml(page.title);
  const refresh = page.refreshTo === undefined ? '' : `<meta http-equiv="refresh" content="1;url=${escapeHtml(page.refreshTo)}">`;
  const picture = page.picture === undefined ? '' : alertPicture(page.picture);
  const switchTo = page.switchTo === undefined ? '' : `<a class="switch" href="${escapeHtml(page.switchTo.href)}" target="_blank">${escapeHtml(page.switchTo.label)}</a>`;
  return `<!doctype html><html lang="${escapeHtml(page.lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refresh}<title>${title}</title><style>${STYLE}</style></head><body><main>${WORDMARK}<h1>${title}</h1><p>${escapeHtml(page.text)}</p>${picture}${switchTo}</main></body></html>`;
}
