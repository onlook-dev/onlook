export interface CancelToken {
  readonly canceled: boolean;
  readonly signal: AbortSignal;
  readonly whenCanceled: Promise<void>;
  cancel(): void;
}

export function createCancelToken(): CancelToken {
  const controller = new AbortController();
  let flip: () => void = () => undefined;
  const whenCanceled = new Promise<void>((resolve) => {
    flip = resolve;
  });
  return {
    get canceled() {
      return controller.signal.aborted;
    },
    signal: controller.signal,
    whenCanceled,
    cancel() {
      controller.abort();
      flip();
    },
  };
}
