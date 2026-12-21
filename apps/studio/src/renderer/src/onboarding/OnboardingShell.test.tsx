import { expect, test } from 'bun:test';
import { renderToString } from 'react-dom/server';
import { OnboardingShell, OnboardingSplit } from './OnboardingShell.js';

test('a step inside the split draws its header end, though the flow holds its picture', () => {
  const html = renderToString(
    <OnboardingSplit aside={<i />}>
      <OnboardingShell headerEnd={<b data-testid="account" />}>
        <p />
      </OnboardingShell>
    </OnboardingSplit>,
  );
  expect(html).toContain('data-testid="account"');
});
