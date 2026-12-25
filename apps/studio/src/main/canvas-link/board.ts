import { CANVAS_TEXT_FONT_SIZES, CANVAS_TEXT_LINE_HEIGHT } from '@studio/events';
import type { SharedCanvas, SharedItem } from './shared.js';

export interface BoardStrings {
  title: string;
  open: string;
  openInOnlook: string;
  hint: string;
  fit: string;
  zoomIn: string;
  zoomOut: string;
}

const escape = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

function placed(item: SharedItem, strings: BoardStrings): string {
  const box = `left:${String(item.x)}px;top:${String(item.y)}px;width:${String(item.width)}px`;
  if (item.kind === 'note') {
    return `<p style="${box};font-size:${String(CANVAS_TEXT_FONT_SIZES[item.size])}px">${escape(item.text)}</p>`;
  }
  const name = escape(item.name);
  const url = escape(item.url);
  // `data-src`, not `src`: a Frame loads when it first comes into view.
  return `<figure style="${box};height:${String(item.height)}px"><figcaption><b>${name}</b><a href="${url}" target="_blank" rel="noreferrer">${escape(strings.open)}</a></figcaption><iframe title="${name}" data-src="${url}"></iframe><div class="shield"></div></figure>`;
}

const STYLE = `*{box-sizing:border-box}
html,body{margin:0;height:100%;overflow:hidden;background:#1f1f1f;color:#eee;font:13px/1.4 system-ui,sans-serif}
header{position:fixed;z-index:1;top:12px;left:12px;right:12px;display:flex;flex-wrap:wrap;gap:8px;align-items:center;pointer-events:none}
header>*{pointer-events:auto}
nav,.tools{display:flex;gap:2px;padding:4px;background:#0b0b0b;border:1px solid #333;border-radius:12px}
.tools{margin-left:auto}
button,.tools a{font:inherit;color:inherit;cursor:pointer;background:none;border:0;border-radius:8px;padding:6px 12px;text-decoration:none;white-space:nowrap}
button:hover,.tools a:hover,button[aria-current]{background:#2a2a2a}
.tools a{background:#eee;color:#111;font-weight:500}
footer{position:fixed;bottom:12px;left:50%;transform:translateX(-50%);padding:6px 12px;background:#0b0b0bcc;border-radius:999px;color:#aaa;pointer-events:none;white-space:nowrap}
main{position:fixed;inset:0;touch-action:none;cursor:grab}
main.panning{cursor:grabbing}
.world{position:absolute;top:0;left:0;transform-origin:0 0}
.panning .world,.zooming .world{will-change:transform}
figure,.world p{position:absolute;margin:0}
.world p{white-space:pre-wrap;overflow-wrap:break-word;line-height:${String(CANVAS_TEXT_LINE_HEIGHT)}}
figcaption{position:absolute;left:0;right:0;bottom:100%;display:flex;gap:8px;justify-content:space-between;padding-bottom:4px;font-size:calc(13px / var(--s,1));color:#bbb;white-space:nowrap}
figcaption b{overflow:hidden;text-overflow:ellipsis;font-weight:500}
a{color:#8ab4f8;text-decoration:none}
iframe{display:block;width:100%;height:100%;border:0;background:#fff}
.shield{position:absolute;inset:0;cursor:pointer}
.shield:hover{box-shadow:0 0 0 calc(2px / var(--s,1)) #6ea8fe80}
.active .shield{display:none}
.active iframe{box-shadow:0 0 0 calc(2px / var(--s,1)) #6ea8fe}
@media (max-width:600px){footer{display:none}}`;

