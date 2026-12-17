import { modelSelectionFor, pickedModel, type ModelRefusal, type ModelSelection } from '@studio/events';

export type PendingModelChoice = { value: string };
export type OptimisticModelChoice =
  | { kind: 'idle' }
  | { kind: 'requesting'; owner: PendingModelChoice }
  | { kind: 'confirming'; owner: PendingModelChoice }
  | { kind: 'refused'; owner: PendingModelChoice; refusal?: ModelRefusal };

type ModelChoiceEvent =
  | { kind: 'reset' }
  | { kind: 'pick'; owner: PendingModelChoice }
  | { kind: 'accept'; owner: PendingModelChoice }
  | { kind: 'confirm'; owner: PendingModelChoice; selection: ModelSelection }
  | { kind: 'refuse'; owner: PendingModelChoice; refusal?: ModelRefusal }
  | { kind: 'settle'; owner: PendingModelChoice };

export function reduceOptimisticModel(state: OptimisticModelChoice, event: ModelChoiceEvent): OptimisticModelChoice {
  switch (event.kind) {
    case 'reset':
      return state.kind === 'idle' ? state : { kind: 'idle' };
    case 'pick':
      return { kind: 'requesting', owner: event.owner };
    case 'accept':
      return state.kind === 'requesting' && state.owner === event.owner ? { kind: 'confirming', owner: event.owner } : state;
    case 'confirm': {
      if (state.kind !== 'confirming' || state.owner !== event.owner) return state;
      const intended = modelSelectionFor(event.owner.value);
      return event.selection.kind === intended.kind && pickedModel(event.selection) === pickedModel(intended)
        ? { kind: 'idle' }
        : state;
    }
    case 'refuse':
      return (state.kind === 'requesting' || state.kind === 'confirming') && state.owner === event.owner
        ? { kind: 'refused', owner: event.owner, ...(event.refusal === undefined ? {} : { refusal: event.refusal }) }
        : state;
    case 'settle':
      return state.kind === 'refused' && state.owner === event.owner ? { kind: 'idle' } : state;
  }
}
