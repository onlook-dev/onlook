import type { HarnessId } from '@studio/events';

/** No `tool`: the model asks in chat text and ends the turn. */
export interface AskMethod {
  readonly tool?: string;
}

const ASK_METHOD: Record<HarnessId, AskMethod> = {
  claude: { tool: 'AskUserQuestion' },
  codex: { tool: 'request_user_input' },
};

export function askMethod(harness: HarnessId | undefined): AskMethod {
  return harness === undefined ? {} : ASK_METHOD[harness];
}

export function repairApprovalInstruction(harness: HarnessId | undefined): string[] {
  const { tool } = askMethod(harness);
  return tool === undefined ? [] : [`Use the \`${tool}\` tool for that question and wait for my answer. Do not ask only in chat text.`];
}
