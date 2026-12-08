import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ToolCallView } from '@studio/events';
import { ApprovalRequest } from './ToolApproval.js';
import type { ChatStrings } from './strings.js';

describe('batch deletion consent', () => {
  test('shows every complete path and exactly one Approve and one Deny in the existing card', () => {
    const paths = Array.from({ length: 50 }, (_, index) => `src/alternatives/section-${index}/a-long-file-name-that-must-not-be-truncated.tsx`);
    const call: ToolCallView = {
      toolCallId: 'delete-one-batch', name: 'delete_project_file', kind: 'delete', title: 'Delete',
      status: 'pending', displayStatus: 'awaiting_approval', startedAt: 0,
      permission: {
        requestId: 'request-one-batch', description: 'Delete these files?', deletePaths: paths,
        options: [
          { optionId: 'allow_once', kind: 'allow_once', label: 'Approve' },
          { optionId: 'reject_once', kind: 'reject_once', label: 'Deny' },
        ],
      },
    };
    const html = renderToStaticMarkup(<ApprovalRequest call={call} strings={{ toolAwaitingApproval: 'Approval' } as ChatStrings} chevronIcon={() => <span />} onRespond={() => {}} />);
    for (const path of paths) expect(html).toContain(`<li>${path}</li>`);
    expect(html.match(/data-testid="permission-request"/g)).toHaveLength(1);
    expect(html.match(/data-testid="permission-allow"/g)).toHaveLength(1);
    expect(html.match(/data-testid="permission-deny"/g)).toHaveLength(1);
    expect(html).toContain('overflow-wrap:anywhere');
    expect(html).toContain('overflow:auto');
    expect(html).not.toContain('text-overflow:ellipsis');
    expect(html).not.toContain('permission-allow-always');
  });
});
