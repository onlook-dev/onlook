import { Stack } from '@astryxdesign/core/Layout';

import { AgentArrow, LineSeat } from '../../canvas/agentCursor/AgentCursor.js';
import { FollowOutlineSurface, type FollowOutlineSurfaceProps } from '../../canvas/agentCursor/FollowOutline.js';
import { ShutterRing } from '../../canvas/agentCursor/Shutter.js';
import { CanvasNoticeCard } from '../../canvas/CanvasNotice.js';
import { NodeMeasureMarks } from '../../canvas/NodeMeasure.js';
import { SelectionRimMarks } from '../../canvas/OffscreenSelectionMarks.js';
import { TipsPill } from '../../tips/TipsButton.js';
import { noop, type Category, type Story } from './Showroom.js';

const STAGE = { width: 420, height: 240 };

/** The transform makes a `position: fixed` overlay fill the stage instead of the window. */
function Stage({ width = STAGE.width, height = STAGE.height, children }: { width?: number; height?: number; children: React.ReactNode }): React.JSX.Element {
  return (
    <div data-accent="canvas" style={{ position: 'relative', width, height, overflow: 'hidden', transform: 'translateZ(0)', background: 'var(--studio-ground)' }}>
      {children}
    </div>
  );
}

function FrameBox({ x, y, width, height }: { x: number; y: number; width: number; height: number }): React.JSX.Element {
  return <div style={{ position: 'absolute', left: x, top: y, width, height, borderRadius: 6, background: 'var(--color-background-surface)', border: 'var(--border-width) solid var(--color-border)' }} />;
}

function overlay(id: string, title: string, render: () => React.ReactNode): Story {
  return { id: `overlay-${id}`, title, render };
}

function follow(id: string, title: string, props: Partial<FollowOutlineSurfaceProps>): Story {
  return overlay(`follow-${id}`, title, () => (
    <Stage><FollowOutlineSurface agent="claude-code" isFollowing={false} cover={{ start: 0, end: 0 }} corner={16} onToggle={noop} {...props} /></Stage>
  ));
}

function notice(id: string, title: string, props: Pick<React.ComponentProps<typeof CanvasNoticeCard>, 'body' | 'action'>): Story {
  return overlay(`notice-${id}`, title, () => (
    <Stage height={80}><Stack align="center"><CanvasNoticeCard place="mode-band" id={id} onDismiss={noop} {...props} /></Stack></Stage>
  ));
}

const ARMED = { x: 40, y: 50, width: 130, height: 90 };
const HOVERED = { x: 260, y: 110, width: 120, height: 90 };
const edges = ({ x, y, width, height }: typeof ARMED) => ({ left: x, top: y, right: x + width, bottom: y + height });

export const CANVAS_OVERLAYS: Category = {
  id: 'overlays',
  title: 'Canvas overlays',
  stories: [
    follow('offer', 'An outside agent is on the canvas', {}),
    follow('following', 'Following it', { isFollowing: true }),
    follow('unnamed', 'Following an agent that gave no name', { isFollowing: true, agent: null }),
    follow('panels', 'Following it with both panels open', { isFollowing: true, cover: { start: 90, end: 110 } }),
    overlay('agent-arrow', 'The outside agent’s cursor', () => <Stage width={260} height={80}><div style={{ position: 'absolute', left: 24, top: 20 }}><AgentArrow /></div></Stage>),
    overlay('agent-arrow-line', 'The cursor with the agent’s line', () => (
      <Stage width={260} height={80}><div style={{ position: 'absolute', left: 24, top: 20 }}><AgentArrow /><LineSeat say="Checking the header" working={false} /></div></Stage>
    )),
    overlay('shutter', 'The ring as an agent captures a Frame', () => <Stage><FrameBox {...ARMED} /><ShutterRing box={ARMED} scale={1} nodeId="frame" /></Stage>),
    overlay('measure', 'Distances between two objects while ⌥ is held', () => <Stage><FrameBox {...ARMED} /><FrameBox {...HOVERED} /><NodeMeasureMarks from={edges(ARMED)} to={edges(HOVERED)} scale={1} /></Stage>),
    overlay('offscreen-marks', 'Selected objects past the edge: two Frames and a Sample', () => (
      <Stage><SelectionRimMarks marks={[
        { x: 0, y: 40, width: 3, height: 70, isSample: false },
        { x: STAGE.width - 3, y: 120, width: 3, height: 60, isSample: false },
        { x: 150, y: STAGE.height - 3, width: 90, height: 3, isSample: true },
      ]} /></Stage>
    )),
    notice('plain', 'A notice under the mode band', { body: 'Copied to the clipboard' }),
    notice('action', 'A notice with an action', { body: 'Deleted Checkout', action: { label: 'Undo', onPress: noop } }),
    overlay('tips', 'The Tips button', () => <TipsPill hasOpened onPress={noop} />),
  ],
};
