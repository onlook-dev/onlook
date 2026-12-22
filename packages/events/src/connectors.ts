export type ConnectorState = 'connected' | 'starting' | 'needs-sign-in' | 'failed' | 'off' | 'adding' | 'awaiting-sign-in' | 'sign-in-failed';
export type FeaturedConnector = 'figma' | 'mobbin';

export interface ProjectConnectorApproval {
  fingerprint: string;
  enabled: boolean;
}

export type ProjectConnectorDefinition =
  | { kind: 'command'; command: string; args: string[]; environment: { name: string; value: string }[] }
  | { kind: 'url'; url: string; headers: string[] };

/** `fingerprint` covers every server the project file names, so an answer stands only for the set it was read against. */
export interface ProjectConnectorTrust {
  fingerprint: string;
  decided: boolean;
  trusted: boolean;
  changedSince: boolean;
}

export interface AgentConnector {
  id: string;
  name: string;
  state: ConnectorState;
  featured?: FeaturedConnector;
  error?: string;
  managedExternally?: boolean;
  project?: ProjectConnectorApproval & { definition?: ProjectConnectorDefinition; host?: string; supported: boolean; change?: 'new' | 'changed' };
}

export interface ConnectorInventory {
  servers: AgentConnector[];
  unavailable?: boolean;
  projectError?: { message: string; retryId?: string };
  projectTrust?: ProjectConnectorTrust;
}

export function connectorRowAction(server: AgentConnector): 'sign-in' | 'retry' | 'manage-externally' | undefined {
  if (server.state !== 'needs-sign-in' && server.state !== 'sign-in-failed' && server.state !== 'failed') return undefined;
  if (server.managedExternally) return 'manage-externally';
  return server.state === 'failed' ? 'retry' : 'sign-in';
}
