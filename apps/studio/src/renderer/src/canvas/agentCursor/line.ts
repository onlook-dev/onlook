import { minimumJerk } from './motion.js';
import './line.css';

const TEXT_MAX = 280;
const LINE_H = 18;
const PAD_X = 10;
const PAD_Y = 5;
const CHAR_MS = 25;
const ENTER_MS = 200;
const EXIT_MS = 220;
const SWAP_TYPE_FROM = 60;
const SWAP_FADE_MS = 120;
const BLEND_MS = 300;
const EDGE_FADE = 28;

interface Shown {
  text: string;
  at: number;
  delay: number;
  times: number[];
  clip: HTMLElement;
  span: HTMLElement;
}

const ramp = (t: number, length: number): number => Math.min(1, Math.max(0, t / length));
const lerp = (a: number, b: number, k: number): number => a + (b - a) * k;

function schedule(text: string): number[] {
  const times: number[] = [];
  let at = 0;
  for (let k = 0; k < text.length; k++) {
    const wobble = 0.75 + ((((Math.sin((k + 1) * 12.9898 + text.length * 78.233) * 43758.5453) % 1) + 1) % 1) * 0.5;
    const after = text[k - 1];
    at += CHAR_MS * wobble * (after === ' ' ? 1.5 : after === ',' ? 3 : 1);
    times.push(at);
  }
  return times;
}

function typedCount(times: number[], elapsed: number): number {
  let n = 0;
  while (n < times.length && times[n]! <= elapsed) n++;
  return n;
}

export interface AgentLine {
  show(text: string | null, working: boolean, reduced: boolean): void;
  dispose(): void;
}

export function createAgentLine(seat: HTMLElement): AgentLine {
  const box = document.createElement('div');
  box.className = 'agent-line';
  box.dataset.testid = 'outside-agent-label';
  box.style.display = 'none';
  seat.append(box);
  const ruler = document.createElement('div');
  ruler.className = 'agent-line-text agent-line-ruler';
  box.append(ruler);
  const widths = new Map<string, number>();
  const forget = (): void => widths.clear();
  document.fonts.addEventListener('loadingdone', forget);
  let current: Shown | null = null;
  let leaving: Shown | null = null;
  let fromWidth: number | null = null;
  let enterAt = 0;
  let exitAt: number | null = null;
  let frame = 0;
  let isReduced = false;

  const widthOf = (text: string): number => {
    let width = widths.get(text);
    if (width === undefined) {
      ruler.textContent = text;
      const shown = box.getBoundingClientRect().height;
      width = text === '' || shown === 0 ? 0 : Math.ceil((ruler.getBoundingClientRect().width * box.offsetHeight) / shown);
      if (box.offsetHeight > 0) {
        if (widths.size > 4_000) widths.clear();
        widths.set(text, width);
      }
    }
    return width;
  };

  const prefix = (line: Shown, now: number): string =>
    isReduced ? line.text : line.text.slice(0, typedCount(line.times, now - line.at - line.delay));

  const boxWidth = (line: Shown, at: number): number => {
    const target = Math.min(TEXT_MAX, widthOf(prefix(line, at))) + PAD_X * 2;
    if (fromWidth === null) return target;
    return lerp(fromWidth, target, minimumJerk(ramp(at - line.at, BLEND_MS)));
  };

  const place = (line: Shown, text: string): void => {
    if (line.span.textContent !== text) line.span.textContent = text;
    const natural = widthOf(text);
    const ticker = natural > TEXT_MAX;
    line.clip.style.width = ticker ? `${String(TEXT_MAX)}px` : '';
    line.clip.style.maskImage = ticker ? `linear-gradient(to right, transparent, #000 ${String(EDGE_FADE)}px)` : '';
    line.span.style.translate = ticker ? `${String(TEXT_MAX - natural)}px 0` : '';
  };

  const make = (text: string, working: boolean, now: number, delay: number): Shown => {
    const clip = document.createElement('div');
    clip.className = 'agent-line-clip';
    const span = document.createElement('div');
    span.className = working ? 'agent-line-text agent-line-working' : 'agent-line-text';
    clip.append(span);
    box.append(clip);
    return { text, at: now, delay, times: schedule(text), clip, span };
  };

  const tick = (): void => {
    frame = 0;
    const now = performance.now();
    let busy = false;
    if (exitAt !== null) {
      const k = ramp(now - exitAt, EXIT_MS);
      const e = 1 - minimumJerk(k);
      box.style.opacity = String(Math.min(1, e * 1.25));
      box.style.scale = String(0.6 + 0.4 * e);
      if (k >= 1) {
        box.style.display = 'none';
        current?.clip.remove();
        current = null;
        exitAt = null;
      } else busy = true;
    } else if (current !== null) {
      if (leaving !== null) {
        const k = ramp(now - current.at, SWAP_FADE_MS);
        leaving.clip.style.opacity = String(1 - minimumJerk(k));
        if (k >= 1) {
          leaving.clip.remove();
          leaving = null;
        } else busy = true;
      }
      const text = prefix(current, now);
      place(current, text);
      let width = 0;
      for (let j = 0; j < 8; j++) width += boxWidth(current, now - j * 10);
      box.style.width = `${String(width / 8)}px`;
      const e = minimumJerk(ramp(now - enterAt, ENTER_MS));
      box.style.opacity = String(Math.min(1, e * 1.25));
      box.style.scale = String(0.6 + 0.4 * e);
      if (prefix(current, now - 80).length < current.text.length || now - current.at < BLEND_MS + 80 || e < 1) busy = true;
      else fromWidth = null;
    }
    if (busy) frame = requestAnimationFrame(tick);
  };

  const wake = (): void => {
    if (frame === 0) frame = requestAnimationFrame(tick);
  };

  return {
    show(text, working, reduced) {
      isReduced = reduced;
      const now = performance.now();
      if (text === null) {
        if (current === null || exitAt !== null) return;
        leaving?.clip.remove();
        leaving = null;
        exitAt = now;
        wake();
        return;
      }
      if (current !== null && exitAt === null && current.text === text) {
        current.span.classList.toggle('agent-line-working', working);
        return;
      }
      leaving?.clip.remove();
      leaving = null;
      if (current !== null && exitAt === null) {
        fromWidth = parseFloat(box.style.width) || null;
        leaving = current;
        current = make(text, working, now, reduced ? 0 : SWAP_TYPE_FROM);
      } else {
        current?.clip.remove();
        exitAt = null;
        fromWidth = null;
        enterAt = reduced ? now - ENTER_MS : now;
        box.style.display = '';
        current = make(text, working, now, 0);
      }
      box.style.height = `${String(LINE_H + PAD_Y * 2)}px`;
      tick();
    },
    dispose() {
      if (frame !== 0) cancelAnimationFrame(frame);
      box.remove();
      document.fonts.removeEventListener('loadingdone', forget);
    },
  };
}
