export type ShareFinding = 'machine-path' | 'local-address' | 'credential-like' | 'visible-frame-data';
export type ShareIssue = 'capture' | 'publish' | 'update' | 'stop';
export type ShareLink = { url: string; publishedRevision: string };

export type ShareSnapshot =
  | { phase: 'not-shared' | 'signing-in' | 'checking' | 'publishing' | 'taking-down' | 'taken-down' }
  | { phase: 'needs-review'; findings: readonly ShareFinding[]; live?: ShareLink }
  | { phase: 'updating'; live: ShareLink }
  | ({ phase: 'shared'; issue?: ShareIssue } & ShareLink)
  | { phase: 'failed'; issue: ShareIssue }
  | { phase: 'disabled'; reason: 'disabled-by-onlook' };

export type ShareCommand = 'share' | 'recheck' | 'cancel' | 'retry' | 'dismiss' | 'update' | 'stop' | 'share-again';

/** What one Copy link gesture reached. The link itself never crosses: main writes the clipboard (ONL-3776). */
export type ShareCopyAnswer =
  | { outcome: 'copied'; published: boolean }
  | { outcome: 'needs-review'; findings: readonly ShareFinding[] }
  | { outcome: 'signed-out' }
  | { outcome: 'disabled' }
  | { outcome: 'failed'; issue: ShareIssue }
  | { outcome: 'refused' };

export interface CanvasShareView {
  requestId: string;
  nodeId: string;
  snapshot: ShareSnapshot;
  outOfDate: boolean;
  retired?: true;
}

export function shareCommands(phase: ShareSnapshot['phase']): readonly ShareCommand[] {
  switch (phase) {
    case 'not-shared': return ['share'];
    case 'signing-in': return ['cancel'];
    case 'needs-review': return ['recheck', 'cancel'];
    case 'shared': return ['update', 'stop'];
    case 'failed': return ['retry', 'dismiss'];
    case 'taken-down': return ['share-again'];
    default: return [];
  }
}

export function shareLink(snapshot: ShareSnapshot): ShareLink | undefined {
  return snapshot.phase === 'shared' ? snapshot : snapshot.phase === 'needs-review' || snapshot.phase === 'updating' ? snapshot.live : undefined;
}
