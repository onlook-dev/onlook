import { createSessionProjection, emptyState, type AgentSnapshot, type SessionState, type StudioEvent } from '@studio/events';

interface Read {
  id: number;
  sessionId?: string;
  sinceSeq: number;
}

type Admission = { phase: 'ready' } | { phase: 'reading'; request: Read; pending: StudioEvent[] };
type Completion = { phase: 'stale' | 'ready' } | { phase: 'reading'; request: Read };

export class SessionViewModel {
  private projection = createSessionProjection();
  private admission: Admission = { phase: 'ready' };
  private revision = 0;
  sessionId: string | undefined;
  state: SessionState = emptyState;
  latestPromptAt: number | undefined;

  reset(sessionId: string | undefined): void {
    if (this.sessionId === sessionId && sessionId !== undefined) return;
    this.revision += 1;
    this.sessionId = sessionId;
    this.state = emptyState;
    this.latestPromptAt = undefined;
    this.projection = createSessionProjection();
    this.admission = { phase: 'ready' };
  }

  read(): Read {
    if (this.admission.phase === 'reading') return this.admission.request;
    const request = { id: ++this.revision, sessionId: this.sessionId, sinceSeq: this.state.lastSeq };
    this.admission = { phase: 'reading', request, pending: [] };
    return request;
  }

  append(events: readonly StudioEvent[]): Read | undefined {
    const batch: StudioEvent[] = [];
    let lastSeq = this.state.lastSeq;
    let gap: Read | undefined;
    for (const event of events) {
      if (this.admission.phase === 'reading' && (this.sessionId === undefined || event.sessionId === this.sessionId)) {
        this.admission.pending.push(event);
        continue;
      }
      if (event.sessionId !== this.sessionId) {
        this.apply(batch);
        batch.length = 0;
        this.reset(event.sessionId);
        lastSeq = 0;
      }
      if (event.seq <= lastSeq) continue;
      if (event.seq > lastSeq + 1) {
        this.apply(batch);
        batch.length = 0;
        gap = this.read();
        if (this.admission.phase === 'reading') this.admission.pending.push(event);
        continue;
      }
      batch.push(event);
      lastSeq = event.seq;
    }
    this.apply(batch);
    return this.admission.phase === 'reading' && this.admission.request.id === gap?.id ? gap : undefined;
  }

  /** `stale` means superseded, and only that: a snapshot naming another session answers nothing, so it completes the read without one rather than leaving the phase reading (ONL-3440). */
  finish(request: Read, snapshot?: Pick<AgentSnapshot, 'sessionId' | 'events' | 'lastSeq'>): Completion {
    if (this.admission.phase !== 'reading' || this.admission.request.id !== request.id) return { phase: 'stale' };
    const answered = snapshot && request.sessionId !== undefined && snapshot.sessionId !== request.sessionId ? undefined : snapshot;
    const pending = this.admission.pending;
    this.admission = { phase: 'ready' };
    const currentSession = request.sessionId ?? pending.at(-1)?.sessionId ?? answered?.sessionId;
    if (currentSession !== this.sessionId) this.reset(currentSession);
    const merged = new Map<number, StudioEvent>();
    for (const event of [...(answered?.events ?? []), ...pending]) {
      if (event.sessionId === currentSession && event.seq > this.state.lastSeq) merged.set(event.seq, event);
    }
    const ordered = [...merged.values()].sort((first, second) => first.seq - second.seq);
    if (!answered) {
      this.apply(ordered);
      return { phase: 'ready' };
    }
    const throughSeq = answered.sessionId === currentSession ? answered.lastSeq : this.state.lastSeq;
    this.apply(ordered.filter(event => event.seq <= throughSeq));
    const next = this.append(ordered.filter(event => event.seq > throughSeq));
    return next ? { phase: 'reading', request: next } : { phase: 'ready' };
  }

  private apply(events: readonly StudioEvent[]): void {
    if (events.length === 0) return;
    for (const event of events) {
      if (event.type === 'turn.started' || event.type === 'message.user') this.latestPromptAt = event.ts;
    }
    this.state = this.projection.append(events);
  }
}
