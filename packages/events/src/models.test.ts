import { describe, expect, it } from 'bun:test';
import {
  findModelChoice,
  modelDisplayName,
  modelLabel,
  modelSelectionFor,
  offeredModels,
  pickedModel,
  PROVIDER_DEFAULT_MODEL,
  providerDefaultModel,
  resolveDefaultModel,
  selectedModel,
} from './models.js';

describe('model selection helpers', () => {
  it('normalizes an absent pick and the provider sentinel to automatic selection', () => {
    expect(PROVIDER_DEFAULT_MODEL).toBe('default');
    for (const pick of [undefined, PROVIDER_DEFAULT_MODEL]) {
      expect(modelSelectionFor(pick)).toEqual({ kind: 'default' });
      expect(modelSelectionFor(pick, 'model-a')).toEqual({ kind: 'default', resolved: 'model-a' });
    }
  });

  it('keeps an explicit pick rather than replacing it with a provider resolution', () => {
    expect(modelSelectionFor('model-a')).toEqual({ kind: 'picked', model: 'model-a' });
    expect(modelSelectionFor('model-a', 'model-b')).toEqual({ kind: 'picked', model: 'model-a' });
  });

  it('separates an explicit pick from a known provider-selected model', () => {
    const picked = modelSelectionFor('model-a');
    const unresolved = modelSelectionFor(undefined);
    const resolved = modelSelectionFor(undefined, 'model-b');
    expect(pickedModel(picked)).toBe('model-a');
    expect(selectedModel(picked)).toBe('model-a');
    expect(pickedModel(unresolved)).toBeUndefined();
    expect(selectedModel(unresolved)).toBeUndefined();
    expect(pickedModel(resolved)).toBeUndefined();
    expect(selectedModel(resolved)).toBe('model-b');
  });

  it('reads the provider resolution only from the sentinel row', () => {
    const choices = [
      { value: 'model-a', resolvedModel: 'model-a-resolved' },
      { value: PROVIDER_DEFAULT_MODEL, resolvedModel: 'model-b' },
    ] as const;
    expect(providerDefaultModel(choices)).toBe('model-b');
    expect(providerDefaultModel(choices.slice(0, 1))).toBeUndefined();
    expect(providerDefaultModel([{ value: PROVIDER_DEFAULT_MODEL }])).toBeUndefined();
    expect(providerDefaultModel([])).toBeUndefined();
  });
});

