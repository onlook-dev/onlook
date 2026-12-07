export function saveCaptureScroll(owner: string): string {
  return `(() => {
    const positions = [];
    const visit = (root) => {
      for (const element of root.querySelectorAll('*')) {
        if (element.scrollHeight > element.clientHeight || element.scrollWidth > element.clientWidth || element.scrollTop || element.scrollLeft) {
          positions.push([element, element.scrollLeft, element.scrollTop]);
        }
        if (element.shadowRoot) visit(element.shadowRoot);
      }
    };
    visit(document);
    globalThis.onlookCaptureScroll = { owner: ${JSON.stringify(owner)}, positions, left: scrollX, top: scrollY };
    return true;
  })()`;
}

export function restoreCaptureScroll(owner: string): string {
  return `(() => {
    const saved = globalThis.onlookCaptureScroll;
    if (!saved || saved.owner !== ${JSON.stringify(owner)}) return;
    delete globalThis.onlookCaptureScroll;
    for (const [element, left, top] of saved.positions) {
      if (element.isConnected) element.scrollTo({ left, top, behavior: 'instant' });
    }
    window.scrollTo({ left: saved.left, top: saved.top, behavior: 'instant' });
  })()`;
}
