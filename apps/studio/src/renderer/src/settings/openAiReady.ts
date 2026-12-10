import type { OpenAiProviderView } from '@studio/events';

/** An endpoint, a model and a saved key: the three things a turn needs, and the whole of "configured". */
export function isOpenAiReady(view: OpenAiProviderView | undefined): boolean {
  return view !== undefined && view.baseUrl !== '' && view.model !== '' && view.hasApiKey;
}
