import { Layout, LayoutContent } from '@astryxdesign/core/Layout';
import { t } from '@studio/i18n';
import { Dialog, DialogHeader } from '../overlay/Dialog.js';
import { OpenAiProviderSettings } from '../settings/OpenAiProviderSettings.js';

export interface OpenAiProviderDialogProps {
  isOpen: boolean;
  onClose: () => void;
  /** Fires with the provider's readiness whenever its view loads or a save lands. */
  onConfigured?: (ready: boolean) => void;
}

/** The entry page's own door to the provider: the fields Settings › General shows, without a detour. */
export function OpenAiProviderDialog({ isOpen, onClose, onConfigured }: OpenAiProviderDialogProps): React.JSX.Element {
  return (
    <Dialog
      isOpen={isOpen}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      purpose="form"
      width={560}
      aria-label={t('settings.openai.title')}
      data-testid="onboarding-openai-dialog"
    >
      <Layout
        header={<DialogHeader title={t('settings.openai.title')} hasDivider />}
        content={
          <LayoutContent padding={4}>
            <OpenAiProviderSettings onConfigured={onConfigured} />
          </LayoutContent>
        }
      />
    </Dialog>
  );
}
