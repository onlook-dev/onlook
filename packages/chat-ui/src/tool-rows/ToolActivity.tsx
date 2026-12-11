import { useState, type ReactNode } from 'react';
import type { IconType } from '@astryxdesign/core/Icon';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { ShimmerText } from '../ShimmerText.js';
import { RowChevron, ROW_CLASS, SHIMMER_BASE, SHIMMER_CREST, ToolRowStyles } from './ink.js';

export interface ToolActivityProps {
  label: ReactNode;
  labelKey: string;
  isRunning: boolean;
  status: 'running' | 'completed' | 'error' | 'denied';
  chevronIcon: IconType;
  children: ReactNode;
}

/** Laid out as a `ToolRow` header, so a run growing or finishing never changes its height. */
export function ToolActivity({ label, labelKey, isRunning, status, chevronIcon, children }: ToolActivityProps): React.JSX.Element {
  const [phase, setPhase] = useState<'collapsed' | 'expanded'>('collapsed');
  const isOpen = phase === 'expanded';
  const hasDetails = children != null;
  const toggle = (): void => setPhase((current) => current === 'collapsed' ? 'expanded' : 'collapsed');
  return (
    <VStack gap={2} width="100%" data-testid="tool-activity" data-running={isRunning}>
      <ToolRowStyles />
      <HStack
        as={hasDetails ? 'button' : 'div'}
        gap={1}
        vAlign="center"
        width="100%"
        className={ROW_CLASS}
        data-expandable={hasDetails}
        data-status={status}
        {...(hasDetails ? { 'aria-expanded': isOpen, onClick: toggle } : {})}
      >
        <ShimmerText key={labelKey} isActive={isRunning} weight="normal" base={SHIMMER_BASE} crest={SHIMMER_CREST}>
          {label}
        </ShimmerText>
        {hasDetails && <RowChevron icon={chevronIcon} isOpen={isOpen} />}
      </HStack>
      {hasDetails && isOpen && (
        <VStack
          gap={2}
          width="100%"
          style={{ padding: 'var(--spacing-2)', border: '0.5px solid var(--color-border)', borderRadius: 'var(--radius-element)' }}
        >
          {children}
        </VStack>
      )}
    </VStack>
  );
}
