import type { WebContentsView } from 'electron';

export type FramePicture =
  | { readonly kind: 'loading'; readonly ready: boolean }
  | { readonly kind: 'drawn' }
  | { readonly kind: 'stale' };

export type FrameState = FramePicture | { readonly kind: 'failed'; readonly picture: Exclude<FramePicture, { kind: 'drawn' }> };

export type FrameEvent = 'ready' | 'navigated' | 'drawn' | 'resized' | 'failed' | 'recovered';

export class ViewFrame {
  private current: FrameState = { kind: 'loading', ready: false };

  get state(): FrameState {
    return this.current;
  }

  get picture(): FramePicture {
    return this.current.kind === 'failed' ? this.current.picture : this.current;
  }

  get ready(): boolean {
    const picture = this.picture;
    return picture.kind !== 'loading' || picture.ready;
  }

  get drawable(): boolean {
    return this.picture.kind === 'drawn';
  }

  get failed(): boolean {
    return this.current.kind === 'failed';
  }

  dispatch(event: FrameEvent): void {
    const picture = this.picture;
    switch (event) {
      case 'drawn':
        this.current = { kind: 'drawn' };
        return;
      case 'failed':
        if (!this.failed && picture.kind !== 'drawn') this.current = { kind: 'failed', picture };
        return;
      case 'recovered':
        this.current = picture;
        return;
      case 'ready':
      case 'navigated':
        if (picture.kind === 'loading') this.replacePicture({ kind: 'loading', ready: event === 'ready' });
        return;
      case 'resized':
        if (picture.kind === 'drawn') this.replacePicture({ kind: 'stale' });
        return;
      default: {
        const unreached: never = event;
        throw new Error(`unhandled frame event ${String(unreached)}`);
      }
    }
  }

  private replacePicture(picture: FramePicture): void {
    this.current = this.failed && picture.kind !== 'drawn' ? { kind: 'failed', picture } : picture;
  }
}

const frames = new WeakMap<WebContentsView, ViewFrame>();

export function frameFor(view: WebContentsView): ViewFrame {
  let frame = frames.get(view);
  if (frame === undefined) {
    frame = new ViewFrame();
    frames.set(view, frame);
  }
  return frame;
}
