import fs from 'fs/promises'
import { constants as fsConstants } from 'fs'
import path from 'path'
import type { ToolExecutor, ToolExecutorResult } from './types'
import { probeFeishuMediaTarget } from '../confirmation/extractors/feishuMediaFacts'
import { MAX_FEISHU_ATTACHMENT_BYTES } from '../feishu/feishuAttachmentRegistry'

const FEISHU_MEDIA_ROOT = 'feishu-media'

function mediaBoundaryFailure(caseId: string, failureClass: 'input' | 'mechanism' | 'environment' | 'integration-violation'): ToolExecutorResult {
  return {
    success: false,
    error: caseId === 'read-target-too-large'
      ? `附件超过 ${MAX_FEISHU_ATTACHMENT_BYTES / 1024 / 1024} MiB 的读取上限，未读取。`
      : caseId === 'read-attachment-not-registered'
        ? '该附件不属于当前飞书消息。'
        : '附件目标在审批后发生变化，未读取。',
    diagnostic: { caseId, category: failureClass, retryable: failureClass === 'environment' || failureClass === 'mechanism' }
  }
}

export const readFeishuAttachmentExecutor: ToolExecutor = {
  name: 'read_feishu_attachment',
  async execute(input, ctx): Promise<ToolExecutorResult> {
    const started = Date.now()
    if (ctx.signal?.aborted) {
      return { ...mediaBoundaryFailure('read-permit-cancelled', 'mechanism'), duration: Date.now() - started }
    }
    const attachmentId = input.attachmentId
    const attachments = ctx.remoteContext?.feishuAttachments
    const messageId = ctx.remoteContext?.messageId ?? ''
    if (!attachments || !messageId) {
      return { ...mediaBoundaryFailure('read-attachment-not-registered', 'integration-violation'), duration: Date.now() - started }
    }

    const fact = await probeFeishuMediaTarget(ctx.userDataDir, attachmentId, attachments, messageId)
    if (fact.boundary !== 'inside' || fact.targetKind !== 'file' || !fact.normalizedPath || !fact.identity) {
      const caseId = fact.boundary === 'outside' ? 'read-attachment-not-registered' : 'read-target-identity-changed'
      return { ...mediaBoundaryFailure(caseId, fact.boundary === 'outside' ? 'integration-violation' : 'mechanism'), duration: Date.now() - started }
    }
    if (fact.identity.size > MAX_FEISHU_ATTACHMENT_BYTES) {
      return { ...mediaBoundaryFailure('read-target-too-large', 'input'), duration: Date.now() - started }
    }

    let handle: Awaited<ReturnType<typeof fs.open>> | undefined
    try {
      handle = await fs.open(fact.normalizedPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0))
      const stat = await handle.stat()
      if (!stat.isFile() || stat.dev !== fact.identity.dev || stat.ino !== fact.identity.ino || stat.mode !== fact.identity.mode ||
        stat.size !== fact.identity.size || stat.mtimeMs !== fact.identity.mtimeMs || stat.size > MAX_FEISHU_ATTACHMENT_BYTES) {
        return { ...mediaBoundaryFailure(stat.size > MAX_FEISHU_ATTACHMENT_BYTES ? 'read-target-too-large' : 'read-target-identity-changed', 'mechanism'), duration: Date.now() - started }
      }
      const content = await handle.readFile()
      if (ctx.signal?.aborted) {
        return { ...mediaBoundaryFailure('read-permit-cancelled', 'mechanism'), duration: Date.now() - started }
      }
      const fileName = path.basename(fact.normalizedPath)
      const isText = /\.(txt|md|json|csv|log)$/i.test(fileName)
      if (isText) {
        return { success: true, data: { content: content.toString('utf8'), fileName }, duration: Date.now() - started }
      }
      return {
        success: true,
        data: { base64: content.toString('base64'), fileName, size: content.length },
        duration: Date.now() - started
      }
    } catch {
      if (ctx.signal?.aborted) {
        return { ...mediaBoundaryFailure('read-permit-cancelled', 'mechanism'), duration: Date.now() - started }
      }
      return { ...mediaBoundaryFailure('read-target-identity-changed', 'environment'), duration: Date.now() - started }
    } finally {
      await handle?.close().catch(() => undefined)
    }
  }
}

export function getFeishuMediaCacheDir(userDataDir: string, messageId: string): string {
  return path.join(userDataDir, FEISHU_MEDIA_ROOT, 'cache', messageId)
}
