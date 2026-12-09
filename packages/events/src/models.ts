import type { ModelChoice } from './events.js';

export type ModelAlias = 'fable' | 'opus' | 'sonnet';

const MODELS: Record<ModelAlias, string> = {
  fable: 'Fable',
  opus: 'Opus',
  sonnet: 'Sonnet',
};

export const MODEL_ALIASES = Object.keys(MODELS) as ModelAlias[];

export const PROVIDER_DEFAULT_MODEL = 'default';

export type ModelSelection =
  | { kind: 'picked'; model: string }
  | { kind: 'default'; resolved?: string };

export function modelSelectionFor(pick: string | undefined, resolved?: string): ModelSelection {
  if (pick !== undefined && pick !== PROVIDER_DEFAULT_MODEL) return { kind: 'picked', model: pick };
  return resolved === undefined ? { kind: 'default' } : { kind: 'default', resolved };
}

export function pickedModel(selection: ModelSelection): string | undefined {
  return selection.kind === 'picked' ? selection.model : undefined;
}

export function selectedModel(selection: ModelSelection): string | undefined {
  return selection.kind === 'picked' ? selection.model : selection.resolved;
}

export function providerDefaultModel(choices: readonly Pick<ModelChoice, 'value' | 'resolvedModel'>[]): string | undefined {
  return choices.find((choice) => choice.value === PROVIDER_DEFAULT_MODEL)?.resolvedModel;
}

export function resolveDefaultModel(
  harness: HarnessId,
  choices: readonly ModelChoice[] | undefined,
  providerDefault?: string,
): { model: string; resolved?: string } | undefined {
  if (harness === 'claude') {
    if (choices === undefined || choices.length === 0) return { model: 'opus' };
    const opus = findModelChoice(choices, 'opus');
    if (opus) return { model: 'opus', resolved: opus.resolvedModel ?? opus.value };
  } else if (harness === 'openai') {
    // The configured provider names its own default; with none, the first model it offers is the default.
    const first = providerDefault ?? providerDefaultModel(choices ?? []) ?? choices?.[0]?.value;
    if (first !== undefined) return { model: first, resolved: first };
  } else {
    const sol = choices?.filter((choice) => /^gpt-\d+(?:\.\d+)*-sol$/.test(choice.value))
      .sort((left, right) => {
        const leftVersion = left.value.slice(4, -4).split('.').map(Number);
        const rightVersion = right.value.slice(4, -4).split('.').map(Number);
        for (let index = 0; index < Math.max(leftVersion.length, rightVersion.length); index++) {
          const difference = (rightVersion[index] ?? 0) - (leftVersion[index] ?? 0);
          if (difference !== 0) return difference;
        }
        return 0;
      })[0];
    if (sol) return { model: sol.value, resolved: sol.resolvedModel ?? sol.value };
  }
  const fallback = providerDefault ?? (choices === undefined ? undefined : providerDefaultModel(choices));
  if (fallback !== undefined) return { model: fallback, resolved: fallback };
  return harness === 'claude' ? { model: PROVIDER_DEFAULT_MODEL } : undefined;
}

export function modelLabel(modelId: string): string {
  const id = modelId.toLowerCase().replace(/\[[^[\]]*\]$/, '');
  const gpt = id.match(/^gpt-(\d+(?:\.\d+)?)((?:-[a-z0-9]+)*)$/);
  if (gpt) {
    const suffix = (gpt[2] ?? '')
      .split('-')
      .filter(Boolean)
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1));
    return ['GPT', gpt[1], ...suffix].join(' ');
  }
  for (const alias of MODEL_ALIASES) {
    const match = id.match(new RegExp(`(?:^|-)${alias}(?:-|$)(.*)`));
    if (!match) continue;

    const [major, minor] = (match[1] ?? '').split('-');
    if (!major || !/^\d+$/.test(major)) return MODELS[alias];
    if (minor && /^\d{1,2}$/.test(minor)) return `${MODELS[alias]} ${major}.${minor}`;
    return `${MODELS[alias]} ${major}`;
  }
  return modelId;
}

export function modelDisplayName(choice: Pick<ModelChoice, 'value' | 'resolvedModel' | 'displayName'>): string {
  const id = choice.resolvedModel ?? choice.value;
  const label = modelLabel(id);
  if (label === id) return choice.displayName || choice.value;
  return label;
}

const CONTEXT_WINDOW_SUFFIX = /\[1m\]$/i;

export function offeredModels<T extends Pick<ModelChoice, 'value'>>(choices: readonly T[]): T[] {
  const withWindow = new Set(
    choices
      .map((c) => c.value.toLowerCase())
      .filter((v) => CONTEXT_WINDOW_SUFFIX.test(v))
      .map((v) => v.replace(CONTEXT_WINDOW_SUFFIX, '')),
  );
  return choices.filter((c) => {
    const value = c.value.toLowerCase();
    if (value === PROVIDER_DEFAULT_MODEL) return false;
    return CONTEXT_WINDOW_SUFFIX.test(value) || !withWindow.has(value);
  });
}

export function findModelChoice(
  options: readonly ModelChoice[],
  value: string | null | undefined,
): ModelChoice | undefined {
  if (value === null || value === undefined) return undefined;
  const exact = options.find((option) => option.value === value || option.resolvedModel === value);
  if (exact) return exact;
  const bare = (id: string): string => id.toLowerCase().replace(CONTEXT_WINDOW_SUFFIX, '');
  const wanted = bare(value);
  return options.find(
    (option) => bare(option.value) === wanted || (option.resolvedModel !== undefined && bare(option.resolvedModel) === wanted),
  );
}

export type HarnessId = 'claude' | 'codex' | 'openai';

export const HARNESS_IDS = ['claude', 'codex', 'openai'] as const satisfies readonly HarnessId[];

export function isHarnessId(value: unknown): value is HarnessId {
  return HARNESS_IDS.some((id) => id === value);
}
