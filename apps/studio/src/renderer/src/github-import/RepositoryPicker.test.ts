import { expect, test } from 'bun:test';
import type { GithubRepository } from '@studio/events';
import { listPadding, metaInk, nextRow, repositoryState, rowInk } from './RepositoryPicker.js';

const repository: GithubRepository = { id: 1, fullName: 'team/site', private: false, defaultBranch: 'main', archived: false, canPull: true, canPush: true };

test('a row carries one state, and a block outranks every other thing it could say', () => {
  expect(repositoryState(repository)).toBe('normal');
  expect(repositoryState({ ...repository, archived: true })).toBe('archived');
  expect(repositoryState({ ...repository, onThisComputer: true })).toBe('local');
  expect(repositoryState({ ...repository, archived: true, onThisComputer: true })).toBe('local');
  expect(repositoryState({ ...repository, archived: true, onThisComputer: true, access: 'sso' })).toBe('sso');
  expect(repositoryState({ ...repository, access: 'approval' })).toBe('approval');
});

test('a name reads in the primary ink, and a blocked one stays dimmed', () => {
  for (const state of ['normal', 'local', 'archived'] as const) {
    expect(rowInk(state, { selected: false })).toBe('var(--color-text-primary)');
    expect(rowInk(state, { selected: true })).toBe('var(--color-text-primary)');
  }
  for (const state of ['sso', 'approval'] as const) {
    expect(rowInk(state, { selected: false })).toBe('var(--color-text-disabled)');
    expect(rowInk(state, { selected: true })).toBe('var(--color-text-gray)');
  }
});

test('a row label rests grey and joins the name on hover or selection', () => {
  for (const state of ['local', 'archived'] as const) {
    expect(metaInk(state, { selected: false, lifted: false })).toBe('var(--color-text-gray)');
    expect(metaInk(state, { selected: false, lifted: true })).toBe('var(--color-text-primary)');
    expect(metaInk(state, { selected: true, lifted: false })).toBe('var(--color-text-primary)');
  }
  for (const state of ['sso', 'approval'] as const) {
    expect(metaInk(state, { selected: false, lifted: true })).toBe('var(--color-text-gray)');
    expect(metaInk(state, { selected: true, lifted: true })).toBe('var(--color-text-gray)');
  }
});


test('arrows walk the list without running off either end, and Home and End reach both', () => {
  expect(nextRow('ArrowDown', 0, 3)).toBe(1);
  expect(nextRow('ArrowDown', 2, 3)).toBe(2);
  expect(nextRow('ArrowUp', 0, 3)).toBe(0);
  expect(nextRow('ArrowUp', 2, 3)).toBe(1);
  expect(nextRow('Home', 2, 3)).toBe(0);
  expect(nextRow('End', 0, 3)).toBe(2);
  expect(nextRow('Enter', 0, 3)).toBeUndefined();
  expect(nextRow('ArrowDown', 0, 0)).toBeUndefined();
});

test('the list gives back whatever width a classic scrollbar takes from its inset inside the box', () => {
  expect(listPadding(0)).toBe('4px 4px 4px 4px');
  expect(listPadding(2)).toBe('4px 2px 4px 4px');
  expect(listPadding(15)).toBe('4px 0px 4px 4px');
});
