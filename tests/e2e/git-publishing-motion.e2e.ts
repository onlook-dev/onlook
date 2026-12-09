import { expect, test } from '@playwright/test';
import { closeStudio, editorPage, launchStudio, type Target } from './launch.js';
import { sampleGitMotion } from '../support/git-publishing-motion.js';

test('Git publishing paints intermediate colour, border and width', async () => {
  const app = await launchStudio((process.env['STUDIO_TARGET'] ?? 'build') as Target, {
    STUDIO_SHOWROOM: 'github-project/publishing-creating',
  });
  try {
    const page = await editorPage(app);
    const story = page.getByTestId('showroom-github-project');
    const pill = story.getByTestId('git-status-pill');
    const picker = story.getByRole('combobox', { name: 'Publishing state' });
    await picker.selectOption('ready');
    await pill.evaluate(async (node) => {
      await Promise.allSettled(node.getAnimations({ subtree: true })
        .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
        .map((animation) => animation.finished));
    });
    for (const [step, destination] of [
      ['pushing', 'working'], ['creating', 'working'], ['open', 'open'],
      ['ready', 'ready'], ['pushing', 'working'], ['attention', 'attention'],
    ] as const) {
      const sample = await sampleGitMotion(pill, destination, () => picker.selectOption(step));
      expect(sample.changed('width'), step).toBeGreaterThanOrEqual(3);
      expect(sample.durations['width'], step).toBe(225);
      expect(sample.durations['opacity'], step).toBe(225);
      expect(sample.durations['transform'], step).toBe(225);
      if (step === 'creating') continue;
      expect(sample.changed('background'), step).toBeGreaterThanOrEqual(3);
      expect(sample.changed('border'), step).toBeGreaterThanOrEqual(3);
      expect(sample.durations['background-color'], step).toBe(225);
      expect(sample.durations['box-shadow'], step).toBe(225);
    }
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const reduced = await sampleGitMotion(pill, 'working', () => picker.selectOption('pushing'));
    expect(reduced.frames.at(-1)?.width).not.toBe(reduced.before.width);
    expect(reduced.changed('background')).toBe(0);
    expect(reduced.changed('border')).toBe(0);
    expect(reduced.changed('width')).toBe(0);
  } finally {
    await closeStudio(app);
  }
});
