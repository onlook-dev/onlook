import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ToolCallView } from '@studio/events';
import { ApprovalRequest, subjectRowFor } from './ToolApproval.js';
import type { ChatStrings } from './strings.js';
import type { ToolLineStrings } from './tool-rows/lines.js';

test('approval retains the original patch subject when chat activity uses a different file', () => {
  const call: ToolCallView = {
    toolCallId: 'patch', name: 'Write', kind: 'edit', title: 'Write', target: '/tmp/helper.py',
    status: 'pending', displayStatus: 'awaiting_approval', startedAt: 0,
    fileActivity: { name: 'Delete', target: 'src/old.ts' },
  };
  expect(subjectRowFor(call, { strings: {} as ToolLineStrings, nameOf: () => undefined }, {
    write: { running: 'Writing', done: 'Wrote' },
  } as ChatStrings['toolVerbs'])).toMatchObject({ verb: 'Writing', target: 'helper.py' });
});

describe('batch deletion consent', () => {
  test.each(['delete_project_file', 'mcp__studio__delete_project_file'])('shows every complete path and exactly one Approve and one Deny for %s', (name) => {
    const paths = Array.from({ length: 50 }, (_, index) => `src/alternatives/section-${index}/a-long-file-name-that-must-not-be-truncated.tsx`);
    const call: ToolCallView = {
      toolCallId: 'delete-one-batch', name, kind: 'delete', title: 'Delete',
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
    expect(html.match(/Delete these files\?/g)).toHaveLength(1);
    expect(html).toContain('overflow-wrap:anywhere');
    expect(html).toContain('overflow:auto');
    expect(html).not.toContain('text-overflow:ellipsis');
    expect(html).not.toContain('permission-allow-always');
  });
});
