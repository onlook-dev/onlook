import { afterEach, describe, expect, it } from 'bun:test';
import { setLocale, t } from './index.js';

afterEach(() => setLocale(undefined));

const where = { url: 'http://127.0.0.1:47820/mcp', path: '/example/mcp.json', guide: 'https://docs.onlook.com/setup/agent-apps' };

describe('the copied agent setup prompt', () => {
  it.each([
    { locale: 'en' as const, guard: 'stop without changing any settings', retry: 'quit and reopen Onlook' },
    { locale: 'ja' as const, guard: '設定を一切変更せずに中止', retry: 'Onlook を終了して開き直して' },
    { locale: 'zh-CN' as const, guard: '不要更改任何设置', retry: '退出并重新打开 Onlook' },
  ])('keeps the way in for an app that cannot sign in, and its stop and recovery, in $locale', ({ locale, guard, retry }) => {
    setLocale(locale);
    const prompt = t('onboarding.agentApps.other.localPrompt', where);
    for (const text of [where.url, where.path, where.guide, 'Claude Desktop', 'tokenUrl', 'stdio', 'command', 'args', 'null', guard, retry]) {
      expect(prompt).toContain(text);
    }
  });
});
