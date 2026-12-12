const sources = import.meta.glob<string>('./bridge.mjs', { query: '?raw', import: 'default', eager: true });

export const bridgeSource: string | undefined = sources['./bridge.mjs'];
