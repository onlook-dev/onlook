import { expect, test, type Locator } from '@playwright/test';
import { closeStudio, FIRST_RUN_ENV, launchStudio } from './launch.js';

const ONE = {
  label: 'Warm serif with the original type for prices',
  description: 'Use a warmer typeface for the headline and keep the prices in the original typeface. That way the numbers still line up in each column.',
};
const SEVERAL = {
  label: 'Weekly specials and the note under the menu',
  description: 'Give the weekly specials the same treatment as the headline. Carry it through to the note under the menu, but keep the opening hours unchanged.',
};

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

test('long answer choices are fully readable before picking one or several', async () => {
  const storyId = 'question-sheet-long-choices';
  const app = await launchStudio('build', { STUDIO_SHOWROOM: `chat/question-sheet/${storyId}`, ...FIRST_RUN_ENV });
  try {
    const page = await app.firstWindow();
    const story = page.getByTestId(storyId);
    await story.getByTestId('question-sheet-ask').click();
    const choice = story.getByTestId('question-option').first();
    const next = story.getByTestId('question-next');
    await expect(next).toBeDisabled();
    /* By its words, not its markup; a row that also names its checkbox writes the label twice, and the last is the one drawn. */
    const words = (text: string): Locator => choice.getByText(text, { exact: true }).last();
    await expectWrappedText(words(ONE.label), 2);
    await expectWrappedText(words(ONE.description), 3);

    await words(ONE.label).click();
    await next.click();
    await expect(story.getByTestId('question-send')).toBeDisabled();
    await expectWrappedText(words(SEVERAL.label), 2);
    await expectWrappedText(words(SEVERAL.description), 3);
    await words(SEVERAL.label).click();
    await expect(story.getByTestId('question-send')).toBeEnabled();
  } finally {
    await closeStudio(app);
  }
});
