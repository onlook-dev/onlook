import { afterEach, describe, expect, it } from 'bun:test';
import { setLocale, t } from './index.js';

afterEach(() => setLocale(undefined));

const where = { url: 'http://127.0.0.1:47820/mcp', path: '/example/mcp.json', guide: 'http://127.0.0.1:47820/setup', docs: 'https://docs.example/setup', docsGuide: 'https://docs.example/setup.md' };

describe('the copied agent setup prompt', () => {
  it.each([
    { locale: 'en' as const, noKey: 'no API key', shown: 'show them in Onlook' },
    { locale: 'ja' as const, noKey: 'API キーはありません', shown: 'Onlook 上でその人に見せて' },
    { locale: 'zh-CN' as const, noKey: '没有 API 密钥', shown: '在 Onlook 中让对方看到' },
  ])('sends the agent to the setup guide, says there is no key, and asks it to show up in Onlook, in $locale', ({ locale, noKey, shown }) => {
    setLocale(locale);
    const prompt = t('onboarding.agentApps.other.localPrompt', where);
    expect(prompt.split(where.docsGuide).join('')).toContain(where.docs);
    for (const text of [where.url, where.path, where.guide, where.docsGuide, noKey, shown]) {
      expect(prompt).toContain(text);
    }
    expect(prompt).not.toContain('tokenUrl');
  });
});
