export interface NavPlace {
  tabId: string;
  pageId?: string;
}

const LIMIT = 100;

export class TabNavigation {
  private stack: NavPlace[] = [];
  private index = -1;
  private readonly pageOf = new Map<string, string>();
  private arriving: (NavPlace & { isRedirected?: true }) | undefined;

  get canGoBack(): boolean {
    return this.index > 0;
  }

  get canGoForward(): boolean {
    return this.index < this.stack.length - 1;
  }

  tabShown(tabId: string | undefined, liveIds: readonly string[]): void {
    this.prune(liveIds);
    if (tabId === undefined || this.current()?.tabId === tabId) return;
    const pageId = this.pageOf.get(tabId);
    this.visit(pageId === undefined ? { tabId } : { tabId, pageId });
  }

  /** Answers the page a Tab must move to when it reports one other than the place being stepped to. */
  pageShown(tabId: string, pageId: string, isSelected = true): string | undefined {
    const target = this.arriving;
    if (isSelected && target?.tabId === tabId && target.pageId !== undefined && target.pageId !== pageId && target.isRedirected !== true) {
      target.isRedirected = true;
      return target.pageId;
    }
    this.pageOf.set(tabId, pageId);
    if (!isSelected) return undefined;
    const here = this.current();
    if (here?.tabId === tabId && here.pageId === undefined) {
      here.pageId = pageId;
      return undefined;
    }
    this.visit({ tabId, pageId });
    return undefined;
  }

  pagesGone(tabId: string, pageIds: readonly string[]): void {
    const gone = new Set(pageIds);
    if (gone.has(this.pageOf.get(tabId) ?? '')) this.pageOf.delete(tabId);
    this.keepOnly((place) => place.tabId !== tabId || place.pageId === undefined || !gone.has(place.pageId));
  }

  step(delta: -1 | 1): NavPlace | undefined {
    const place = this.stack[this.index + delta];
    if (place === undefined) return undefined;
    this.index += delta;
    this.arriving = { ...place };
    return place;
  }

  private visit(place: NavPlace): void {
    const here = this.current();
    if (here !== undefined && here.tabId === place.tabId && here.pageId === place.pageId) {
      if (this.arriving?.tabId === place.tabId && (this.arriving.pageId === undefined || this.arriving.pageId === place.pageId)) this.arriving = undefined;
      return;
    }
    if (this.arriving !== undefined) {
      const isArrival = this.arriving.tabId === place.tabId && (place.pageId === undefined || this.arriving.pageId === place.pageId);
      if (isArrival) {
        if (place.pageId === this.arriving.pageId) this.arriving = undefined;
        return;
      }
      this.arriving = undefined;
    }
    this.stack = [...this.stack.slice(0, this.index + 1), place].slice(-LIMIT);
    this.index = this.stack.length - 1;
  }

  private current(): NavPlace | undefined {
    return this.stack[this.index];
  }

  private prune(liveIds: readonly string[]): void {
    const live = new Set(liveIds);
    this.keepOnly((place) => live.has(place.tabId));
    for (const id of this.pageOf.keys()) if (!live.has(id)) this.pageOf.delete(id);
  }

  private keepOnly(keeps: (place: NavPlace) => boolean): void {
    if (this.stack.every(keeps)) return;
    const here = this.current();
    const kept: NavPlace[] = [];
    let index = -1;
    this.stack.forEach((place, at) => {
      if (keeps(place)) {
        const last = kept[kept.length - 1];
        if (last === undefined || last.tabId !== place.tabId || last.pageId !== place.pageId) kept.push(place);
      }
      if (at <= this.index && kept.length > 0) index = kept.length - 1;
    });
    this.stack = kept;
    this.index = here !== undefined && keeps(here) ? index : Math.min(index, kept.length - 1);
    if (this.index < 0 && kept.length > 0) this.index = 0;
  }
}
