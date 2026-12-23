interface Bucket {
  count: number;
  /** The smallest interval this bucket received, so a percentile answers with a sample the tab really saw (ONL-3773). */
  least: number;
}

export interface Intervals {
  count: number;
  largest: number;
  buckets: Map<number, Bucket>;
}

/** Both steps divide 0.5, so no bucket straddles a rounding boundary or one of the reported band edges (ONL-3773). */
const FINE_STEP_MS = 1 / 128;
const FINE_LIMIT_MS = 64;
const COARSE_STEP_MS = 0.5;
const COARSE_LIMIT_MS = 4_160;
const FINE_BUCKETS = FINE_LIMIT_MS / FINE_STEP_MS;
const OVERFLOW_BUCKET = FINE_BUCKETS + (COARSE_LIMIT_MS - FINE_LIMIT_MS) / COARSE_STEP_MS;

function bucketOf(ms: number): number {
  if (ms < FINE_LIMIT_MS) return Math.floor(ms / FINE_STEP_MS);
  if (ms < COARSE_LIMIT_MS) return FINE_BUCKETS + Math.floor((ms - FINE_LIMIT_MS) / COARSE_STEP_MS);
  return OVERFLOW_BUCKET;
}

function floorOf(bucket: number): number {
  if (bucket < FINE_BUCKETS) return bucket * FINE_STEP_MS;
  if (bucket < OVERFLOW_BUCKET) return FINE_LIMIT_MS + (bucket - FINE_BUCKETS) * COARSE_STEP_MS;
  return COARSE_LIMIT_MS;
}

export function intervals(): Intervals {
  return { count: 0, largest: 0, buckets: new Map() };
}

export function noteInterval(counts: Intervals, ms: number): void {
  counts.count += 1;
  if (ms > counts.largest) counts.largest = ms;
  const bucket = bucketOf(ms);
  const held = counts.buckets.get(bucket);
  if (held === undefined) counts.buckets.set(bucket, { count: 1, least: ms });
  else {
    held.count += 1;
    if (ms < held.least) held.least = ms;
  }
}

export function mergeIntervals(counts: Intervals, from: Intervals): void {
  counts.count += from.count;
  if (from.largest > counts.largest) counts.largest = from.largest;
  for (const [bucket, held] of from.buckets) {
    const mine = counts.buckets.get(bucket);
    if (mine === undefined) counts.buckets.set(bucket, { count: held.count, least: held.least });
    else {
      mine.count += held.count;
      if (held.least < mine.least) mine.least = held.least;
    }
  }
}

export function percentile(counts: Intervals, rank: number): number {
  if (counts.count === 0) return 0;
  const index = Math.min(counts.count - 1, Math.ceil(rank * counts.count) - 1);
  let seen = 0;
  for (const bucket of [...counts.buckets.keys()].sort((left, right) => left - right)) {
    const held = counts.buckets.get(bucket)!;
    seen += held.count;
    if (seen > index) return held.least;
  }
  return counts.largest;
}

export function within(counts: Intervals, low: number, high: number): number {
  let total = 0;
  for (const [bucket, held] of counts.buckets) {
    const ms = floorOf(bucket);
    if (ms >= low && ms < high) total += held.count;
  }
  return total;
}
