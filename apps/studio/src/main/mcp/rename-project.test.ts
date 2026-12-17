import { describe, expect, it } from 'bun:test';
import { renameProject } from './rename-project.js';

function ports(known: string | undefined) {
  const renamed: [string, string][] = [];
  return {
    renamed,
    ports: {
      resolveProject: () => known,
      whyNoProject: () => ({ reason: 'Onlook holds that Project, but its folder is gone.', errorReason: 'project_gone' as const }),
      rename: (cwd: string, name: string) => {
        renamed.push([cwd, name]);
      },
    },
  };
}

describe('rename_project for an outside agent (ONL-3529)', () => {
  it('renames the Project the path resolves to, with its whitespace collapsed', () => {
    const { renamed, ports: given } = ports('/projects/teal-skylark');
    const reply = renameProject('/projects/teal-skylark/src', '  Pricing\n  Page  ', given);
    expect(reply.isError).toBeUndefined();
    expect(renamed).toEqual([['/projects/teal-skylark', 'Pricing Page']]);
  });

  it('renames nothing for a path Onlook has no Project at, and says why', () => {
    const { renamed, ports: given } = ports(undefined);
    const reply = renameProject('/elsewhere', 'Pricing Page', given);
    expect(reply).toMatchObject({ isError: true, errorReason: 'project_gone' });
    expect(reply.content[0]?.text).toContain('folder is gone');
    expect(renamed).toEqual([]);
  });

  it('renames nothing for a name of only spaces', () => {
    const { renamed, ports: given } = ports('/projects/teal-skylark');
    expect(renameProject('/projects/teal-skylark', ' \t ', given)).toMatchObject({ isError: true, errorReason: 'invalid_input' });
    expect(renamed).toEqual([]);
  });
});
