import { describe, expect, test } from 'bun:test';
import { hidePanelsIn, openProject, type OpenProjectPorts } from './open-project.js';

const PROJECT = '/srv/work/site';

function ports(hidden: boolean, held: string | null = null): { ports: OpenProjectPorts; steps: string[] } {
  const steps: string[] = [];
  return {
    steps,
    ports: {
      resolveProject: () => PROJECT,
      ensureOpen: () => Promise.resolve({ ok: true }),
      reveal: () => {
        steps.push('reveal');
        return held;
      },
      hidePanels: (cwd) => {
        steps.push(`hide ${cwd}`);
        return Promise.resolve(hidden);
      },
      onOpen: () => {
        steps.push('page');
        return Promise.resolve('');
      },
    },
  };
}

describe('open_project with hide_panels (ONL-3492)', () => {
  test('closes the panels after the tab is in front and before the page is put up, and says so', async () => {
    const rig = ports(true);
    const reply = await openProject(PROJECT, rig.ports, { hidePanels: true });
    expect(rig.steps).toEqual(['reveal', `hide ${PROJECT}`, 'page']);
    expect(reply.text).toContain('side panels');
  });

  test('says nothing of the panels when the order did not reach the tab', async () => {
    const reply = await openProject(PROJECT, ports(false).ports, { hidePanels: true });
    expect(reply.text).not.toContain('side panels');
  });

  test('leaves the panels alone when not asked', async () => {
    const rig = ports(true);
    await openProject(PROJECT, rig.ports);
    expect(rig.steps).toEqual(['reveal', 'page']);
  });

  test('when the person is opening another tab, says the Project is open but not in front, and why', async () => {
    const reply = await openProject(PROJECT, ports(false, 'The person is opening another tab.').ports);
    expect(reply.text).toBe(`Project ${PROJECT} is open. The person is opening another tab.`);
    expect((await openProject(PROJECT, ports(false).ports)).text).toBe(`Project ${PROJECT} is open in the front tab.`);
  });

  test('with no window, the order reports it reached nothing', async () => {
    expect(await hidePanelsIn(undefined, PROJECT)).toBe(false);
  });
});
