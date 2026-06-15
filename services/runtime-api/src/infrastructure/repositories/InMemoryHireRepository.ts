// 🟡 INFRASTRUCTURE LAYER — InMemoryHireRepository (tests only).
//
// Mirrors PostgresHireRepository's surface without PG. Used by the use-case
// unit tests so they can assert state transitions end-to-end without a live
// database. NOT registered in DI; production uses PostgresHireRepository.

import { HireRepository } from '../../domain/hire/HireRepository';
import { HireRequest, HireRequestProps } from '../../domain/hire/HireRequest';
import { HireStateValue } from '../../domain/hire/HireState';

export class InMemoryHireRepository implements HireRepository {
  private readonly byId = new Map<string, HireRequestProps>();

  async save(hire: HireRequest): Promise<void> {
    const snap = hire.snapshot();
    this.byId.set(snap.id, { ...snap, expertise: [...snap.expertise] });
  }

  async findById(id: string): Promise<HireRequest | null> {
    const props = this.byId.get(id);
    return props ? HireRequest.restore({ ...props, expertise: [...props.expertise] }) : null;
  }

  async findByApprovalId(approvalId: string): Promise<HireRequest | null> {
    for (const props of this.byId.values()) {
      if (props.approvalId === approvalId) {
        return HireRequest.restore({ ...props, expertise: [...props.expertise] });
      }
    }
    return null;
  }

  async findByWorkspaceAndState(workspaceId: string, state: HireStateValue): Promise<HireRequest[]> {
    const out: HireRequest[] = [];
    for (const props of this.byId.values()) {
      if (props.workspaceId === workspaceId && props.state === state) {
        out.push(HireRequest.restore({ ...props, expertise: [...props.expertise] }));
      }
    }
    return out;
  }

  // Test helpers
  size(): number { return this.byId.size; }
  clear(): void { this.byId.clear(); }
}
