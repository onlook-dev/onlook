import { create } from 'zustand';
import './canvas.css';

const NOTICE_MS = 2400;
export const NOTICE_RISE_MS = 180;

interface NoticeState {
  text: string | null;
  id: number;
}

const useNotice = create<NoticeState>(() => ({ text: null, id: 0 }));
let clearTimer: ReturnType<typeof setTimeout> | undefined;

export function showCanvasNotice(text: string): void {
  const id = useNotice.getState().id + 1;
  useNotice.setState({ text, id });
  clearTimeout(clearTimer);
  clearTimer = setTimeout(() => {
    if (useNotice.getState().id === id) useNotice.setState({ text: null });
  }, NOTICE_MS);
}

export function CanvasNotice(): React.JSX.Element | null {
  const { text, id } = useNotice();
  if (text === null) return null;
  return (
    <div className="canvas-notice-clip">
      <div key={id} role="status" className="canvas-notice" data-testid="canvas-notice">{text}</div>
    </div>
  );
}
