import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { AgentFeedbackAnswer } from '../report/agent.js';
import { SEND_FEEDBACK_TOOL_NAME } from './tool-names.js';

export const SEND_FEEDBACK_DESCRIPTION =
  "Send the Onlook team feedback about a problem you had using Onlook: a tool you couldn't use, a tool that said it worked but didn't, " +
  "a workaround you had to take, or something Onlook had no way to do. First ask the person in your chat. In plain words, say what went " +
  "wrong and that you'd like to send it to the Onlook team so they can improve Onlook for others. Tell them what goes with it: Onlook's " +
  "version, their operating system and their Onlook account if they're signed in, but not their files or chat. Call this only after they " +
  "say yes. Send each problem once. Onlook adds those details itself, along with which agent you are. In Onlook's own Project Chat, the " +
  'person sees your message exactly as you wrote it.';

export const sendFeedbackShape = {
  message: z.string().min(1).describe(
    "What you tried, what happened and what you did instead, in a few plain sentences. Leave out paths, code, file contents, names from the person's work and anything they said.",
  ),
  lane: z.enum(['bug', 'feature']).describe('"bug" when something Onlook offers didn\'t work, "feature" when Onlook had no way to do what you needed.'),
  about_tool: z.string().optional().describe("The name of the Onlook tool this is about, such as create_frame. Leave it out when the problem isn't one tool."),
};

export const SEND_FEEDBACK_TITLE = 'Send feedback to the Onlook team';

export type SendFeedbackReport = (args: unknown, offeredTools: readonly string[]) => Promise<AgentFeedbackAnswer>;

export function sendFeedbackTool(onSendFeedback: SendFeedbackReport, offeredTools: () => readonly string[]) {
  return tool(
    SEND_FEEDBACK_TOOL_NAME,
    SEND_FEEDBACK_DESCRIPTION,
    sendFeedbackShape,
    async (args) => {
      const answer = await onSendFeedback(args, offeredTools());
      return { ...(answer.ok ? {} : { isError: true }), content: [{ type: 'text' as const, text: answer.text }] };
    },
    { alwaysLoad: true, annotations: { title: SEND_FEEDBACK_TITLE, readOnlyHint: false, destructiveHint: false, openWorldHint: true } },
  );
}
