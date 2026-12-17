import type { AgentRelay, AgentRelayDevice, AgentRelayExecutor, AgentRelayLink } from './client.js';

export interface RelayHolderLog {
  link(link: AgentRelayLink): void;
  failed(step: 'attach' | 'watch' | 'detach', error: unknown): void;
}

export interface RelayHolder {
  offer(executor: AgentRelayExecutor, device: AgentRelayDevice): void;
  serve(relay: AgentRelay | undefined): void;
}

export function holdRelay(log: RelayHolderLog): RelayHolder {
  let offered: { executor: AgentRelayExecutor; device: AgentRelayDevice } | undefined;
  let relay: AgentRelay | undefined;
  let detach: (() => void) | undefined;

  function reattach(): void {
    const previous = detach;
    detach = undefined;
    try {
      previous?.();
    } catch (error) {
      log.failed('detach', error);
    }
    if (offered === undefined || relay === undefined) return;
    let detachRelay: () => void;
    try {
      detachRelay = relay.attach(offered.executor, offered.device);
    } catch (error) {
      log.failed('attach', error);
      return;
    }
    detach = detachRelay;
    try {
      const unwatch = relay.onLink((link) => log.link(link));
      detach = () => {
        unwatch();
        detachRelay();
      };
    } catch (error) {
      log.failed('watch', error);
    }
  }

  return {
    offer(executor, device) {
      offered = { executor, device };
      reattach();
    },
    serve(next) {
      relay = next;
      reattach();
    },
  };
}
