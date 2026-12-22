export interface Found {
  readonly sample: string;
  readonly words: string;
}

/** Every term must appear in a sample's name or in the words it shows. The whole phrase ranks first, then the sample that says least besides it. */
export function findSamples(words: Readonly<Record<string, string>>, text: string): Found[] {
  const phrase = text.trim().toLowerCase().replace(/\s+/g, ' ');
  const terms = phrase.split(' ').filter(Boolean);
  if (terms.length === 0) return [];
  return Object.entries(words)
    .map(([sample, shown]) => {
      const parts = [sample.toLowerCase(), shown.toLowerCase()];
      return {
        found: { sample, words: shown },
        hasEveryTerm: terms.every((term) => parts.some((part) => part.includes(term))),
        hasPhrase: parts.some((part) => part.includes(phrase)),
      };
    })
    .filter(({ hasEveryTerm }) => hasEveryTerm)
    .sort((one, two) => Number(two.hasPhrase) - Number(one.hasPhrase) || one.found.words.length - two.found.words.length)
    .map(({ found }) => found);
}
