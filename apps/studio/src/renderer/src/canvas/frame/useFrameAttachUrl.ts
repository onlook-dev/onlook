import { useEffect, useEffectEvent, useState } from 'react';
import { ignoreRefusal } from '../../refusal.js';
import { studio } from '../../bridge.js';

type AttachPhase = 'inactive' | 'pending' | 'attached' | 'unavailable' | 'blocked' | 'cancelled';

export function useFrameAttachUrl(nodeId: string | undefined, url: string, instance: string | number, enabled = true, onRefused?: (reason: 'blocked' | 'unavailable') => void, fallbackToSavedUrl = true): string | undefined {
  const key = JSON.stringify([nodeId, url, instance, enabled, fallbackToSavedUrl]);
  const [lease, setLease] = useState<{ key: string; url: string } | null>(null);
  if (lease !== null && lease.key !== key) setLease(null);
  const request = typeof window === 'undefined' ? undefined : studio()?.canvasFrameAttach;
  const refused = useEffectEvent((reason: 'blocked' | 'unavailable') => onRefused?.(reason));
  useEffect(() => {
    if (nodeId === undefined || request === undefined) return;
    let phase: AttachPhase = enabled ? 'pending' : 'inactive';
    const disconnect = studio().onCanvasFrameBlocked?.((event) => {
      if (phase === 'cancelled' || event.nodeId !== nodeId) return;
      if (phase === 'attached') setLease(null);
      phase = 'blocked';
      refused('blocked');
    });
    const resolved = (replyUrl: string | undefined) => {
      if (phase !== 'pending') return;
      if (replyUrl === undefined && !fallbackToSavedUrl) {
        phase = 'unavailable';
        refused('unavailable');
      } else {
        phase = 'attached';
        setLease({ key, url: replyUrl ?? url });
      }
    };
    if (enabled) void request({ nodeId }).then(result => resolved(result?.url), (error: unknown) => {
      resolved(undefined);
      ignoreRefusal('canvas', 'canvasFrameAttach')(error);
    });
    return () => { phase = 'cancelled'; disconnect?.(); };
  }, [nodeId, url, key, request, enabled, fallbackToSavedUrl]);
  if (!enabled) return undefined;
  if (nodeId === undefined || request === undefined) return url;
  return lease?.key === key ? lease.url : undefined;
}
