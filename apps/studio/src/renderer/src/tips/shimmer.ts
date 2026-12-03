const LIGHT_RADIUS = 22;
const TIMING = { duration: 9_000, delay: 1_600, iterations: Infinity, easing: 'linear' };
const LAP = [
  { offset: 0, distance: 0, opacity: 0 },
  { offset: 0.04, distance: 0.13, opacity: 0.55 },
  { offset: 0.08, distance: 0.28, opacity: 1 },
  { offset: 0.20, distance: 0.72, opacity: 1 },
  { offset: 0.24, distance: 0.87, opacity: 0.55 },
  { offset: 0.28, distance: 1, opacity: 0 },
  { offset: 1, distance: 1, opacity: 0 },
];
const BLOOM: Keyframe[] = [
  { offset: 0, opacity: 0, easing: 'ease-in-out' },
  { offset: 0.14, opacity: 1, easing: 'ease-in-out' },
  { offset: 0.30, opacity: 0, easing: 'ease-in-out' },
  { offset: 1, opacity: 0 },
];

export function tipsLapKeyframes(width: number, height: number, from: 0 | 0.5): Keyframe[] {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return [];

  const radius = Math.min(width, height) / 2;
  const horizontal = width - 2 * radius;
  const vertical = height - 2 * radius;
  const corner = Math.PI * radius / 2;
  const lengths = [horizontal, corner, vertical, corner, horizontal, corner, vertical, corner];
  const poses = [
    { x: radius, y: radius, angle: -90 },
    { x: width - radius, y: radius, angle: -90 },
    { x: width - radius, y: radius, angle: 0 },
    { x: width - radius, y: height - radius, angle: 0 },
    { x: width - radius, y: height - radius, angle: 90 },
    { x: radius, y: height - radius, angle: 90 },
    { x: radius, y: height - radius, angle: 180 },
    { x: radius, y: radius, angle: 180 },
    { x: radius, y: radius, angle: 270 },
  ];
  const perimeter = lengths.reduce((total, length) => total + length, 0);
  const boundaries = [0];
  for (const length of lengths) boundaries.push((boundaries.at(-1) ?? 0) + length);

  const stops = LAP.map((stop) => ({ ...stop }));
  for (const boundary of boundaries) {
    for (const turn of [0, 1]) {
      const distance = boundary / perimeter + turn - from;
      for (let index = 0; index < LAP.length - 1; index += 1) {
        const start = LAP[index];
        const end = LAP[index + 1];
        if (!start || !end || distance <= start.distance || distance >= end.distance) continue;
        const fraction = (distance - start.distance) / (end.distance - start.distance);
        stops.push({
          offset: start.offset + fraction * (end.offset - start.offset),
          distance,
          opacity: start.opacity + fraction * (end.opacity - start.opacity),
        });
      }
    }
  }

  return stops.sort((left, right) => left.offset - right.offset).map((stop) => {
    const position = from + stop.distance;
    const turn = Math.floor(position);
    const distance = (position - turn) * perimeter;
    let segment = lengths.findIndex((length, index) => length > 0 && distance <= (boundaries[index + 1] ?? 0));
    if (segment === -1) segment = lengths.length - 1;
    const start = poses[segment];
    const end = poses[segment + 1];
    const length = lengths[segment];
    if (!start || !end || !length) throw new Error('Tips shimmer path has no segment');
    const fraction = (distance - (boundaries[segment] ?? 0)) / length;
    const centerX = start.x + fraction * (end.x - start.x);
    const centerY = start.y + fraction * (end.y - start.y);
    const angle = start.angle + fraction * (end.angle - start.angle) + turn * 360;
    return {
      offset: stop.offset,
      opacity: stop.opacity,
      transform: `translate(${centerX - LIGHT_RADIUS}px, ${centerY - LIGHT_RADIUS}px) rotate(${angle}deg) translate(${radius}px, 0px) rotate(${-angle}deg)`,
    };
  });
}

export function startTipsShimmer(ring: HTMLElement, bloom: HTMLElement): () => void {
  const lights = Array.from(ring.querySelectorAll<HTMLElement>('.tips-pill-light'));
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let state: 'waiting' | 'running' | 'paused' | 'disposed' = 'waiting';
  let size: { width: number; height: number } | undefined;
  let animations: Animation[] = [];

  const cancel = (): void => {
    for (const animation of animations) animation.cancel();
    animations = [];
  };
  const updateVisibility = (): void => {
    if (state === 'disposed' || animations.length === 0) return;
    const next = getComputedStyle(ring).getPropertyValue('--studio-animation-state').trim() === 'paused' ? 'paused' : 'running';
    if (state === next) return;
    for (const animation of animations) {
      if (next === 'paused') animation.pause();
      else animation.play();
    }
    state = next;
  };
  const rebuild = (): void => {
    if (state === 'disposed') return;
    const currentTime = animations[0]?.currentTime ?? 0;
    cancel();
    state = 'waiting';
    if (reducedMotion.matches || !size) return;
    const first = tipsLapKeyframes(size.width, size.height, 0);
    const second = tipsLapKeyframes(size.width, size.height, 0.5);
    if (first.length === 0 || second.length === 0) return;
    animations = lights.map((light, index) => light.animate(index === 0 ? first : second, TIMING));
    animations.push(bloom.animate(BLOOM, TIMING));
    for (const animation of animations) animation.currentTime = currentTime;
    updateVisibility();
  };
  const resize = new ResizeObserver((entries) => {
    if (state === 'disposed') return;
    for (const entry of entries) {
      if (entry.target !== ring) continue;
      const box = entry.borderBoxSize[0];
      if (!box || (size?.width === box.inlineSize && size.height === box.blockSize)) continue;
      size = { width: box.inlineSize, height: box.blockSize };
      rebuild();
    }
  });
  const visibility = new MutationObserver(updateVisibility);
  resize.observe(ring, { box: 'border-box' });
  visibility.observe(ring, { attributes: true, attributeFilter: ['style'] });
  reducedMotion.addEventListener('change', rebuild);

  return () => {
    if (state === 'disposed') return;
    state = 'disposed';
    resize.disconnect();
    visibility.disconnect();
    reducedMotion.removeEventListener('change', rebuild);
    cancel();
  };
}
