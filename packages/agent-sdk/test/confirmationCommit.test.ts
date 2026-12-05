import { describe, expect, it } from 'vitest'
import {
  ConfirmationCommitStateMachine,
  type ConfirmationCommitState
} from '../src/confirmationCommit'

describe('ConfirmationCommitStateMachine', () => {
  const initial: ConfirmationCommitState = {
    submissionId: 'submission-1',
    confirmId: 'confirm-1',
    sessionId: 'session-1',
    ownerId: 'user-1',
    generation: 3,
    revision: 2,
    status: 'pending'
  }

  it('只允许 pending → committing → committed 的正向提交链路', () => {
    const machine = new ConfirmationCommitStateMachine(initial)
    expect(machine.transition({ type: 'reserve' }).status).toBe('committing')
    expect(machine.transition({ type: 'commit' }).status).toBe('committed')
    expect(() => machine.transition({ type: 'rollback' })).toThrow(/invalid confirmation commit transition/i)
  })

  it('回滚、对账和取消是互斥终态，不能被再次批准或回滚覆盖', () => {
    for (const event of [{ type: 'rollback' } as const, { type: 'reconcile' } as const]) {
      const machine = new ConfirmationCommitStateMachine(initial)
      machine.transition({ type: 'reserve' })
      const terminal = machine.transition(event)
      expect(['rolled_back', 'reconciling']).toContain(terminal.status)
      expect(() => machine.transition({ type: 'commit' })).toThrow(/invalid confirmation commit transition/i)
    }

    const cancelled = new ConfirmationCommitStateMachine(initial).transition({ type: 'cancel' })
    expect(cancelled.status).toBe('cancelled')
  })
})
