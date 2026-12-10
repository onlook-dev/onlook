import { create } from 'zustand';

interface VisualReviewUiState {
  /** The Frame whose review is open, or null when the dialog is closed. */
  frameId: string | null;
  open: (frameId: string) => void;
  close: () => void;
}

export const useVisualReview = create<VisualReviewUiState>()((set) => ({
  frameId: null,
  open: (frameId) => set({ frameId }),
  close: () => set({ frameId: null }),
}));

export function openVisualReview(frameId: string): void {
  useVisualReview.getState().open(frameId);
}
