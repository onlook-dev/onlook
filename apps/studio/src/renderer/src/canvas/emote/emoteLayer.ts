import type { AnimationItem, LottiePlayer } from 'lottie-web/build/player/lottie_light_canvas';
import type { AgentFeeling } from '@studio/events';
import { burstLength, particleAt, planBurst, type Particle } from './burst.js';
import { FEELINGS } from './feelings.js';
import { cursorNow, emoteOrigin } from './origin.js';

type Point = { x: number; y: number };
type Camera = { x: number; y: number; zoom: number };
type Box = { x: number; y: number; width: number; height: number };
type Span = { left: number; right: number; top: number; bottom: number };

const EMOJI = import.meta.glob<string>('./emoji/*.json', { query: '?raw', import: 'default' });

const RASTER = 96;
const SPRITE_FPS = 30;
const TAG_GAP = 3;
const TAG_H = 15;
const TAG_PAD = 6;

class Sprites {
  private readonly frames = new Map<number, HTMLCanvasElement>();
  private readonly scratch: HTMLCanvasElement;
  private readonly anim: AnimationItem;
  private readonly count: number;
  private readonly step: number;

  constructor(lottie: LottiePlayer, json: string) {
    this.scratch = document.createElement('canvas');
    this.scratch.width = RASTER;
    this.scratch.height = RASTER;
    const context = this.scratch.getContext('2d')!;
    const data = JSON.parse(json) as { fr: number; ip: number; op: number };
    this.step = Math.max(1, Math.round(data.fr / SPRITE_FPS));
    this.count = Math.max(1, Math.floor((data.op - data.ip) / this.step));
    this.anim = lottie.loadAnimation({
      renderer: 'canvas',
      loop: true,
      autoplay: false,
      animationData: data,
      rendererSettings: { context, clearCanvas: true },
    } as Parameters<typeof lottie.loadAnimation>[0]);
  }

  at(seconds: number): HTMLCanvasElement {
    const index = ((Math.floor(seconds * SPRITE_FPS) % this.count) + this.count) % this.count;
    let frame = this.frames.get(index);
    if (frame === undefined) {
      this.anim.goToAndStop(index * this.step, true);
      frame = document.createElement('canvas');
      frame.width = RASTER;
      frame.height = RASTER;
      frame.getContext('2d')!.drawImage(this.scratch, 0, 0);
      this.frames.set(index, frame);
    }
    return frame;
  }

  dispose(): void {
    this.anim.destroy();
    this.frames.clear();
  }
}

interface Burst {
  particles: Particle[];
  anchors: (Point | null)[];
  origin: Point;
  isFromCursor: boolean;
  startedAt: number;
  endsAt: number;
  name: string;
  accent: string;
  font: string;
  sprites: Sprites;
}

export interface EmoteSurface {
  camera(): Camera;
  /** The part of the canvas the panels leave in view, in the canvas element's px. */
  span(): Span;
  frameBox(id: string): Box | null;
}

export interface EmoteLayer {
  play(request: { feeling: AgentFeeling; name: string; frameId: string | null; isReduced: boolean }): void;
  dispose(): void;
}