describe('resolveDefaultModel', () => {
  const sonnet = { value: 'sonnet', resolvedModel: 'claude-sonnet-4-6', displayName: 'Sonnet' };
  const opus = { value: 'opus', resolvedModel: 'claude-opus-4-6', displayName: 'Opus' };
  const providerSonnet = { value: 'default', resolvedModel: sonnet.resolvedModel, displayName: 'Default' };

  it('requests the Opus alias and resolves its offered version instead of the provider Sonnet default', () => {
    expect(resolveDefaultModel('claude', [providerSonnet, sonnet, opus], sonnet.resolvedModel)).toEqual({
      model: 'opus', resolved: opus.resolvedModel,
    });
  });

  it('resolves the context-window Opus alias without changing the requested alias', () => {
    const wide = { value: 'opus[1m]', resolvedModel: 'claude-opus-4-6[1m]', displayName: 'Opus (1M)' };
    expect(resolveDefaultModel('claude', [providerSonnet, sonnet, wide])).toEqual({
      model: 'opus', resolved: wide.resolvedModel,
    });
  });

  it('falls back to the provider default only when the known Claude catalog offers no Opus', () => {
    expect(resolveDefaultModel('claude', [sonnet], sonnet.resolvedModel)).toEqual({
      model: sonnet.resolvedModel, resolved: sonnet.resolvedModel,
    });
    expect(resolveDefaultModel('claude', [providerSonnet, sonnet])).toEqual({
      model: sonnet.resolvedModel, resolved: sonnet.resolvedModel,
    });
  });

  it('leaves the raw Claude fallback unresolved when a known catalog has neither Opus nor a provider default', () => {
    expect(resolveDefaultModel('claude', [sonnet])).toEqual({ model: 'default' });
    expect(resolveDefaultModel('claude', [{ value: 'default', displayName: 'Default' }])).toEqual({ model: 'default' });
  });

  it('requests unresolved Opus while the Claude catalog is unknown, even with a provider default', () => {
    expect(resolveDefaultModel('claude', undefined)).toEqual({ model: 'opus' });
    expect(resolveDefaultModel('claude', undefined, sonnet.resolvedModel)).toEqual({ model: 'opus' });
    expect(resolveDefaultModel('claude', [])).toEqual({ model: 'opus' });
    expect(resolveDefaultModel('claude', [], sonnet.resolvedModel)).toEqual({ model: 'opus' });
  });

  it('selects numeric Sol 6.10 over 6.9, never Astra, Terra, or ultrafast variants', () => {
    const newest = { value: 'gpt-6.10-sol', displayName: 'GPT-6.10-Sol' };
    const choices = [
      { value: 'default', resolvedModel: 'gpt-99-astra', displayName: 'Default' },
      { value: 'gpt-6.9-sol', displayName: 'GPT-6.9-Sol' },
      { value: 'gpt-99-astra', displayName: 'GPT-99-Astra' },
      { value: 'gpt-100-terra', displayName: 'GPT-100-Terra' },
      { value: 'gpt-101-sol-ultrafast', displayName: 'GPT-101-Sol-Ultrafast' },
      newest,
      { value: 'gpt-5.6-sol', displayName: 'GPT-5.6-Sol' },
    ];
    for (const offered of [choices, [...choices].reverse()]) {
      expect(resolveDefaultModel('codex', offered, 'gpt-99-astra')).toEqual({
        model: newest.value, resolved: newest.value,
      });
    }
  });

  it('keeps the runtime resolution of the selected base Sol row', () => {
    const sol = { value: 'gpt-6.1-sol', resolvedModel: 'gpt-6.1-sol-runtime', displayName: 'Sol' };
    expect(resolveDefaultModel('codex', [sol])).toEqual({ model: sol.value, resolved: sol.resolvedModel });
  });

  it('falls back to the provider default when no base Sol is offered', () => {
    const astra = { value: 'gpt-6-astra', displayName: 'Astra' };
    const choices = [astra, { value: 'gpt-7-sol-ultrafast', displayName: 'Sol Ultrafast' }];
    expect(resolveDefaultModel('codex', choices, astra.value)).toEqual({ model: astra.value, resolved: astra.value });
    expect(resolveDefaultModel('codex', [
      { value: 'default', resolvedModel: astra.value, displayName: 'Default' }, ...choices,
    ])).toEqual({ model: astra.value, resolved: astra.value });
    expect(resolveDefaultModel('codex', [])).toBeUndefined();
    expect(resolveDefaultModel('codex', choices)).toBeUndefined();
  });

  it('does not invent a Codex model while the catalog and provider default are unknown', () => {
    expect(resolveDefaultModel('codex', undefined)).toBeUndefined();
    expect(resolveDefaultModel('codex', undefined, 'gpt-6-astra')).toEqual({
      model: 'gpt-6-astra', resolved: 'gpt-6-astra',
    });
  });
});

