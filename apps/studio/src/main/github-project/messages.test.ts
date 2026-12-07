import { afterEach, describe, expect, it } from 'bun:test';
import type { GithubProjectCode } from '@studio/events';
import { activeLocale, setLocale, t } from '@studio/i18n';
import { placeholderMismatch } from '@studio/i18n/placeholders';
import en from '../../../../../packages/i18n/src/locales/en/github.json' with { type: 'json' };
import ja from '../../../../../packages/i18n/src/locales/ja/github.json' with { type: 'json' };
import zhCN from '../../../../../packages/i18n/src/locales/zh-CN/github.json' with { type: 'json' };
import { githubProjectCreated, githubProjectResult } from './messages.js';

const codes = {
  created: true,
  pushed: true,
  pulled: true,
  fetched: true,
  no_changes: true,
  push_refused: true,
  pull_refused: true,
  sso_required: true,
  approval_required: true,
  disconnected: true,
  revoked: true,
  expired: true,
  missing_scopes: true,
  not_configured: true,
  provider_unavailable: true,
  rate_limited: true,
  token_lifetime: true,
  git_unavailable: true,
  not_found: true,
  invalid_request: true,
  not_offered: true,
  read_only: true,
  forbidden: true,
  dirty: true,
  busy: true,
  cancelled: true,
  changed: true,
} satisfies Record<GithubProjectCode, true>;

const originalLocale = activeLocale();
afterEach(() => setLocale(originalLocale));

for (const [locale, catalog] of Object.entries({ en, ja, 'zh-CN': zhCN })) {
  describe(`GitHub project messages in ${locale}`, () => {
    it('maps every outcome to a distinct translated catalog message', () => {
      setLocale(locale as 'en' | 'ja' | 'zh-CN');
      const messages = Object.keys(codes).map((value) => {
        const code = value as GithubProjectCode;
        const result = code === 'created' ? githubProjectCreated(7, 'https://github.com/example/project/pull/7') : githubProjectResult(code);
        expect(result.code).toBe(code);
        expect(result.message).toBe(catalog[`github.project.${code}`]);
        expect(result.message.trim()).not.toBe('');
        if (locale !== 'en') expect(result.message).not.toBe(en[`github.project.${code}`]);
        return result.message;
      });
      expect(new Set(messages).size).toBe(Object.keys(codes).length);
    });

    it('keeps project copy nonempty with matching placeholders', () => {
      for (const key of Object.keys(en).filter((key) => key.startsWith('github.project.'))) {
        const projectKey = key as keyof typeof en;
        expect(catalog[projectKey].trim()).not.toBe('');
        expect(placeholderMismatch(en[projectKey], catalog[projectKey])).toBeNull();
      }
    });

    it('uses a catalog refusal for unknown values without exposing errors', () => {
      setLocale(locale as 'en' | 'ja' | 'zh-CN');
      const unknownValues: unknown[] = [
        new Error('request failed: credential=secret-value'),
        { message: 'request failed: credential=secret-value' },
        'request failed: credential=secret-value',
        '__proto__',
        'constructor',
        'created',
        undefined,
        null,
        7,
        { toString() { throw new Error('must not stringify errors'); } },
      ];
      for (const value of unknownValues) {
        expect(githubProjectResult(value as Exclude<GithubProjectCode, 'created'>)).toEqual({
          code: 'invalid_request', message: catalog['github.project.invalid_request'],
        });
      }
    });

    it('keeps pull request metadata separate from the message', () => {
      setLocale(locale as 'en' | 'ja' | 'zh-CN');
      expect(githubProjectCreated(7, 'https://github.com/example/project/pull/7')).toEqual({
        code: 'created', message: catalog['github.project.created'], number: 7, url: 'https://github.com/example/project/pull/7',
      });
    });

    it('substitutes only branch placeholders in the agent prompts', () => {
      setLocale(locale as 'en' | 'ja' | 'zh-CN');
      for (const command of ['create-pr', 'push', 'pull', 'upload-changes'] as const) {
        const key = `github.project.prompt.${command}` as const;
        const prompt = t(key, { base: 'main' });
        expect(prompt).toContain('github_project');
        expect(prompt).toMatch(/\bgh\b/);
        expect(prompt).not.toContain('{base}');
        expect(catalog[key].includes('{base}')).toBe(command === 'create-pr' || command === 'pull');
      }
    });
  });
}

describe('GitHub project recovery copy', () => {
  it.each([
    ['forbidden', 'GitHub refused this action. Check the repository’s access rules and the connected account, then try again.'],
    ['not_offered', 'This version of Onlook can’t perform this GitHub action. Check for an Onlook update, then try again.'],
    ['git_unavailable', 'GitHub couldn’t provide Git access for this action. Try again later.'],
    ['provider_unavailable', 'Onlook couldn’t confirm this GitHub action. Check GitHub before trying again.'],
    ['cancelled', 'The GitHub action stopped. Check GitHub before trying again.'],
  ] as const)('gives accurate recovery advice for %s', (code, message) => {
    setLocale('en');
    expect(githubProjectResult(code)).toEqual({ code, message });
  });

  it('requests a commit only in the complete upload action prompt', () => {
    expect(en['github.project.prompt.upload-changes']).toBe('Commit my changes, then push them with the github_project tool. Use only github_project for GitHub actions, never gh, other tools, or other credentials. If github_project cannot complete the action, tell me why and stop.');
    for (const command of ['create-pr', 'push', 'pull'] as const) {
      expect(en[`github.project.prompt.${command}`]).toContain('Commit changes only if I asked you to in my existing request.');
    }
  });
});
