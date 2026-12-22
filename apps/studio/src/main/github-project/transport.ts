import type { CliResult } from '../env/cli.js';
import type { GithubCredential } from '../github-import/backend.js';
import { withGitCredential } from '../github-import/git.js';

export interface GithubTransportInput {
  operation: 'push' | 'fetch';
  branch: string;
  oid: string;
  negotiationOid?: string;
  objectDirectory: string;
}

export async function githubTransport(
  credential: Extract<GithubCredential, { status: 'ready' }>,
  input: GithubTransportInput,
  signal: AbortSignal,
  withCredential = withGitCredential,
): Promise<CliResult> {
  return withCredential(credential, async (run) => {
    const execute = (args: string[]): Promise<CliResult> => run(args, { signal, timeoutMs: 60_000 });
    const initialized = await execute(['init', '--bare', '--quiet', '.']);
    if (!initialized.ok) return initialized;
    if (input.operation === 'push') {
      const source = await execute(['update-ref', 'refs/heads/outgoing', input.oid]);
      if (!source.ok) return source;
      return execute(['push', '--porcelain', '--', credential.remoteUrl, `refs/heads/outgoing:refs/heads/${input.branch}`]);
    }
    const tip = await execute(['update-ref', 'refs/heads/known', input.oid]);
    if (!tip.ok) return tip;
    if (input.negotiationOid !== undefined) {
      const target = await execute(['update-ref', 'refs/heads/target', input.negotiationOid]);
      if (!target.ok) return target;
    }
    const fetched = await execute(['fetch', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance', '--', credential.remoteUrl, `refs/heads/${input.branch}:refs/heads/received`]);
    if (!fetched.ok) return fetched;
    return execute(['rev-parse', '--verify', 'refs/heads/received^{commit}']);
  }, { objectDirectory: input.objectDirectory });
}
