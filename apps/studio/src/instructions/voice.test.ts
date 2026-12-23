import { describe, expect, it } from 'bun:test';
import type { WelcomeProject } from '@studio/events';
import { briefing } from './context.js';
import { askMethod } from './harness.js';
import { BLANK_FIRST_MOMENT, BLANK_PROJECT, playbook, voice } from './voice.js';

const workspace: WelcomeProject = {
  sourceRepoName: 'react-project-v1',
  workspaceName: 'skylark',
  branchName: 'ldavinci/skylark',
  baseBranch: 'main',
};

describe('the ask seam', () => {
  it('each harness asks with its own question tool; an unknown one asks in chat text (ONL-2494)', () => {
    expect(askMethod('claude')).toEqual({ tool: 'AskUserQuestion' });
    expect(askMethod('codex')).toEqual({ tool: 'request_user_input' });
    expect(askMethod(undefined)).toEqual({});
  });

  it('never teaches a tool the harness lacks', () => {
    const claude = voice({ ask: askMethod('claude') });
    const codex = voice({ ask: askMethod('codex') });
    expect(claude).toContain('`AskUserQuestion`');
    expect(claude).not.toContain('request_user_input');
    expect(codex).toContain('`request_user_input`');
    expect(codex).not.toContain('AskUserQuestion');
  });
});

describe('mode is direction', () => {
  it('reads as Experiment when no answer was given', () => {
    expect(voice({ ask: {} })).toBe(voice({ ask: {}, mode: 'experiment' }));
  });

  it('hands the agent the mode the user chose', () => {
    const experiment = voice({ ask: {}, mode: 'experiment' });
    expect(voice({ ask: {}, mode: 'design' })).not.toBe(experiment);
    expect(voice({ ask: {}, mode: 'ship' })).not.toBe(experiment);
  });
});

describe('briefing() carries the voice', () => {
  it('names the question tool only to a harness that has it', () => {
    expect(briefing(workspace, { harness: 'claude' })).toContain('`AskUserQuestion`');
    expect(briefing(workspace, { harness: 'codex' })).toContain('`request_user_input`');
    expect(briefing(workspace, { harness: 'codex' })).not.toContain('AskUserQuestion');
    expect(briefing(workspace)).not.toContain('AskUserQuestion');
    expect(briefing(workspace)).not.toContain('request_user_input');
  });

  it('carries the blank-project playbook only while the starter runs', () => {
    const blankProject = playbook(BLANK_PROJECT);
    expect(briefing(workspace)).not.toContain(blankProject);
    expect(briefing(workspace, { starter: { paragraph: 'starter paragraph' } })).toContain(blankProject);
  });

  it('asks main’s five-part round on a blank project unless blank-first-moment is on', () => {
    const starter = { paragraph: 'starter paragraph' };
    expect(briefing(workspace, { starter })).toContain(playbook(BLANK_PROJECT));
    expect(briefing(workspace, { starter, blankFirstMoment: true })).toContain(playbook(BLANK_FIRST_MOMENT));
    expect(briefing(workspace, { starter, blankFirstMoment: true })).not.toContain('one page or many');
  });
});

describe('the talking lines (ONL-3695)', () => {
  const ASKS_FOR_A_LINE = 'Before your first tool call in a turn';
  const BOUNDS_IT = 'announce no step of your own checking';

  it('bounds the first-line rule in every voice the agent is given', () => {
    const voices = [
      voice({ ask: {} }),
      voice({ ask: askMethod('claude') }),
      voice({ ask: askMethod('codex') }),
      voice({ ask: {}, mode: 'design' }),
      voice({ ask: {}, mode: 'ship' }),
      voice({ ask: {}, placement: 'in-place' }),
    ];
    for (const text of voices) {
      expect(text).toContain(ASKS_FOR_A_LINE);
      expect(text).toContain(BOUNDS_IT);
    }
  });

  it('bounds the agent’s own checking without claiming to be the only line it owes', () => {
    const text = voice({ ask: askMethod('claude') });
    expect(text).not.toContain('the only step you announce');
    expect(text).toContain('say which app you will start');
    expect(text).toContain('say what you found');
  });

  it('carries the bound and the still-failing carve-out into a briefing the snapshots do not lock', () => {
    const assembled = briefing(workspace, { harness: 'codex', placement: 'in-place' });
    expect(assembled).toContain(BOUNDS_IT);
    expect(assembled).toContain('Keep your read of Onlook’s own workings out of the chat');
    expect(assembled).toContain('still fails after you have retried');
  });
});

describe('the asking line (ONL-2901)', () => {
  it('asks for an unmarked first pick and short headers, and says a dismissal ends the turn', () => {
    const asking = briefing(workspace, { harness: 'claude' });
    expect(asking).not.toContain('my pick');
    expect(asking).toContain('header of a word or two');
    expect(asking).toContain('your turn ends there');
    expect(asking).not.toContain('go with your first options');
  });
});

describe('what the card does with the first option (ONL-3615)', () => {
  it('tells every harness with a question tool that Onlook opens the question on that option', () => {
    for (const harness of ['claude', 'codex'] as const) {
      expect(briefing(workspace, { harness })).toContain('already chosen');
    }
    expect(voice({ ask: {} })).not.toContain('already chosen');
  });

  it('names the box for the person’s own words, and no option called Other', () => {
    const asking = voice({ ask: askMethod('claude') });
    expect(asking).toContain('their own words');
    expect(asking).toContain('no option called Other');
  });
});
