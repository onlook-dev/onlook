import { takeComplaints } from '../testing/dom.js';
import { afterEach, describe, expect, it } from 'bun:test';
import { act, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ChatComposerInput, type ChatComposerInputHandle } from '@astryxdesign/core/Chat';
import type { AgentSkill, SkillAttachment } from '@studio/events';
import { installBridge } from '../testing/bridge.js';
import { useSkillComposer, type SkillComposerHandle } from './useSkillComposer.js';
import { ComposerValue, type ComposerSource } from './ComposerValue.js';

const SKILL: AgentSkill = { name: 'brand-voice', description: 'Tightens copy', agent: 'claude' };
const ATTACHED: SkillAttachment = { ...SKILL, kind: 'skill' };
const DRAFT = 'Use /brand-voice here';

interface Surface {
  skill: SkillComposerHandle;
  input: ChatComposerInputHandle | null;
  /** A restore or recall: the composer's value written from outside, as `ChatRegion` writes it. */
  setText: (text: string) => void;
  rerender: () => void;
}

/** The library's own editable: a restore reaches it as a controlled value it writes before the hook's effect runs. */
function Composer({ out }: { out: { current?: Surface } }): React.JSX.Element {
  const [text, setText] = useState('');
  const [, setTick] = useState(0);
  const input = useRef<ChatComposerInputHandle | null>(null);
  const skill = useSkillComposer({ text, input, agent: 'claude', skills: [SKILL], heard: true, unavailable: false, disabled: false });
  useEffect(() => {
    out.current = { skill, input: input.current, setText, rerender: () => { setTick((count) => count + 1); } };
  });
  return (
    <div ref={skill.composerRootRef}>
      <ChatComposerInput
        value={text}
        handleRef={input}
        onChange={(value) => {
          setText(value);
          skill.onTextChange(value);
        }}
      />
    </div>
  );
}

let root: Root | undefined;
let container: HTMLElement | undefined;

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  container?.remove();
  root = undefined;
  container = undefined;
  const complaints = takeComplaints();
  if (complaints.length > 0) throw new Error(`React complained during this test: ${complaints.join(' / ')}`);
});

async function mountComposer(): Promise<Surface> {
  installBridge({ telemetryEvent: () => {} });
  takeComplaints();
  const out: { current?: Surface } = {};
  container = document.createElement('div');
  document.body.appendChild(container);
  await act(async () => {
    root = createRoot(container!);
    root.render(<Composer out={out} />);
  });
  return {
    get skill() { return out.current!.skill; },
    get input() { return out.current!.input; },
    setText: (text) => { out.current!.setText(text); },
    rerender: () => { out.current!.rerender(); },
  };
}

async function step(work: () => void): Promise<void> {
  await act(async () => {
    work();
  });
}

function tokens(): Element[] {
  return Array.from(container!.querySelectorAll('[contenteditable="true"] [data-astryx-token-value="/brand-voice"]'));
}

function paste(text: string): void {
  const editable = container!.querySelector<HTMLElement>('[contenteditable="true"]')!;
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', text);
  editable.focus();
  editable.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
}

async function restoreDraftWithSkill(composer: Surface): Promise<void> {
  await step(() => {
    composer.setText(DRAFT);
    composer.skill.setSelected(ATTACHED);
  });
}

describe('pasting into the skill composer', () => {
  const prompt = [
    'Make the headings shorter and easier to scan, especially on small screens.',
    'Keep the existing section order and check that each heading still describes the content under it.',
    'Leave the links and buttons unchanged so the navigation stays familiar.',
  ].join('\n');

  for (const body of ['Make the headings shorter.', prompt]) {
    it(`attaches the skill and keeps the prompt from a ${body === prompt ? 'long' : 'short'} paste`, async () => {
      const composer = await mountComposer();
      await step(() => { paste(`/brand-voice ${body}`); });
      expect(composer.skill.selected).toEqual(ATTACHED);
      expect(tokens()).toHaveLength(1);
      expect(composer.input?.getValue().trimEnd()).toBe(`/brand-voice\u00A0${body}`);
    });
  }

  it('keeps a long paste without a skill command in a paste token', async () => {
    const composer = await mountComposer();
    await step(() => { paste(prompt); });
    expect(composer.skill.selected).toBeUndefined();
    expect(container!.querySelector('[data-astryx-token]')?.getAttribute('data-astryx-token-value')).toBe(prompt);
  });
});

describe('the inline skill token over a restored draft (ONL-2744)', () => {
  it('chooses a skill against live source text after plain edits skip the parent', async () => {
    installBridge({ telemetryEvent: () => {}, agentCommand: async () => ({ accepted: true }) });
    takeComplaints();
    let text = '';
    let renders = 0;
    let skill!: SkillComposerHandle;
    let input!: ChatComposerInputHandle;
    const listeners = new Set<() => void>();
    const source: ComposerSource = {
      getSnapshot: () => text,
      subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    };
    const edit = (value: string): void => { text = value; for (const listener of listeners) listener(); };
    function SourceComposer(): React.JSX.Element {
      renders += 1;
      const handle = useRef<ChatComposerInputHandle | null>(null);
      skill = useSkillComposer({ text: '', source, input: handle, agent: 'claude', skills: [SKILL], heard: true, unavailable: false, disabled: false });
      useEffect(() => { input = handle.current!; });
      return <div ref={skill.composerRootRef}><ComposerValue source={source}>{(value) => <ChatComposerInput value={value} handleRef={handle} onChange={edit} />}</ComposerValue></div>;
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    await act(async () => { root = createRoot(container!); root.render(<SourceComposer />); });
    const before = renders;
    await step(() => edit('A newly written context'));
    expect(renders).toBe(before);
    await step(() => edit('A newly written context /brand-v'));
    await step(() => skill.onTextChange(text));
    await step(() => { skill.onKeyDown({ key: 'Enter', shiftKey: false, nativeEvent: {}, preventDefault: () => {}, stopPropagation: () => {} } as KeyboardEvent); });
    expect(input.getValue().trimEnd()).toBe('A newly written context /brand-voice');
    expect(tokens()).toHaveLength(1);
  });
  it('stands exactly once, where the draft names the skill, and a later render leaves it in place', async () => {
    const composer = await mountComposer();
    await restoreDraftWithSkill(composer);
    const placed = tokens();
    expect(placed).toHaveLength(1);
    expect(composer.input?.getValue()).toBe('Use /brand-voice\u00A0here');
    await step(() => { composer.rerender(); });
    // A boolean, not `toBe`: a failing diff of two happy-dom nodes prints the whole window.
    expect(tokens()[0] === placed[0]).toBe(true);
    expect(tokens()).toHaveLength(1);
  });

  it('stays out of the composer a settled send cleared', async () => {
    const composer = await mountComposer();
    await restoreDraftWithSkill(composer);
    await step(() => { composer.skill.onSendSettled(); });
    await step(() => { composer.setText(''); });
    await step(() => { composer.rerender(); });
    expect(tokens()).toHaveLength(0);
  });

  it('comes back once a send fails, since the draft is still the designer\'s', async () => {
    const composer = await mountComposer();
    await restoreDraftWithSkill(composer);
    await step(() => { composer.skill.onSendSettled(); });
    await step(() => { composer.setText(''); });
    await step(() => { composer.skill.onSendFailed(); });
    expect(tokens()).toHaveLength(1);
  });
});
