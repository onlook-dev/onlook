export async function withDeadline<Result, Fallback = never>(
  work: Promise<Result>,
  milliseconds: number,
  expired: () => Fallback,
  options: { unref?: boolean } = {},
): Promise<Result | Fallback> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<Fallback>((resolve, reject) => {
        timer = setTimeout(() => {
          try { resolve(expired()); } catch (error) { reject(error); }
        }, milliseconds);
        if (options.unref && typeof timer !== 'number') timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
