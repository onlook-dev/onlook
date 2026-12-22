import type { Size } from './impact-capture.js';

export interface ViewPair {
  readonly name: string;
  readonly before: { readonly file: string; readonly size: Size };
  readonly after: { readonly file: string; readonly size: Size };
}

const SHOT_SCALE = 2;
const GUTTER = 48;

const text = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const attribute = (value: string): string => text(value).replace(/"/g, '&quot;');

const shot = (side: 'before' | 'after', { file, size }: ViewPair['before']): string =>
  `<img class="${side}" loading="lazy" decoding="async" draggable="false" src="${attribute(`${side}/${encodeURIComponent(file)}`)}" width="${size.width / SHOT_SCALE}" height="${size.height / SHOT_SCALE}">`;

/** A page beside `before/` and `after/` that lays every pair out on a surface to pan and zoom, opening at the size the showroom drew them. */
export function viewPage(pairs: readonly ViewPair[]): string {
  const rows = pairs
    .map((pair, index) => `<div class="pair"><b>${index + 1}</b><span>${text(pair.name)}</span>${shot('before', pair.before)}${shot('after', pair.after)}</div>`)
    .join('\n');
  return `<!doctype html>
<meta charset="utf-8">
<title>impact</title>
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; background: #000; color: #5a5a5a; font: 11px system-ui; cursor: grab; touch-action: none; user-select: none; }
  body.dragging { cursor: grabbing; }
  #world { position: absolute; left: 0; top: 0; transform-origin: 0 0; will-change: transform; }
  .pair { display: grid; grid-template-columns: 1fr ${GUTTER}px 1fr; gap: 10px 0; align-items: center; margin-bottom: 56px; }
  .pair b { grid-column: 2; font-weight: 400; text-align: center; color: #8a8a8a; }
  .pair span { white-space: nowrap; }
  .before { grid-column: 1; justify-self: end; }
  .after { grid-column: 3; justify-self: start; }
  img { display: block; }
</style>
<div id="world">
${rows}
</div>
<script>
  const world = document.getElementById('world');
  const view = { x: 0, y: 0, scale: 1 };
  const draw = () => { world.style.transform = 'translate(' + view.x + 'px,' + view.y + 'px) scale(' + view.scale + ')'; };
  const home = () => { view.scale = 1; view.x = (innerWidth - world.offsetWidth) / 2; view.y = 40; draw(); };
  const zoom = (factor, x, y) => {
    const scale = Math.min(16, Math.max(0.05, view.scale * factor));
    view.x = x - (x - view.x) * (scale / view.scale);
    view.y = y - (y - view.y) * (scale / view.scale);
    view.scale = scale;
    draw();
  };
  addEventListener('wheel', (event) => {
    event.preventDefault();
    if (event.ctrlKey || event.metaKey) zoom(Math.exp(-event.deltaY / 100), event.clientX, event.clientY);
    else { view.x -= event.deltaX; view.y -= event.deltaY; draw(); }
  }, { passive: false });
  let pinched = 1;
  addEventListener('gesturestart', (event) => { event.preventDefault(); pinched = 1; });
  addEventListener('gesturechange', (event) => {
    event.preventDefault();
    zoom(event.scale / pinched, event.clientX, event.clientY);
    pinched = event.scale;
  });
  addEventListener('pointerdown', (event) => { document.body.setPointerCapture(event.pointerId); document.body.classList.add('dragging'); });
  addEventListener('pointerup', () => document.body.classList.remove('dragging'));
  addEventListener('pointermove', (event) => {
    if (!document.body.classList.contains('dragging')) return;
    view.x += event.movementX; view.y += event.movementY; draw();
  });
  addEventListener('keydown', (event) => {
    if (event.key === '0') home();
    if (event.key === '=' || event.key === '+') zoom(1.25, innerWidth / 2, innerHeight / 2);
    if (event.key === '-') zoom(0.8, innerWidth / 2, innerHeight / 2);
  });
  home();
</script>
`;
}
