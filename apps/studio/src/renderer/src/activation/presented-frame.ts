import { studio } from '../bridge.js';

export function observePresentedFrame(): () => void {
  type Run = { phase: 'layout' | 'paint' | 'painted' | 'reported' | 'cancelled'; frame: number };
  let current: Run | undefined;
  let owner: number | undefined;
  const report = (): void => {
    if (current?.phase !== 'painted' || owner === undefined) return;
    current.phase = 'reported';
    studio().tabPresented(owner);
  };
  const unsubscribe = studio().onTabFrameOwner(next => {
    if (owner !== undefined && next <= owner) return;
    owner = next;
    if (current?.phase === 'reported') current.phase = 'painted';
    report();
  });
  const cancel = (): void => {
    if (current === undefined) return;
    current.phase = 'cancelled';
    cancelAnimationFrame(current.frame);
    current = undefined;
  };
  const start = (): void => {
    cancel();
    if (document.visibilityState === 'hidden') return;
    const run: Run = { phase: 'layout', frame: 0 };
    current = run;
    run.frame = requestAnimationFrame(() => {
      if (current !== run || run.phase !== 'layout') return;
      run.phase = 'paint';
      run.frame = requestAnimationFrame(() => {
        if (current !== run || run.phase !== 'paint') return;
        run.phase = 'painted';
        report();
      });
    });
  };
  document.addEventListener('visibilitychange', start);
  window.addEventListener('pagehide', cancel);
  start();
  studio().uiReady();
  return () => {
    cancel();
    document.removeEventListener('visibilitychange', start);
    window.removeEventListener('pagehide', cancel);
    unsubscribe();
  };
}
