import { Fragment, type ReactNode } from 'react';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import type { IconType } from '@astryxdesign/core/Icon';
import type { AgentConnector, ToolCallView, ToolTurnPhase } from '@studio/events';
import { ApprovalRequest, isAwaitingApproval, type RespondToPermission } from './ToolApproval.js';
import { classifyToolCalls, type ToolLineContext } from './tool-rows/classify.js';
import { isHiddenLine, type CanvasNameOf } from './tool-rows/lines.js';
import { ToolFileRow } from './tool-rows/ToolFileRow.js';
import { ToolGroupedCommands } from './tool-rows/ToolGroupedCommands.js';
import { ToolGroupedFiles } from './tool-rows/ToolGroupedFiles.js';
import { ToolRow } from './tool-rows/ToolRow.js';
import { ToolActivity } from './tool-rows/ToolActivity.js';
import { ToolRowDetailView } from './tool-rows/ToolRowDetail.js';
import { RowSentence, suffixFor } from './tool-rows/RowSentence.js';
import { fill } from './fill.js';
import { ImageThumbnail, type ResolveImage } from './ImageThumbnail.js';
import { AnsweredQuestions } from './AnsweredQuestions.js';
import { DismissedQuestions } from './DismissedQuestions.js';
import { FeedbackSent } from './FeedbackSent.js';
import { asksQuestion } from '@studio/events';
import type { ChatStrings } from './strings.js';
import type { ToolFrameLinks } from './tool-rows/types.js';

export interface ToolCallsProps {
  calls: ToolCallView[];
  turnPhase?: ToolTurnPhase;
  strings: ChatStrings;
  chevronIcon: IconType;
  onRespond: RespondToPermission;
  resolveImage?: ResolveImage;
  canvasNameOf?: CanvasNameOf;
  connectors?: readonly AgentConnector[];
  frameLinks?: ToolFrameLinks;
}

const NO_NAMES: CanvasNameOf = () => undefined;

/** A call that leaves nothing in the column at all: no row, no card, no answer, no picture. */
export function leavesNoTrace(call: ToolCallView, lines: ToolLineContext): boolean {
  return isHiddenLine(call, lines.nameOf) && !isAwaitingApproval(call) && call.answeredQuestions === undefined && call.dismissedQuestions === undefined && (call.images?.length ?? 0) === 0;
}

export function toolLineContext(strings: ChatStrings, canvasNameOf: CanvasNameOf | undefined, connectors?: readonly AgentConnector[]): ToolLineContext {
  return { strings: strings.toolLines, nameOf: canvasNameOf ?? NO_NAMES, ...(connectors === undefined ? {} : { connectors }) };
}

