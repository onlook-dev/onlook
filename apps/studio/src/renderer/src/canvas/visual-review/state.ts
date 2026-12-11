import { create } from 'zustand';

interface VisualReviewUiState {
  /** The Frame whose review is open, or null when the dialog is closed. */
  frameId: string | null;
  open: (frameId: string) => void;
  close: () => void;
}

/** Where focus goes back to: the menu item that opened the review is gone by then, so its opener is kept. */
let returnFocusTo: HTMLElement | null = null;

export const useVisualReview = create<VisualReviewUiState>()((set) => ({
  frameId: null,
  open: (frameId) => {
    returnFocusTo = typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null);
    set({ frameId });
  },
  close: () => {
    set({ frameId: null });
    const target = returnFocusTo;
    returnFocusTo = null;
    if (target !== null && target.isConnected) target.focus();
  },
}));

export function openVisualReview(frameId: string): void {
  useVisualReview.getState().open(frameId);
}
