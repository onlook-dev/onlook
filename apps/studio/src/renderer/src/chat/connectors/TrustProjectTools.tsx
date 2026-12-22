import { useId } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack, Layout, LayoutContent, LayoutFooter, VStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import type { AgentConnector } from '@studio/events';
import { t } from '@studio/i18n';
import { Dialog } from '../../overlay/Dialog.js';
import { projectDefinition } from './projectDefinition.js';
import './connectors.css';

export type ProjectTool = AgentConnector & { project: NonNullable<AgentConnector['project']> };

const TRUST_SHEET_WIDTH = 400;

function runs(project: ProjectTool['project']): string {
  if (project.definition === undefined) return '';
  const definition = projectDefinition(project.definition);
  return definition.kind === 'command' ? definition.command : definition.url;
}

/** The answer gates programs a project file names, so it is a modal: nothing from the file runs until it is given (ONL-3563). */
export function TrustProjectTools({ isOpen, isInline, project, tools, changedSince, isDeciding, onDecide }: {
  isOpen: boolean;
  isInline?: boolean;
  project: string;
  tools: readonly ProjectTool[];
  changedSince: boolean;
  isDeciding?: boolean;
  onDecide: (trusted: boolean) => void;
}): React.JSX.Element {
  const titleId = useId();
  const bodyId = useId();
  const body = changedSince ? t('chat.connectors.trust.changedBody')
    : tools.length === 1 ? t('chat.connectors.trust.bodyOne') : t('chat.connectors.trust.body', { count: tools.length });
  return (
    <Dialog
      isOpen={isOpen}
      onOpenChange={(open) => { if (!open) onDecide(false); }}
      purpose="form"
      role="alertdialog"
      width={TRUST_SHEET_WIDTH}
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      {...(isInline === undefined ? {} : { isInline })}
      data-testid="chat-project-trust"
    >
      <Layout
        content={
          <LayoutContent>
            <VStack gap={3}>
              <VStack gap={1}>
                <Heading level={2} id={titleId}>{t(changedSince ? 'chat.connectors.trust.changedTitle' : 'chat.connectors.trust.title', { project })}</Heading>
                <Text type="body" color="secondary" id={bodyId}>{body}</Text>
              </VStack>
              <ul className="chat-project-trust-list" aria-label={t('chat.connectors.trust.tools')} data-testid="chat-project-trust-list">
                {tools.map((tool) => (
                  <li key={tool.id} className="chat-project-trust-tool">
                    <span className="chat-project-trust-name" data-testid="chat-project-trust-name">
                      {tool.name}
                      {tool.project.change !== undefined && <span className="chat-project-trust-tag" data-change={tool.project.change}>{t(tool.project.change === 'new' ? 'chat.connectors.trust.new' : 'chat.connectors.trust.changed')}</span>}
                    </span>
                    <span className="chat-project-trust-runs" data-testid="chat-project-trust-runs" dir="ltr">{runs(tool.project)}</span>
                  </li>
                ))}
              </ul>
              {!changedSince && <Text type="supporting" color="secondary">{t('chat.connectors.trust.note')}</Text>}
            </VStack>
          </LayoutContent>
        }
        footer={
          <LayoutFooter>
            <HStack gap={2} hAlign="end">
              <Button variant="ghost" label={t('chat.connectors.trust.decline')} data-autofocus="" data-testid="chat-project-trust-decline" onClick={() => onDecide(false)} />
              <Button variant="primary" label={t('chat.connectors.trust.trust')} isLoading={isDeciding} data-testid="chat-project-trust-accept" onClick={() => onDecide(true)} />
            </HStack>
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}
