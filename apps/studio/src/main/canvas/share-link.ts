import type { ShareFinding, ShareLink, ShareSnapshot } from '@studio/events';

/** A provider snapshot is untrusted data, so a finding it names is kept only when the catalog has words for it (ONL-3776). */
export function safeFindings(findings: readonly ShareFinding[]): readonly ShareFinding[] {
  return findings.filter(finding =>
    finding === 'machine-path' || finding === 'local-address' || finding === 'credential-like' || finding === 'visible-frame-data');
}

/** The one rule both share paths answer by: an `https:` URL carrying no credentials, or no link at all (ONL-3776). */
export function safeLink(link: ShareLink | undefined): ShareLink | undefined {
  if (link === undefined) return undefined;
  try {
    const url = new URL(link.url);
    if (url.protocol === 'https:' && !url.username && !url.password) return { url: url.href, publishedRevision: link.publishedRevision };
  } catch { return undefined; }
  return undefined;
}

export function safeSnapshot(snapshot: ShareSnapshot): ShareSnapshot {
  switch (snapshot.phase) {
    case 'shared': {
      const link = safeLink(snapshot);
      if (!link) break;
      return { phase: 'shared', ...link, ...(snapshot.issue ? { issue: snapshot.issue } : {}) };
    }
    case 'updating': {
      const live = safeLink(snapshot.live);
      if (!live) break;
      return { phase: snapshot.phase, live };
    }
    case 'needs-review': {
      const live = safeLink(snapshot.live);
      return { phase: snapshot.phase, findings: safeFindings(snapshot.findings), ...(live ? { live } : {}) };
    }
    case 'failed': return { phase: snapshot.phase, issue: snapshot.issue };
    case 'disabled': return { phase: snapshot.phase, reason: 'disabled-by-onlook' };
    default: return { phase: snapshot.phase };
  }
  return { phase: 'failed', issue: 'publish' };
}
