import { describe, expect, it } from 'bun:test';
import { renameProject } from './rename-project.js';

const PROJECT = '/projects/teal-skylark';

function ports(options: { recordTakesName?: boolean } = {}) {
  const renamed: [string, string][] = [];
  return {
    renamed,
    ports: {
      resolveProject: (asked: string) => (asked === PROJECT || asked.startsWith(`${PROJECT}/`) ? PROJECT : undefined),
      whyNoProject: (asked: string) => ({ reason: `Onlook has no Project at ${asked}.`, errorReason: 'unknown_project' as const }),
      rename: (cwd: string, name: string) => {
        if (options.recordTakesName === false) return false;
        renamed.push([cwd, name]);
        return true;
      },
    },
  };
}

describe('rename_project for an outside agent (ONL-3529)', () => {
  it("renames the Project around the path it is given, with the name's whitespace collapsed", () => {
    const { renamed, ports: given } = ports();
    const reply = renameProject(`${PROJECT}/src/app`, '  Pricing\n  Page  ', given);
    expect(reply.isError).toBeUndefined();
    expect(renamed).toEqual([[PROJECT, 'Pricing Page']]);
  });

  it('renames nothing for a path Onlook has no Project at, and says why', () => {
    const { renamed, ports: given } = ports();
    const reply = renameProject('/projects/teal-skylark-two', 'Pricing Page', given);
    expect(reply).toMatchObject({ isError: true, errorReason: 'unknown_project' });
    expect(reply.content[0]?.text).toContain('/projects/teal-skylark-two');
    expect(renamed).toEqual([]);
  });

  it('renames nothing for a name of only spaces', () => {
    const { renamed, ports: given } = ports();
    expect(renameProject(PROJECT, ' \t ', given)).toMatchObject({ isError: true, errorReason: 'invalid_input' });
    expect(renamed).toEqual([]);
  });

  it("says the name is unchanged when Onlook's record didn't take it", () => {
    const { ports: given } = ports({ recordTakesName: false });
    const reply = renameProject(PROJECT, 'Pricing Page', given);
    expect(reply).toMatchObject({ isError: true, errorReason: 'onlook_failed' });
    expect(reply.content[0]?.text).toContain('unchanged');
    expect(reply.content[0]?.text).not.toContain('Renamed');
  });
});
