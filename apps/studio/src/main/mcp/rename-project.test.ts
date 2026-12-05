import { describe, expect, it } from 'bun:test';
import { renameProject } from './rename-project.js';

function ports(known: string | undefined) {
  const renamed: [string, string][] = [];
  return {
    renamed,
    ports: {
      resolveProject: () => known,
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
    expect(reply.isError).toBe(false);
    expect(renamed).toEqual([['/projects/teal-skylark', 'Pricing Page']]);
  });

  it('renames nothing for a path Onlook has no Project at', () => {
    const { renamed, ports: given } = ports(undefined);
    expect(renameProject('/elsewhere', 'Pricing Page', given).isError).toBe(true);
    expect(renamed).toEqual([]);
  });

  it('renames nothing for a name of only spaces', () => {
    const { renamed, ports: given } = ports('/projects/teal-skylark');
    expect(renameProject('/projects/teal-skylark', ' \t ', given).isError).toBe(true);
    expect(renamed).toEqual([]);
  });
});
