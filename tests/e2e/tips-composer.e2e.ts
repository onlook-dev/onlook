import { expect, test } from '@playwright/test';
import { cleanupTempFixtures, makeSourceCheckout, makeWorkspaceRoot } from '@studio/fixtures';
import { TESTID } from './contract.js';
import { closeStudio, createProjectWithoutStart, editorPage, launchStudio } from './launch.js';

test('a Tips prompt focuses Project Chat without arming a canvas tool', async () => {
  const app = await launchStudio('build', {
    STUDIO_WORKSPACE_ROOT: makeWorkspaceRoot(), STUDIO_AGENT_PROBE: 'ok', STUDIO_AGENT_VERIFY: 'ok', STUDIO_LOCALE: 'en',
  });
  try {
    const page = await editorPage(app);
    await createProjectWithoutStart(page, makeSourceCheckout().path);
    const composer = page.getByTestId(TESTID.chatComposer).getByRole('textbox');
    await expect(composer).toHaveAttribute('contenteditable', 'true');
    const tips = page.getByTestId(TESTID.canvasTips);
    const dialog = page.getByTestId(TESTID.tipsDialog);
    const select = page.getByTestId('canvas-tool').getByRole('button', { name: 'Select', exact: true });
    const prompt = 'Make two variations of the hero';
    const openVariations = async () => {
      await tips.click();
      await dialog.getByRole('button', { name: 'Open Make variations', exact: true }).click();
    };

    await openVariations();
    await dialog.getByRole('button', { name: prompt, exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(composer).toBeFocused();
    await expect(composer).toHaveText(prompt);
    await page.keyboard.type(' button styles');
    await expect(composer).toHaveText(`${prompt} button styles`);
    await expect(select).toHaveAttribute('aria-pressed', 'true');
    await page.locator('.react-flow__pane').click({ position: { x: 60, y: 80 } });
    await expect(page.getByTestId(TESTID.frameNode)).toHaveCount(0);

    await tips.click();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(composer).not.toBeFocused();
    await expect(composer).toHaveText(`${prompt} button styles`);

    await openVariations();
    const tryInChat = dialog.getByRole('button', { name: 'Try it in chat', exact: true });
    await tryInChat.focus();
    await page.keyboard.press('Enter');
    await expect(dialog).toBeHidden();
    await expect(composer).toBeFocused();
    await expect(composer).toHaveText(prompt);
  } finally {
    await closeStudio(app);
    cleanupTempFixtures();
  }
});
