import { useState, type ReactNode } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { HStack, Layout, LayoutContent, VStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { Well } from './HarnessTile.js';

const ROW = { width: '100%', minHeight: 72, paddingInline: 20, paddingBlock: 12, position: 'relative', boxSizing: 'border-box' } as const;
const GROUP = { width: '100%', border: '0.5px solid var(--color-border)', borderRadius: 12, overflow: 'hidden' } as const;
const DOT_COLOR = { live: 'var(--color-icon-teal)', attention: 'var(--color-icon-red)' } as const;

/** `live` is teal and means an agent is connected right now; `done` is a plain check for Onlook set up in the app. */
export type AgentAppTone = keyof typeof DOT_COLOR | 'done';

function Dot({ tone, isRinged = false }: { tone: keyof typeof DOT_COLOR; isRinged?: boolean }): React.JSX.Element {
  return (
    <span
      data-agent-app-dot={tone}
      style={{ display: 'block', width: 8, height: 8, flex: 'none', borderRadius: '50%', ...({ cornerShape: 'round' } as React.CSSProperties), background: DOT_COLOR[tone], ...(isRinged ? { boxShadow: '0 0 0 2px var(--studio-ground)' } : {}) }}
    />
  );
}

function ToneMark({ tone, doneGlyph, isRinged = false }: { tone: AgentAppTone; doneGlyph: ReactNode; isRinged?: boolean }): React.JSX.Element {
  if (tone !== 'done') return <Dot tone={tone} isRinged={isRinged} />;
  return (
    <span data-agent-app-dot="done" style={{ display: 'grid', placeItems: 'center', width: 16, height: 16, flex: 'none', color: 'var(--color-icon-secondary)', ...(isRinged ? { borderRadius: '50%', background: 'var(--studio-ground)' } : {}) }}>
      {doneGlyph}
    </span>
  );
}

function Divider(): React.JSX.Element {
  return <span aria-hidden="true" style={{ position: 'absolute', top: 0, left: 20, right: 20, borderTop: '0.5px solid var(--color-border)' }} />;
}

export interface AgentAppMark {
  glyph: ReactNode;
  tone?: Exclude<AgentAppTone, 'attention'>;
}

export interface AgentAppsSectionProps {
  title: string;
  buttonLabel: string;
  marks: readonly AgentAppMark[];
  isConnected: boolean;
  onPress: () => void;
  doneGlyph: ReactNode;
  testId?: string;
}

/** The agents step's own row for connecting agent apps over MCP: their marks, the server's name and one button. */
export function AgentAppsSection({ title, buttonLabel, marks, isConnected, onPress, doneGlyph, testId }: AgentAppsSectionProps): React.JSX.Element {
  return (
    <HStack gap={3} align="center" style={{ ...ROW, ...GROUP }} data-testid={testId ?? 'agent-apps-section'} data-connected={isConnected ? 'true' : 'false'}>
      <HStack gap={1.5} align="center" aria-hidden="true">
        {marks.map((mark, index) => (
          <span key={index} style={{ position: 'relative', display: 'flex' }}>
            <Well size={36}>{mark.glyph}</Well>
            {mark.tone === undefined ? null : <span style={{ position: 'absolute', right: -3, top: -3 }}><ToneMark tone={mark.tone} doneGlyph={doneGlyph} isRinged /></span>}
          </span>
        ))}
      </HStack>
      <Text type="large" weight="medium" color="primary" style={{ flex: 1, minWidth: 0 }}>{title}</Text>
      <Button label={buttonLabel} variant={isConnected ? 'secondary' : 'primary'} size="md" onClick={onPress} data-testid="agent-apps-open" />
    </HStack>
  );
}

export interface AgentAppRowProps {
  id: string;
  name: string;
  glyph: ReactNode;
  status: string;
  tone?: AgentAppTone;
  isMuted?: boolean;
  isBusy?: boolean;
  action?: { label: string; variant: 'primary' | 'secondary' | 'ghost'; onPress: () => void };
}

function AppRow({ row, hasDivider, isLocked, doneGlyph }: { row: AgentAppRowProps; hasDivider: boolean; isLocked: boolean; doneGlyph: ReactNode }): React.JSX.Element {
  return (
    <HStack gap={3} align="center" style={ROW} data-testid={`agent-app-${row.id}`} data-status={row.status}>
      {hasDivider ? <Divider /> : null}
      <Well isMuted={row.isMuted === true}>{row.glyph}</Well>
      <VStack gap={0} align="start" style={{ flex: 1, minWidth: 0 }}>
        <Text type="large" weight="medium" color={row.isMuted === true ? 'secondary' : 'primary'}>{row.name}</Text>
        <HStack gap={1.5} align="center">
          {row.tone === undefined ? null : <ToneMark tone={row.tone} doneGlyph={doneGlyph} />}
          <Text type="supporting" color="secondary">{row.status}</Text>
        </HStack>
      </VStack>
      {row.action === undefined ? null : (
        <Button
          label={row.action.label}
          variant={row.action.variant}
          size="md"
          isLoading={row.isBusy === true}
          isDisabled={isLocked && row.isBusy !== true}
          onClick={row.action.onPress}
          data-testid={`agent-app-${row.id}-action`}
        />
      )}
    </HStack>
  );
}

export interface AgentAppsOther {
  name: string;
  glyph: ReactNode;
  label: string;
  copiedLabel: string;
  copyGlyph: ReactNode;
  copiedGlyph: ReactNode;
  /** True only when the prompt reached the clipboard. */
  onCopy: () => boolean | Promise<boolean>;
}

export interface AgentAppsDialogProps {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  title: string;
  rows: readonly AgentAppRowProps[];
  other: AgentAppsOther;
  doneGlyph: ReactNode;
  isInline?: boolean;
}

function OtherRow({ other }: { other: AgentAppsOther }): React.JSX.Element {
  const [isCopied, setCopied] = useState(false);
  return (
    <HStack gap={3} align="center" style={ROW} data-testid="agent-app-other">
      <Divider />
      <Well>{other.glyph}</Well>
      <Text type="large" weight="medium" color="primary" style={{ flex: 1, minWidth: 0 }}>{other.name}</Text>
      <Button
        label={isCopied ? other.copiedLabel : other.label}
        variant="secondary"
        size="md"
        icon={isCopied ? other.copiedGlyph : other.copyGlyph}
        onClick={() => {
          void Promise.resolve(other.onCopy()).then(setCopied);
        }}
        data-testid="agent-app-other-copy"
      />
    </HStack>
  );
}

/** Rows of agent apps, each with one status and one button; no prose and no footer, so the close button and Esc end it. */
export function AgentAppsDialog({ isOpen, onOpenChange, title, rows, other, doneGlyph, isInline = false }: AgentAppsDialogProps): React.JSX.Element {
  const isLocked = rows.some((row) => row.isBusy === true);
  return (
    <Dialog isOpen={isOpen} onOpenChange={onOpenChange} width={480} isInline={isInline} data-testid="agent-apps-dialog">
      <Layout
        header={<DialogHeader title={title} onOpenChange={onOpenChange} hasDivider />}
        content={
          <LayoutContent>
            <VStack gap={0} style={GROUP}>
              {rows.map((row, index) => <AppRow key={row.id} row={row} hasDivider={index > 0} isLocked={isLocked} doneGlyph={doneGlyph} />)}
              <OtherRow other={other} />
            </VStack>
          </LayoutContent>
        }
      />
    </Dialog>
  );
}
