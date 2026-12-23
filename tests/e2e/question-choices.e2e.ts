import { expect, test, type Locator } from '@playwright/test';
import { closeStudio, FIRST_RUN_ENV, launchStudio } from './launch.js';

async function expectWrappedText(text: Locator, minLines: number): Promise<void> {
  await expect(text).toBeVisible();
  await expect.poll(() => text.evaluate((element, minLines) => {
    const card = element.closest('[data-testid="question-sheet-card"]');
    if (!card) return false;
    const textBounds = element.getBoundingClientRect();
    const cardBounds = card.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(element);
    const lines = [...range.getClientRects()];
    return getComputedStyle(element).maskImage === 'none' && lines.length >= minLines && lines.every(
      (line) => [textBounds, cardBounds].every((bounds) =>
        line.left >= bounds.left - 1 && line.right <= bounds.right + 1 && line.bottom <= bounds.bottom + 1),
    );
  }, minLines)).toBe(true);
}

test('long answer choices are fully readable, and the agent’s first option is picked from the start', async () => {
  const storyId = 'question-sheet-long-choices';
  const app = await launchStudio('build', { STUDIO_SHOWROOM: `chat/question-sheet/${storyId}`, ...FIRST_RUN_ENV });
  try {
    const page = await app.firstWindow();
    const story = page.getByTestId(storyId);
    await story.getByTestId('question-sheet-ask').click();
    const choice = story.getByTestId('question-option').first();
    const next = story.getByTestId('question-next');
    await expect(choice).toHaveAttribute('data-selected', 'true');
    // The control itself, in whichever shape the list renders: the same pair the sheet focuses by.
    await expect(choice.locator('input:checked, [aria-checked="true"]')).toHaveCount(1);
    await expect(next).toBeEnabled();
    await expectWrappedText(choice.locator('label'), 2);
    await expectWrappedText(choice.locator('span[id]'), 3);

    await next.click();
    const send = story.getByTestId('question-send');
    await expect(choice).toHaveAttribute('data-selected', 'true');
    await expect(choice.locator('input:checked, [aria-checked="true"]')).toHaveCount(1);
    await expect(send).toBeEnabled();
    await expectWrappedText(choice.locator(':scope > button > span:first-child'), 2);
    await expectWrappedText(choice.locator(':scope > button > span:nth-child(2)'), 3);
    await choice.locator(':scope > button').click();
    await expect(send).toBeDisabled();
    await choice.locator(':scope > button').click();
    await expect(send).toBeEnabled();
  } finally {
    await closeStudio(app);
  }
});
