import { afterEach, describe, expect, it } from 'bun:test';
import { setLocale, t } from './index.js';

afterEach(() => setLocale(undefined));

describe('the copied agent setup prompt', () => {
  it('requires a readable connection file before changing settings', () => {
    const prompt = t('onboarding.agentApps.other.prompt', { path: '/example/mcp.json' });
    expect(prompt).toContain('/example/mcp.json');
    expect(prompt).toContain('If the file is missing or unreadable, stop without changing any settings');
  });

  it('requires a usable stdio entry for Claude Desktop before changing settings', () => {
    const prompt = t('onboarding.agentApps.other.prompt');
    expect(prompt).toContain('For Claude Desktop or any command-only client');
    expect(prompt).toContain('non-empty command string and an args array containing only strings');
    expect(prompt).toContain('If stdio is missing, null or invalid, stop without changing any settings');
  });

  it('rules out null entries and improvised bridges instead of stdio', () => {
    const prompt = t('onboarding.agentApps.other.prompt');
    expect(prompt).toContain('Do not write a null entry, invent a bridge or copy tokenUrl into a command');
    expect(prompt).toContain('ask the user to quit and reopen Onlook, then try again');
    expect(prompt).toContain('For an HTTP client, use tokenUrl');
  });

  it.each([
    { locale: 'ja' as const, guard: '設定を一切変更せずに中止', retry: 'Onlook を終了して開き直して' },
    { locale: 'zh-CN' as const, guard: '不要更改任何设置', retry: '退出并重新打开 Onlook' },
  ])('keeps the stop and recovery instructions in $locale', ({ locale, guard, retry }) => {
    setLocale(locale);
    const prompt = t('onboarding.agentApps.other.prompt', { path: '/example/mcp.json' });
    for (const text of ['/example/mcp.json', 'Claude Desktop', 'stdio', 'command', 'args', 'tokenUrl', 'null', guard, retry]) {
      expect(prompt).toContain(text);
    }
  });
});
