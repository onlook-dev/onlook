import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { NoConnection } from './NoConnection.js';
import type { ChatStrings } from './strings.js';

const strings = {
  connectionCodexMissingTitle: 'Set up ChatGPT',
  connectionCodexMissingBody: 'ChatGPT needs setup.',
  connectionCodexMissingAction: 'Set up ChatGPT',
  connectionCodexUnauthedTitle: 'Sign in to ChatGPT',
  connectionCodexUnauthedBody: 'Sign in to continue.',
  connectionCodexUnauthedAction: 'Sign in',
  connectionOpenAiTitle: 'Your AI provider isn’t ready',
} as ChatStrings;

describe('the connection remedy', () => {
  test('an unusable install offers setup', () => {
    const html = renderToStaticMarkup(<NoConnection connection={{ status: 'cli_missing', harness: 'codex' }} strings={strings} onRemedy={() => {}} />);
    expect(html).toContain('chat-connection-remedy');
    expect(html).not.toContain('disabled=""');
    expect(html).toContain(strings.connectionCodexMissingBody);
  });

  test('an unconfigured OpenAI provider names itself and shows the reason', () => {
    const detail = 'Connect an OpenAI-compatible provider in Settings to use it here.';
    const html = renderToStaticMarkup(<NoConnection connection={{ status: 'unauthenticated', harness: 'openai', detail }} strings={strings} onRemedy={() => {}} />);
    expect(html).toContain(strings.connectionOpenAiTitle);
    expect(html).toContain(detail);
    expect(html).not.toContain('chat-connection-remedy');
  });

  test('a failed restore keeps setup available alongside its safe reason', () => {
    const reason = 'Download failed. Try again.';
    const html = renderToStaticMarkup(<NoConnection connection={{ status: 'cli_missing', harness: 'codex', detail: reason }} strings={strings} onRemedy={() => {}} />);
    expect(html).toContain(reason);
    expect(html).toContain(strings.connectionCodexMissingAction);
    expect(html).toContain('chat-connection-remedy');
    expect(html).not.toContain('disabled=""');
  });

  test('a restore in progress keeps setup busy without showing an old failure', () => {
    const html = renderToStaticMarkup(<NoConnection connection={{ status: 'cli_missing', harness: 'codex', detail: 'Previous failure' }} strings={strings} onRemedy={() => {}} remedyBusy="setUpCodex" />);
    expect(html).toContain(strings.connectionCodexMissingAction);
    expect(html).toContain('disabled=""');
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain('Previous failure');
  });

  test('an empty setup reason keeps the normal setup explanation', () => {
    const html = renderToStaticMarkup(<NoConnection connection={{ status: 'cli_missing', harness: 'codex', detail: '' }} strings={strings} onRemedy={() => {}} />);
    expect(html).toContain(strings.connectionCodexMissingBody);
  });

  test.each(['setUpCodex', 'signInCodex'] as const)('%s stays visible and disabled while setup reports unknown', (remedy) => {
    const html = renderToStaticMarkup(<NoConnection connection={{ status: 'unknown', harness: 'codex' }} strings={strings} onRemedy={() => {}} remedyBusy={remedy} />);
    expect(html).toContain('chat-connection-remedy');
    expect(html).toContain('disabled=""');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain(remedy === 'signInCodex' ? 'Sign in' : 'Set up ChatGPT');
  });
});
