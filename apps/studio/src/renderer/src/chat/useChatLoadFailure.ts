import { useCallback, useRef, useState } from 'react';
import type { AgentCommandAcceptance } from '@studio/events';
import type { ChatPanelProps } from '@studio/chat-ui';
import type { AgentSessionHandle } from './useAgentSession.js';

const wasAccepted = (command: () => Promise<AgentCommandAcceptance>): Promise<boolean> =>
  command().then(({ accepted }) => accepted, () => false);

export function useChatLoadFailure(
  { isChatUnloaded, retryLoad, newChat }: Pick<AgentSessionHandle, 'isChatUnloaded' | 'retryLoad' | 'newChat'>,
  onNewChatRefused: () => void,
): ChatPanelProps['loadFailure'] {
  const [isRetrying, setIsRetrying] = useState(false);
  // The header's + and the notice both reach these: one answer at a time.
  const isAsking = useRef(false);
  const onRetry = useCallback(async () => {
    if (isAsking.current) return;
    isAsking.current = true;
    setIsRetrying(true);
    await wasAccepted(retryLoad);
    isAsking.current = false;
    setIsRetrying(false);
  }, [retryLoad]);
  const onNewChat = useCallback(async () => {
    if (isAsking.current) return;
    isAsking.current = true;
    const started = await wasAccepted(newChat);
    isAsking.current = false;
    if (!started) onNewChatRefused();
  }, [newChat, onNewChatRefused]);
  if (!isChatUnloaded) return undefined;
  return { isRetrying, onRetry: () => void onRetry(), onNewChat: () => void onNewChat() };
}
