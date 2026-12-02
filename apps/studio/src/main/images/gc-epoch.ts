const generation = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

export function invalidateImageGc(): void { Atomics.add(generation, 0, 1); }

export function imageGcOwner(): { signal: SharedArrayBuffer; version: number } {
  return { signal: generation.buffer as SharedArrayBuffer, version: Atomics.load(generation, 0) };
}