const SCRIPT = `const stage=document.querySelector('main'),worlds=[...document.querySelectorAll('.world')],tabs=[...document.querySelectorAll('nav button')];
let world=worlds[0],view={x:0,y:0,s:1},queued=false,settle,active;
const views=new Map();
const open=document.querySelector('[data-onlook]');
open.href='onlook://canvas?link='+encodeURIComponent(location.origin);
const paint=()=>{queued=false;world.style.transform='translate3d('+view.x+'px,'+view.y+'px,0) scale('+view.s+')';world.style.setProperty('--s',view.s);document.querySelector('[data-level]').textContent=Math.round(view.s*100)+'%';};
const draw=()=>{if(!queued){queued=true;requestAnimationFrame(paint);}};
const zoom=(factor,cx,cy)=>{const s=Math.min(3,Math.max(.05,view.s*factor)),k=s/view.s;view={s,x:cx-(cx-view.x)*k,y:cy-(cy-view.y)*k};draw();};
const zooming=()=>{stage.classList.add('zooming');clearTimeout(settle);settle=setTimeout(()=>stage.classList.remove('zooming'),200);};
function fit(){const items=[...world.children];const left=Math.min(...items.map(e=>e.offsetLeft)),top=Math.min(...items.map(e=>e.offsetTop));const width=Math.max(...items.map(e=>e.offsetLeft+e.offsetWidth))-left,height=Math.max(...items.map(e=>e.offsetTop+e.offsetHeight))-top;const s=Math.min(1,(innerWidth-48)/width,(innerHeight-140)/height);view={s,x:(innerWidth-width*s)/2-left*s,y:(innerHeight-height*s)/2-top*s};draw();}
function show(index){views.set(world,view);world.hidden=true;world=worlds[index];world.hidden=false;tabs.forEach((tab,i)=>tab.toggleAttribute('aria-current',i===index));release();const kept=views.get(world);if(kept){view=kept;draw();}else fit();}
function release(){active?.classList.remove('active');active=undefined;}
const seen=new IntersectionObserver(entries=>{for(const {target,isIntersecting} of entries){if(isIntersecting&&!target.src)target.src=target.dataset.src;target.style.visibility=isIntersecting?'visible':'hidden';}},{rootMargin:'300px'});
document.querySelectorAll('iframe').forEach(frame=>seen.observe(frame));
stage.addEventListener('wheel',e=>{e.preventDefault();zooming();const unit=e.deltaMode?32:1;if(e.ctrlKey||e.metaKey)zoom(Math.exp(-e.deltaY*unit*.01),e.clientX,e.clientY);else{view.x-=(e.shiftKey&&!e.deltaX?e.deltaY:e.deltaX)*unit;view.y-=(e.shiftKey&&!e.deltaX?0:e.deltaY)*unit;draw();}},{passive:false});
const pointers=new Map();let moved=0,pressed;
stage.addEventListener('pointerdown',e=>{if(e.target.closest('a'))return;pointers.set(e.pointerId,e);stage.setPointerCapture(e.pointerId);if(pointers.size===1){moved=0;pressed=e.target;}});
stage.addEventListener('pointermove',e=>{const last=pointers.get(e.pointerId);if(!last)return;pointers.set(e.pointerId,e);const dx=e.clientX-last.clientX,dy=e.clientY-last.clientY;moved+=Math.abs(dx)+Math.abs(dy);if(moved<4)return;stage.classList.add('panning');if(pointers.size===1){view.x+=dx;view.y+=dy;draw();return;}const [a,b]=[...pointers.values()],other=a.pointerId===e.pointerId?b:a;const before=Math.hypot(last.clientX-other.clientX,last.clientY-other.clientY),after=Math.hypot(e.clientX-other.clientX,e.clientY-other.clientY);view.x+=dx/2;view.y+=dy/2;zoom(after/(before||after),(e.clientX+other.clientX)/2,(e.clientY+other.clientY)/2);});
for(const type of ['pointerup','pointercancel'])stage.addEventListener(type,e=>{if(!pointers.delete(e.pointerId)||pointers.size)return;stage.classList.remove('panning');if(type==='pointerup'&&moved<4){release();if(pressed.className==='shield'){active=pressed.parentElement;active.classList.add('active');}}});
addEventListener('keydown',e=>{if(e.key==='Escape')release();});
tabs.forEach((tab,i)=>tab.onclick=()=>show(i));
document.querySelector('[data-fit]').onclick=fit;
for(const button of document.querySelectorAll('[data-zoom]'))button.onclick=()=>{zooming();zoom(Number(button.dataset.zoom),innerWidth/2,innerHeight/2);};
addEventListener('resize',()=>{views.clear();fit();});
fit();`;

/** The Canvas as a page a browser can pan, zoom and use. */
export function canvasBoard(shared: SharedCanvas, strings: BoardStrings): string {
  const tabs = shared.pages.length < 2
    ? ''
    : `<nav>${shared.pages.map((page, i) => `<button type="button"${i === 0 ? ' aria-current' : ''}>${escape(page.name)}</button>`).join('')}</nav>`;
  const worlds = shared.pages
    .map((page, i) => `<div class="world"${i === 0 ? '' : ' hidden'}>${page.items.map((item) => placed(item, strings)).join('')}</div>`)
    .join('');
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${escape(strings.title)}</title>
<style>${STYLE}</style>
</head>
<body>
<header>${tabs}<div class="tools"><button type="button" data-zoom="0.8" aria-label="${escape(strings.zoomOut)}">−</button><button type="button" data-fit title="${escape(strings.fit)}" data-level></button><button type="button" data-zoom="1.25" aria-label="${escape(strings.zoomIn)}">+</button><a data-onlook href="#">${escape(strings.openInOnlook)}</a></div></header>
<main>${worlds}</main>
<footer>${escape(strings.hint)}</footer>
<script>${SCRIPT}</script>
</body>
</html>
`;
}
