import { expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { en } from '@studio/i18n/strings';
import { TipsDialogView } from './TipsDialog.js';

it('renders concurrent Code-on and Code-off dialogs independently', () => {
  const markup = renderToStaticMarkup(<>{[false, true, true, false].map((codeEnabled, index) => (
    <TipsDialogView
      key={index}
      isOpen
      isInline
      codeEnabled={codeEnabled}
      keyStyle="mac"
      view="hotkeys"
      tab="featured"
      query=""
      detail={null}
      onClose={() => {}}
      onView={() => {}}
      onTab={() => {}}
      onQuery={() => {}}
      onDetail={() => {}}
      onChoose={() => {}}
    />
  ))}</>);
  const dialogs = markup.split('data-testid="tips-hotkeys"').slice(1);
  expect(dialogs.map((dialog) => dialog.includes('data-hotkey-row="saveCode"'))).toEqual([false, true, true, false]);
});

it('offers no prompts in a Project shown in place (ONL-3462)', () => {
  const markup = (hasPrompts: boolean): string => renderToStaticMarkup(
    <TipsDialogView isOpen isInline codeEnabled={false} keyStyle="mac" view="hotkeys" hasPrompts={hasPrompts} tab="featured" query="" detail={null}
      onClose={() => {}} onView={() => {}} onTab={() => {}} onQuery={() => {}} onDetail={() => {}} onChoose={() => {}} />,
  );
  const prompts = `>${en['tips.nav.prompts']}</button>`;

  expect(markup(true)).toContain(prompts);
  expect(markup(false)).not.toContain(prompts);
});
