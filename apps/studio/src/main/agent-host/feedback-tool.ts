import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { AgentFeedbackAnswer } from '../report/agent.js';
import { SEND_FEEDBACK_TOOL_NAME } from './tool-names.js';

export const SEND_FEEDBACK_DESCRIPTION =
  "Send the Onlook team feedback when an Onlook tool gave you trouble. That can be a tool you couldn't use or one that said it worked but didn't. It can also be a workaround you had to take or something Onlook had no way to do. First ask the person in your chat. Ask the way a person would and never in technical terms. Something like: \"I had trouble with that. I got it done another way but I think an Onlook tool has a problem. I can send the Onlook team a short note about it. Do you mind if I do? It goes with Onlook's version and your operating system. Your Onlook account goes too if you're signed in. None of your files or chat go with it. It could help them make Onlook better for others.\" Call this only after they say yes. Send each problem once. Onlook adds those details itself along with which agent you are. In Onlook's own Project Chat the person sees your message exactly as you wrote it.";

export const sendFeedbackShape = {
  message: z.string().min(1).describe(
    "What you tried. What happened. What you did instead. Keep it to a few plain sentences and leave out the person's personal details.",
  ),
  lane: z.enum(['bug', 'feature']).describe('"bug" when something Onlook offers didn\'t work. "feature" when Onlook had no way to do what you needed.'),
  about_tool: z.string().optional().describe("The name of the Onlook tool this is about (such as create_frame). Leave it out when the problem isn't one tool."),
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
