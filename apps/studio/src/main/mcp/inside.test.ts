import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { imageInsideProject } from './inside.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function layout(): { project: string; outside: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-inside-')));
  roots.push(root);
  const project = join(root, 'project');
  mkdirSync(join(project, 'art'), { recursive: true });
  writeFileSync(join(project, 'art', 'hero.png'), 'png');
  writeFileSync(join(root, 'photo.png'), 'png');
  return { project, outside: join(root, 'photo.png') };
}

describe('where an outside agent may put a picture on the canvas from', () => {
  it('a file inside the Project, named relative or absolute', () => {
    const { project } = layout();
    expect(imageInsideProject(project, 'art/hero.png')).toBe(join(project, 'art', 'hero.png'));
    expect(imageInsideProject(project, join(project, 'art', 'hero.png'))).toBe(join(project, 'art', 'hero.png'));
  });

  it('not a file outside it, by path, by climbing out, or through a link inside it', () => {
    const { project, outside } = layout();
    symlinkSync(outside, join(project, 'art', 'link.png'));
    expect(imageInsideProject(project, outside)).toBeUndefined();
    expect(imageInsideProject(project, '../photo.png')).toBeUndefined();
    expect(imageInsideProject(project, 'art/link.png')).toBeUndefined();
  });
});
