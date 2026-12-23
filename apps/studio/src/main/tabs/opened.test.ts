import { afterEach, describe, expect, it } from 'bun:test';
import { closeProjectState } from '../project/state.js';
import { noteProjectOpened, observeProjectOpened, opensProject, resetProjectOpened } from './opened.js';
import type { TabSelectMethod } from './telemetry.js';

afterEach(() => {
  resetProjectOpened();
});

function told(): string[] {
  const paths: string[] = [];
  observeProjectOpened((workspacePath) => { paths.push(workspacePath); });
  return paths;
}

describe('whether a Tab coming forward means the person opened its Project', () => {
  it('counts every way the person reaches a Tab', () => {
    const methods: TabSelectMethod[] = ['click', 'hotkey_jump', 'hotkey_cycle', 'tab_created', 'agent', 'task_manager'];
    expect(methods.filter(opensProject)).toEqual(methods);
  });

  it('does not count the Tab main selects because another one closed (ONL-3621)', () => {
    expect(opensProject('tab_closed')).toBe(false);
  });
});

describe('telling the registry a Project was opened', () => {
  it('tells it once while Tabs stay on the Project, and again after the last one closes', () => {
    const paths = told();
    noteProjectOpened('/p/a');
    noteProjectOpened('/p/a');
    expect(paths).toEqual(['/p/a']);
    closeProjectState('/p/a');
    noteProjectOpened('/p/a');
    expect(paths).toEqual(['/p/a', '/p/a']);
  });

  it('holds each Project apart', () => {
    const paths = told();
    noteProjectOpened('/p/a');
    noteProjectOpened('/p/b');
    expect(paths).toEqual(['/p/a', '/p/b']);
  });
});
