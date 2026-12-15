import { EVIDENCE_DOM_PATH_MAX } from '@studio/events';
import type { FrameEvaluation } from '../canvas/frame-failure.js';
import type { WhyNot } from './blank-projects.js';

export const SELECTOR_LIMIT = EVIDENCE_DOM_PATH_MAX;

export type ElementFound = { found: true; label: string } | ({ found: false } & WhyNot);

/** Runs in the Frame's page through evaluate, which hands back the returned value as JSON: names the first element the selector matches, as tag#id.class, with the start of its text. */
export function elementProbeScript(selector: string): string {
  return `(() => {
  let el;
  try { el = document.querySelector(${JSON.stringify(selector)}); } catch { return { invalid: true }; }
  if (el === null) return { missing: true };
  const id = el.id ? '#' + el.id : '';
  const classes = typeof el.className === 'string' ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 3).map((name) => '.' + name).join('') : '';
  const text = (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40);
  return { tag: el.tagName.toLowerCase() + id + classes, text };
})()`;
}

export function elementFound(result: FrameEvaluation): ElementFound {
  if (!result.ok) return { found: false, errorReason: result.failure, reason: `Onlook could not look inside the Frame: ${result.reason}` };
  if (!('value' in result)) return { found: false, errorReason: 'frame_not_loaded', reason: 'The Frame navigated while Onlook looked for the element.' };
  let parsed: { invalid?: boolean; missing?: boolean; tag?: string; text?: string };
  try {
    parsed = JSON.parse(result.value) as typeof parsed;
  } catch {
    return { found: false, errorReason: 'onlook_failed', reason: 'Onlook could not read what the Frame answered.' };
  }
  if (parsed.invalid === true) return { found: false, errorReason: 'invalid_input', reason: 'That selector is not valid CSS.' };
  if (parsed.missing === true || parsed.tag === undefined) return { found: false, errorReason: 'not_found', reason: 'No element in the Frame matches that selector.' };
  return { found: true, label: parsed.text === undefined || parsed.text === '' ? `<${parsed.tag}>` : `<${parsed.tag}> "${parsed.text}"` };
}