/** Draws agent emote bursts on one canvas over the Canvas; it animates only while a burst is alive. */
export function createEmoteLayer(canvas: HTMLCanvasElement, surface: EmoteSurface): EmoteLayer {
  const context = canvas.getContext('2d')!;
  const sprites = new Map<string, Promise<Sprites>>();
  const bursts: Burst[] = [];
  let seed = Math.random() * 1_000;
  let frame = 0;
  let isDisposed = false;

  const spritesFor = (codepoint: string): Promise<Sprites> => {
    let loading = sprites.get(codepoint);
    if (loading === undefined) {
      const json = EMOJI[`./emoji/${codepoint}.json`];
      if (json === undefined) return Promise.reject(new Error(`no emoji ${codepoint}`));
      loading = Promise.all([import('lottie-web/build/player/lottie_light_canvas'), json()]).then(([player, data]) => new Sprites(player.default, data));
      sprites.set(codepoint, loading);
    }
    return loading;
  };

  const fit = (): number => {
    const dpr = window.devicePixelRatio || 1;
    const width = Math.round(canvas.clientWidth * dpr);
    const height = Math.round(canvas.clientHeight * dpr);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    return dpr;
  };

  const drawTag = (name: string, x: number, top: number, alpha: number, accent: string, font: string): void => {
    context.font = `600 11px ${font}`;
    const width = Math.ceil(context.measureText(name).width) + TAG_PAD * 2;
    const left = x - width / 2;
    context.globalAlpha = alpha;
    context.shadowColor = 'rgba(0,0,0,0.35)';
    context.shadowBlur = 3;
    context.shadowOffsetY = 1;
    context.fillStyle = accent;
    context.beginPath();
    context.roundRect(left, top, width, TAG_H, TAG_H / 2);
    context.fill();
    context.shadowColor = 'transparent';
    context.fillStyle = 'white';
    context.textBaseline = 'middle';
    context.fillText(name, left + TAG_PAD, top + TAG_H / 2 + 0.5);
  };

  const clear = (): void => {
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, canvas.width, canvas.height);
  };

  const tick = (now: number): void => {
    frame = 0;
    for (let k = bursts.length - 1; k >= 0; k--) if (now > bursts[k]!.endsAt) bursts.splice(k, 1);
    clear();
    if (bursts.length === 0 || isDisposed) return;
    const dpr = fit();
    const camera = surface.camera();
    for (const burst of bursts) {
      const ms = now - burst.startedAt;
      for (let k = burst.particles.length - 1; k >= 0; k--) {
        const p = burst.particles[k]!;
        const f = particleAt(p, ms);
        if (f === null) continue;
        burst.anchors[k] ??= (burst.isFromCursor ? cursorNow() : null) ?? burst.origin;
        const anchor = burst.anchors[k]!;
        const sx = anchor.x * camera.zoom + camera.x;
        const sy = anchor.y * camera.zoom + camera.y;
        context.setTransform(dpr, 0, 0, dpr, 0, 0);
        context.translate(sx + f.x, sy + f.y);
        context.rotate((f.rotate * Math.PI) / 180);
        context.scale(f.scale, f.scale);
        context.globalAlpha = f.opacity;
        context.drawImage(burst.sprites.at(f.sprite), -p.size / 2, -p.size / 2, p.size, p.size);
        const tagTop = f.y + (p.size / 2) * f.scale + TAG_GAP;
        const reveal = p.isStill ? 1 : Math.min(1, Math.max(0, (-(tagTop + TAG_H) - 4) / 10));
        if (k === 0 && reveal > 0) {
          context.setTransform(dpr, 0, 0, dpr, 0, 0);
          drawTag(burst.name, sx + f.x, sy + tagTop, f.opacity * reveal, burst.accent, burst.font);
        }
      }
    }
    context.globalAlpha = 1;
    frame = requestAnimationFrame(tick);
  };

  const wake = (): void => {
    if (frame === 0 && !isDisposed) frame = requestAnimationFrame(tick);
  };

  return {
    play({ feeling, name, frameId, isReduced }) {
      const shape = FEELINGS[feeling];
      seed += 1;
      const particles = planBurst(shape, seed, isReduced);
      const frameBox = frameId === null ? null : surface.frameBox(frameId);
      const origin = emoteOrigin({ frame: frameBox, camera: surface.camera(), span: surface.span() });
      void spritesFor(shape.codepoint).then((loaded) => {
        if (isDisposed) return;
        const startedAt = performance.now();
        const style = getComputedStyle(canvas);
        bursts.push({
          particles,
          anchors: particles.map(() => null),
          origin: origin.at,
          isFromCursor: origin.from === 'cursor',
          startedAt,
          endsAt: startedAt + burstLength(particles),
          name,
          accent: style.getPropertyValue('--color-accent').trim(),
          font: style.getPropertyValue('--font-family-sans').trim() || 'system-ui, sans-serif',
          sprites: loaded,
        });
        wake();
      });
    },
    dispose() {
      isDisposed = true;
      if (frame !== 0) cancelAnimationFrame(frame);
      bursts.length = 0;
      clear();
      for (const loading of sprites.values()) void loading.then((loaded) => loaded.dispose());
      sprites.clear();
    },
  };
}
