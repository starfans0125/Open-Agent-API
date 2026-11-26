import type { NodeCredential, NodePolicy } from '../core/contracts.js';
import { Fault } from '../core/util.js';

/** The durable policy and a temporary dispatch fence are intentionally separate. */
export class NodeAuthority {
  private readonly confirmed = new Map<string, NodePolicy>();
  private readonly fenced = new Set<string>();

  constructor(credentials: readonly NodeCredential[], policies: readonly NodePolicy[]) {
    for (const policy of policies) {
      const credential = credentials.find((c) => c.nodeId === policy.nodeId);
      if (credential && credential.owner !== policy.owner)
        throw new Fault(
          'node_owner_conflict',
          'A configured node identity is reserved by another owner.',
          409,
        );
      this.confirmed.set(policy.nodeId, policy);
    }
  }

  policies(owner: string): NodePolicy[] {
    return [...this.confirmed.values()].filter((p) => p.owner === owner);
  }

  requireLocalIdentity(nodeId: string): void {
    if (this.confirmed.has(nodeId) || this.fenced.has(nodeId))
      throw new Fault(
        'node_identity_reserved',
        'A remote lifecycle policy already reserves this local node ID.',
        409,
      );
  }

  state(nodeId: string): NodePolicy['state'] {
    const confirmed = this.confirmed.get(nodeId)?.state ?? 'active';
    return confirmed !== 'revoked' && this.isFenced(nodeId) ? 'draining' : confirmed;
  }

  isFenced(nodeId: string): boolean {
    return this.fenced.has(nodeId);
  }

  fence(nodeId: string, blocked: boolean): void {
    if (blocked) this.fenced.add(nodeId);
    else this.fenced.delete(nodeId);
  }

  apply(policy: NodePolicy): void {
    this.confirmed.set(policy.nodeId, policy);
    this.fenced.delete(policy.nodeId);
  }
}
