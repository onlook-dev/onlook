/// <reference types="vite/client" />

import type { StudioBridge, StudioPreviewBridge } from '@studio/events';

declare global {
  interface Window {
    studio: StudioBridge;
    studioPreview: StudioPreviewBridge;
  }
}

declare module '*.css';

export {};