describe('modelLabel', () => {
  it('handles repeated opening brackets in a model suffix quickly', () => {
    expect(modelLabel('gpt-6.1-sol[[1m]')).toBe('gpt-6.1-sol[[1m]');
    const started = performance.now();
    for (const model of [`unknown${'['.repeat(100_000)}`, `unknown${'['.repeat(1_000_000)}1m]`]) {
      expect(modelLabel(model)).toBe(model);
    }
    expect(performance.now() - started).toBeLessThan(1000);
  });
  it('labels a bare alias, which is what a session runs under before init', () => {
    expect(modelLabel('opus')).toBe('Opus');
    expect(modelLabel('sonnet')).toBe('Sonnet');
    expect(modelLabel('fable')).toBe('Fable');
  });

  it('labels other members of a family, not just one version', () => {
    expect(modelLabel('claude-sonnet-4-6')).toBe('Sonnet 4.6');
    expect(modelLabel('claude-opus-4-8')).toBe('Opus 4.8');
    expect(modelLabel('claude-opus-5-20260514')).toBe('Opus 5');
  });

  it('is case-insensitive, since an id can arrive from a config or a flag', () => {
    expect(modelLabel('Opus')).toBe('Opus');
    expect(modelLabel('CLAUDE-SONNET-5')).toBe('Sonnet 5');
  });

  it('ignores a bracketed context suffix, which is not a version', () => {
    expect(modelLabel('claude-opus-5[1m]')).toBe('Opus 5');
    expect(modelLabel('opus[1m]')).toBe('Opus');
  });

  it('labels the GPT family the way users read it: spaces, version, named variant', () => {
    expect(modelLabel('gpt-6.1-sol')).toBe('GPT 6.1 Sol');
    expect(modelLabel('gpt-5.6-sol')).toBe('GPT 5.6 Sol');
    expect(modelLabel('gpt-6-astra')).toBe('GPT 6 Astra');
    expect(modelLabel('gpt-5.5')).toBe('GPT 5.5');
    expect(modelLabel('gpt-5.5-codex-mini')).toBe('GPT 5.5 Codex Mini');
  });

  it('returns an unknown id verbatim rather than blank or stale', () => {
    expect(modelLabel('o3-pro')).toBe('o3-pro');
    expect(modelLabel('')).toBe('');
  });
});

describe('modelDisplayName', () => {
  it('names a codex row from its id, not the hyphenated vendor label', () => {
    expect(modelDisplayName({ value: 'gpt-5.6-sol', displayName: 'GPT-5.6-Sol' })).toBe('GPT 5.6 Sol');
  });

  it('names a Claude row with its resolved version and nothing else — no context parenthetical', () => {
    expect(modelDisplayName({ value: 'opus[1m]', resolvedModel: 'claude-opus-5[1m]', displayName: 'Opus (1M context)' })).toBe(
      'Opus 5',
    );
    expect(modelDisplayName({ value: 'claude-fable-5-1', resolvedModel: 'claude-fable-5-1', displayName: 'Fable' })).toBe('Fable 5.1');
    expect(modelDisplayName({ value: 'sonnet', resolvedModel: 'claude-sonnet-5', displayName: 'Sonnet' })).toBe('Sonnet 5');
  });

  it('falls back to something readable for an unknown id, never blank', () => {
    expect(modelDisplayName({ value: 'haiku', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku' })).toBe('Haiku');
    expect(modelDisplayName({ value: 'o3-pro', displayName: '' })).toBe('o3-pro');
  });
});

describe('offeredModels', () => {
  const row = (value: string) => ({ value, displayName: value });

  it('drops the SDK default row — it is a choice, not a model', () => {
    expect(offeredModels([row(PROVIDER_DEFAULT_MODEL), row('sonnet')]).map((r) => r.value)).toEqual(['sonnet']);
  });

  it('offers only the [1m] variant when a family lists both, and the plain row when it is alone', () => {
    expect(
      offeredModels([row('opus'), row('opus[1m]'), row('sonnet'), row('fable[1m]'), row('fable')]).map((r) => r.value),
    ).toEqual(['opus[1m]', 'sonnet', 'fable[1m]']);
  });
});

describe('findModelChoice', () => {
  const OPUS_1M = { value: 'opus[1m]', resolvedModel: 'claude-opus-5[1m]', displayName: 'Opus (1M context)' };
  const SONNET = { value: 'sonnet', resolvedModel: 'claude-sonnet-5', displayName: 'Sonnet' };

  it('matches the plain alias or the reported id to the [1m] row when only that variant is offered', () => {
    expect(findModelChoice([SONNET, OPUS_1M], 'opus')).toBe(OPUS_1M);
    expect(findModelChoice([SONNET, OPUS_1M], 'claude-opus-5')).toBe(OPUS_1M);
    expect(findModelChoice([SONNET, OPUS_1M], 'opus[1m]')).toBe(OPUS_1M);
    expect(findModelChoice([SONNET, OPUS_1M], 'sonnet')).toBe(SONNET);
    expect(findModelChoice([SONNET, OPUS_1M], 'haiku')).toBeUndefined();
  });
});
