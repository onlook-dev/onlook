import type { Locator } from '@playwright/test';

export async function sampleGitMotion(pill: Locator, destination: string, change: () => Promise<unknown>) {
  const handle = await pill.evaluateHandle((node, destination) => {
    const read = () => {
      const style = getComputedStyle(node);
      return { background: style.backgroundColor, border: style.boxShadow, width: node.getBoundingClientRect().width };
    };
    const label = node.querySelector('[data-label-active]');
    const glyph = node.querySelector('[data-glyph-active]');
    const before = read();
    const frames: ReturnType<typeof read>[] = [];
    let started: number | undefined;
    const durations: Record<string, number> = {};
    const deadline = performance.now() + 5000;
    const result = new Promise<{ before: typeof before; frames: typeof frames; durations: typeof durations }>((resolve, reject) => {
      const frame = (now: number) => {
        if (!node.isConnected || (label && !node.contains(label)) || (glyph && !node.contains(glyph)) || now >= deadline) {
          reject(new Error('The Git button was replaced or never reached its new state'));
          return;
        }
        if (node.getAttribute('data-publishing') === destination) started ??= now;
        if (started !== undefined) {
          frames.push(read());
          for (const animation of node.getAnimations({ subtree: true })) {
            if (animation instanceof CSSTransition && animation.effect) {
              if (animation.transitionProperty === 'background-color' &&
                animation.effect instanceof KeyframeEffect && animation.effect.target !== node) continue;
              durations[animation.transitionProperty] = Number(animation.effect.getTiming().duration);
            }
          }
          if (now - started >= 400) {
            resolve({ before, frames, durations });
            return;
          }
        }
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    });
    void result.catch(() => undefined);
    return { result };
  }, destination);
  try {
    await change();
    const { before, frames, durations } = await handle.evaluate(({ result }) => result);
    return {
      before, frames, durations,
      changed: (key: keyof typeof before): number => {
        const settled = frames.at(-1)?.[key];
        if (settled === before[key]) return 0;
        return new Set(frames.map((frame) => frame[key]).filter((value) => value !== before[key] && value !== settled)).size;
      },
    };
  } finally {
    await handle.dispose();
  }
}
