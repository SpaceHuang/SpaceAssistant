export type CommitPlan = {
  submissionId: string
  confirmId: string
  sessionId: string
  ownerId: string
  generation: number
  revision: number
  action: 'approved' | 'denied'; memory: 'written' | 'none'
}

export type ConfirmationCommitStatus =
  | 'pending'
  | 'committing'
  | 'committed'
  | 'rolled_back'
  | 'reconciling'
  | 'cancelled'

export type ConfirmationCommitState = Pick<CommitPlan, 'submissionId' | 'confirmId' | 'sessionId' | 'ownerId' | 'generation' | 'revision'> & {
  status: ConfirmationCommitStatus
}

export type ConfirmationCommitEvent =
  | { type: 'reserve' }
  | { type: 'commit' }
  | { type: 'rollback' }
  | { type: 'reconcile' }
  | { type: 'cancel' }

/**
 * 提交状态的唯一共享转换表。
 *
 * `committing` 之后不允许直接进入 `cancelled`：写入已经开始时，取消方
 * 无法证明授权没有落库，必须进入 `rolled_back` 或 `reconciling`。
 */
export class ConfirmationCommitStateMachine {
  private current: ConfirmationCommitState

  constructor(initial: ConfirmationCommitState) {
    this.current = structuredClone(initial)
  }

  get state(): ConfirmationCommitState {
    return structuredClone(this.current)
  }

  transition(event: ConfirmationCommitEvent): ConfirmationCommitState {
    const next = this.nextStatus(this.current.status, event.type)
    if (!next) throw new Error(`invalid confirmation commit transition: ${this.current.status} -> ${event.type}`)
    this.current = { ...this.current, status: next }
    return this.state
  }

  private nextStatus(status: ConfirmationCommitStatus, event: ConfirmationCommitEvent['type']): ConfirmationCommitStatus | undefined {
    if (status === 'pending' && event === 'reserve') return 'committing'
    if (status === 'pending' && event === 'cancel') return 'cancelled'
    if (status === 'committing' && event === 'commit') return 'committed'
    if (status === 'committing' && event === 'rollback') return 'rolled_back'
    if (status === 'committing' && event === 'reconcile') return 'reconciling'
    return undefined
  }
}

export type CommitReceipt =
  | { kind: 'committed'; submissionId: string; historyVersion: number; eventId: string }
  | { kind: 'not-committed'; submissionId: string; code: 'storage-failed' | 'stale' | 'wrong-owner' | 'protocol-conflict' | 'invalid-plan'; canResubmit: boolean }
  | { kind: 'unknown'; submissionId: string }
