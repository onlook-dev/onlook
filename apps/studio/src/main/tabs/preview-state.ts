import type { PreviewAction, PreviewState, TabsState } from '@studio/events';

type Placement = 'attached-hidden' | 'attached-selected' | 'detached';

export interface PreviewSurface {
  readonly senderId: number;
  readonly pageId: number;
  state(): PreviewState;
  show(): void;
  hide(): void;
  detach(): void;
  attach(): void;
  focus(): void;
  layout(): void;
  act(action: PreviewAction): void;
  dispose(): void;
}

interface PreviewRecord {
  id: string;
  sourceId: string;
  key: number;
  placement: Placement;
  surface: PreviewSurface;
}

export interface PreviewPorts {
  create(id: string, name: string, url: string): PreviewSurface;
  changed(): void;
  selecting(): void;
}

export class PreviewTabs {
  private readonly records = new Map<string, PreviewRecord>();
  private sequence = 0;

  constructor(private readonly ports: PreviewPorts) {}

  get count(): number { return this.records.size; }

  hasAttached(id: string): boolean {
    const record = this.records.get(id);
    return record !== undefined && record.placement !== 'detached';
  }

  owns(senderId: number): boolean {
    return [...this.records.values()].some(record => record.surface.senderId === senderId || record.surface.pageId === senderId);
  }

  hasSource(sourceId: string, key: number): boolean {
    return [...this.records.values()].some(record => record.sourceId === sourceId && record.key === key);
  }

  get activeId(): string | undefined {
    return [...this.records.values()].find(record => record.placement === 'attached-selected')?.id;
  }

  open(sourceId: string, key: number, name: string, url: string): void {
    const existing = [...this.records.values()].find(record => record.sourceId === sourceId && record.key === key);
    if (existing !== undefined) { this.select(existing.id); return; }
    const id = `preview-${String(++this.sequence)}`;
    const surface = this.ports.create(id, name, url);
    this.records.set(id, { id, sourceId, key, placement: 'attached-hidden', surface });
    this.select(id);
  }

  select(id: string): boolean {
    const record = this.records.get(id);
    if (record === undefined) return false;
    if (record.placement === 'detached') { record.surface.focus(); return true; }
    if (record.placement === 'attached-selected') { record.surface.focus(); return true; }
    this.ports.selecting();
    this.hide();
    record.placement = 'attached-selected';
    record.surface.show();
    record.surface.focus();
    this.ports.changed();
    return true;
  }

  hide(): void {
    const active = this.activeId;
    const record = active === undefined ? undefined : this.records.get(active);
    if (record === undefined) return;
    record.placement = 'attached-hidden';
    record.surface.hide();
    this.ports.changed();
  }

  detach(id: string): void {
    const record = this.records.get(id);
    if (record === undefined || record.placement === 'detached') return;
    record.placement = 'detached';
    record.surface.detach();
    this.ports.changed();
  }

  attach(id: string): void {
    const record = this.records.get(id);
    if (record === undefined || record.placement !== 'detached') return;
    record.placement = 'attached-hidden';
    record.surface.attach();
    this.select(id);
  }

  close(id: string): boolean {
    const record = this.records.get(id);
    if (record === undefined) return false;
    this.records.delete(id);
    record.surface.dispose();
    this.ports.changed();
    return true;
  }

  reconcile(sourceIds: readonly string[]): void {
    for (const record of this.records.values()) if (!sourceIds.includes(record.sourceId)) this.close(record.id);
  }

  dispose(): void {
    for (const id of this.records.keys()) this.close(id);
  }

  layout(): void {
    for (const record of this.records.values()) record.surface.layout();
  }

  raise(): void {
    const record = [...this.records.values()].find(candidate => candidate.placement === 'attached-selected');
    record?.surface.show();
  }

  stateFor(senderId: number): PreviewState | null {
    return [...this.records.values()].find(record => record.surface.senderId === senderId)?.surface.state() ?? null;
  }

  actFrom(senderId: number, action: PreviewAction): void {
    const record = [...this.records.values()].find(candidate => candidate.surface.senderId === senderId);
    if (record === undefined || typeof action !== 'object' || action === null) return;
    if (action.kind === 'detach') this.detach(record.id);
    else if (action.kind === 'attach') this.attach(record.id);
    else if (action.kind === 'close') this.close(record.id);
    else record.surface.act(action);
  }

  reload(id: string): boolean {
    const record = this.records.get(id);
    if (record === undefined) return false;
    record.surface.act({ kind: 'reload' });
    return true;
  }

  decorate(state: TabsState): TabsState {
    if (this.records.size === 0) return state;
    const tabs = state.tabs.flatMap(tab => [tab, ...[...this.records.values()]
      .filter(record => record.sourceId === tab.id && record.placement !== 'detached')
      .map(record => ({ id: record.id, name: record.surface.state().name, purpose: 'preview' as const }))]);
    const activeId = this.activeId;
    if (activeId === undefined) return { ...state, tabs };
    const next = { ...state, tabs, activeId, isHome: false, chrome: { tabId: activeId, slots: {} } };
    delete next.canGoBack;
    delete next.canGoForward;
    return next;
  }
}

export class PreviewNavigation {
  private operation = 0;
  private phase: PreviewState['phase'] | 'closed' = 'loading';

  begin(): number {
    if (this.phase === 'closed') return this.operation;
    this.phase = 'loading';
    return ++this.operation;
  }

  finish(operation: number, phase: 'ready' | 'failed'): boolean {
    if (this.phase !== 'loading' || operation !== this.operation) return false;
    this.phase = phase;
    return true;
  }

  close(): void { this.phase = 'closed'; ++this.operation; }
}