export function ToolCalls({
  calls,
  turnPhase = 'running',
  strings,
  chevronIcon,
  onRespond,
  resolveImage,
  canvasNameOf,
  connectors,
  frameLinks,
}: ToolCallsProps): ReactNode {
  const pending = calls.filter((call) => isAwaitingApproval(call) && !asksQuestion(call.permission?.questions));
  const lines = toolLineContext(strings, canvasNameOf, connectors);
  const nodes = classifyToolCalls(calls, lines);
  const rowStrings = strings.toolRows;

  const say = (verb: keyof typeof strings.toolVerbs, running: boolean): string =>
    running ? (strings.toolVerbs[verb]?.running ?? '') : (strings.toolVerbs[verb]?.done ?? '');

  const imagesByCall = new Map(
    calls.filter((c) => c.images && c.images.length > 0).map((c) => [c.toolCallId, c.images ?? []]),
  );
  const thumbnails = (images: NonNullable<ToolCallView['images']>): ReactNode =>
    resolveImage ? (
      <HStack gap={2} style={{ flexWrap: 'wrap' }}>
        {images.map((image) => (
          <ImageThumbnail
            key={image.id}
            image={image}
            resolve={resolveImage}
            alt={strings.imageAlt}
            unavailableLabel={strings.imageUnavailable}
          />
        ))}
      </HStack>
    ) : null;

  const headlineOf = (node: (typeof nodes)[number]): { verb: string; target?: string } => {
    const running = 'status' in node && node.status === 'running';
    if (node.kind === 'file') return { verb: say(node.verb, running), target: node.fileName };
    if (node.kind === 'grouped-files') return { verb: say(node.verb, running), target: node.fileNames.join(', ') };
    if (node.kind === 'grouped-commands') {
      return { verb: running ? rowStrings.commandsVerb.running : rowStrings.commandsVerb.done, target: fill(rowStrings.commandCount, { count: node.items.length }) };
    }
    if (node.kind === 'row') return { verb: node.sentence ?? say(node.verb, running), ...(node.target != null ? { target: node.target } : {}) };
    return { verb: '' };
  };
  const condense = (rows: ReactNode[]): ReactNode[] => {
    const out: ReactNode[] = [];
    let run: number[] = [];
    const flush = (): void => {
      if (run.length > 0) out.push(activity(run.map((i) => nodes[i]!), run.map((i) => rows[i])));
      run = [];
    };
    nodes.forEach((node, i) => {
      if (node.kind === 'answered' || node.kind === 'dismissed' || node.kind === 'feedback' || node.kind === 'share-decision') {
        flush();
        out.push(rows[i]);
      } else run.push(i);
    });
    flush();
    return out;
  };
  const activity = (steps: (typeof nodes)[number][], rows: ReactNode[]): ReactNode => {
    const first = steps[0]!;
    const denied = steps.length === 1 && first.kind === 'row' && first.status === 'denied' ? first : undefined;
    const images = denied === undefined ? undefined : imagesByCall.get(denied.key);
    const deniedImages = images === undefined ? null : thumbnails(images);
    const details = denied === undefined ? rows : denied.detail !== undefined || deniedImages !== null ? (
      <>
        {denied.detail !== undefined && <ToolRowDetailView detail={denied.detail} strings={rowStrings} />}
        {deniedImages}
      </>
    ) : null;
    const isRunning = steps.some((node) => 'status' in node && node.status === 'running');
    const tried = steps.reduce((total, node) => total + (node.kind === 'grouped-commands' ? node.items.length : node.kind === 'grouped-files' ? node.fileNames.length + node.overflow : 1), 0);
    const failed = steps.reduce((total, node) => total + ('failedCount' in node && node.failedCount !== undefined ? node.failedCount : 'status' in node && node.status === 'error' ? 1 : 0), 0);
    const current = [...steps].reverse().find((node) => 'status' in node && node.status === 'running');
    /* A single step keeps its own sentence, with the row's own suffix: the summaries have no singular form.
       `stepsDone` counts the rows on screen, and the summaries the steps behind them (ONL-3453). */
    const hasFailureCount = failed > 0 && tried > 1;
    /* Only a turn that ended badly owns a failure count: a running turn's count is one the ending withdraws (ONL-3626). */
    const showFailureCount = hasFailureCount && turnPhase === 'failed';
    const headline = showFailureCount
      ? { verb: fill(isRunning ? rowStrings.stepsRunningFailed : rowStrings.stepsFailed, { count: tried, failed }) }
      : isRunning && current !== undefined
      ? headlineOf(current)
      : hasFailureCount
      ? { verb: fill(rowStrings.stepsDone, { count: tried }) }
      : steps.length === 1 ? headlineOf(steps[0]!) : { verb: fill(rowStrings.stepsDone, { count: steps.length }) };
    const suffix = tried === 1 && 'status' in first ? suffixFor(first.status, rowStrings) : undefined;
    return (
      <ToolActivity
        key={`activity-${first.key}`}
        label={<RowSentence verb={headline.verb} {...(headline.target !== undefined ? { target: headline.target } : {})} {...(suffix !== undefined ? { suffix } : {})} />}
        labelKey={`${headline.verb}|${headline.target ?? ''}`}
        isRunning={isRunning}
        status={denied ? 'denied' : showFailureCount || suffix?.kind === 'failed' ? 'error' : isRunning ? 'running' : 'completed'}
        chevronIcon={chevronIcon}
      >
        {details}
      </ToolActivity>
    );
  };

  return (
    /* Astryx's message wrapper is `align-items: flex-start`; without the width
       the approval box ends at its longest label. */
    <VStack gap={2} width="100%">
      {condense(nodes.map((node) => {
        if (node.kind === 'answered') {
          return <AnsweredQuestions key={node.key} toolCallId={node.key} questions={node.questions} answers={node.answers} />;
        }
        if (node.kind === 'dismissed') {
          return <DismissedQuestions key={node.key} toolCallId={node.key} questions={node.questions} strings={strings.questionSheet} />;
        }
        if (node.kind === 'feedback') {
          return <FeedbackSent key={node.key} message={node.message} status={node.status} strings={strings.feedbackSent} />;
        }
        if (node.kind === 'share-decision') {
          return <Text key={node.key} size="sm" color="secondary">
            {node.outcome === 'deny' ? strings.shareRequest.notShared : strings.shareRequest.withdrawn}
          </Text>;
        }
        const running = node.status === 'running';
        let row: ReactNode;
        if (node.kind === 'file') {
          row = (
            <ToolFileRow
              verb={say(node.verb, running)}
              fileName={node.fileName}
              status={node.status}
              strings={rowStrings}
            />
          );
        } else if (node.kind === 'grouped-files') {
          row = (
            <ToolGroupedFiles
              verb={say(node.verb, running)}
              fileNames={node.fileNames}
              overflow={node.overflow}
              status={node.status}
              strings={rowStrings}
            />
          );
        } else if (node.kind === 'grouped-commands') {
          row = (
            <ToolGroupedCommands
              verb={say(node.verb, running)}
              items={node.items}
              failedCount={node.failedCount}
              status={node.status}
              chevronIcon={chevronIcon}
              strings={rowStrings}
            />
          );
        } else {
          row = (
            <ToolRow
              verb={node.sentence ?? say(node.verb, running)}
              verbId={node.line ?? node.verb}
              {...(node.target != null && (node.sentence == null || node.line != null) ? { target: node.target } : {})}
              status={node.status}
              {...(node.detail != null ? { detail: node.detail } : {})}
              defaultOpen={node.status === 'denied'}
              chevronIcon={chevronIcon}
              strings={rowStrings}
              {...(node.frameLink !== undefined && frameLinks !== undefined ? { frameLink: node.frameLink, frameLinks } : {})}
              {...(node.held !== undefined ? { held: node.held } : {})}
            />
          );
        }
        const images = imagesByCall.get(node.key);
        const strip = images ? thumbnails(images) : null;
        return strip ? (
          <VStack key={node.key} gap={2}>
            {row}
            {strip}
          </VStack>
        ) : (
          <Fragment key={node.key}>{row}</Fragment>
        );
      }))}
      {(() => {
        const rendered = new Set(nodes.map((n) => n.key));
        const leftover = calls
          .filter((c) => imagesByCall.has(c.toolCallId) && !rendered.has(c.toolCallId))
          .flatMap((c) => c.images ?? []);
        return leftover.length > 0 ? thumbnails(leftover) : null;
      })()}
      {pending.map((call) => (
        <ApprovalRequest
          key={call.toolCallId}
          call={call}
          strings={strings}
          chevronIcon={chevronIcon}
          onRespond={onRespond}
          lines={lines}
        />
      ))}
    </VStack>
  );
}
