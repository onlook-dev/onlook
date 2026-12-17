import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { ShimmerText } from './ShimmerText.js';
import { ROW_CLASS, SHIMMER_BASE, SHIMMER_CREST, ToolRowStyles } from './tool-rows/ink.js';
import type { ToolRowStatus } from './tool-rows/types.js';
import type { ChatStrings } from './strings.js';

export interface FeedbackSentProps {
  message: string;
  status: ToolRowStatus;
  strings: ChatStrings['feedbackSent'];
}

export function FeedbackSent({ message, status, strings }: FeedbackSentProps): React.JSX.Element {
  const heading = status === 'running' ? strings.running : status === 'completed' ? strings.done : strings.failed;
  return (
    <VStack gap={1} width="100%" data-testid="feedback-sent" data-status={status}>
      <ToolRowStyles />
      <HStack gap={1} vAlign="center" width="100%" className={ROW_CLASS} data-status={status} style={{ minWidth: 0 }}>
        <ShimmerText key={heading} isActive={status === 'running'} weight="normal" base={SHIMMER_BASE} crest={SHIMMER_CREST}>
          {heading}
        </ShimmerText>
      </HStack>
      <Text
        type="body"
        color="primary"
        textWrap="pretty"
        style={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap', borderInlineStart: '2px solid var(--color-border)', paddingInlineStart: 12 }}
      >
        {message}
      </Text>
    </VStack>
  );
}
