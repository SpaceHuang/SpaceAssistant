import { sanitizeCapabilityParamsForDisplay } from '../src/shared/capabilityParamSanitize'
import type { ContentSegment, Message, SkillHintRecord, ThinkingData, ToolCallRecord, ToolCallResultPersisted, ToolUseData } from '../src/shared/domainTypes'
import { logAgentEvent } from './agentLogger/agentLogger'
import { createCorruptedToolCallPlaceholder } from './database/streamingCleanup'
import type { McpResultDisplay } from '../src/shared/mcpToolResultDisplay'
import { compactOversizedToolResultContent } from '../src/shared/oversizedToolResult'
import { deserializeAttachmentsFromDb, deserializeThinkingFromDb } from '../src/shared/sessionMessageMetadataCodec'
export { deserializeAttachmentsFromDb, deserializeThinkingFromDb } from '../src/shared/sessionMessageMetadataCodec'

/** SQLite / JSON 列用的序列化（复杂字段 JSON.stringify） */
export function serializeToolUseForDb(tool: ToolUseData | undefined): string | null {
  if (!tool) return null
  return JSON.stringify({
    ...tool,
    parameters: JSON.stringify(tool.parameters),
    result: tool.result
      ? {
          ...tool.result,
          data: JSON.stringify(tool.result.data),
          metadata: tool.result.metadata ? JSON.stringify(tool.result.metadata) : undefined
        }
      : undefined,
    metadata: tool.metadata ? JSON.stringify(tool.metadata) : undefined
  })
}

export function deserializeToolUseFromDb(raw: string | null): ToolUseData | undefined {
  if (!raw) return undefined
  const o = JSON.parse(raw) as {
    id: string
    toolName: string
    toolType: string
    parameters: string
    result?: {
      data: string
      success: boolean
      error?: string
      metadata?: string
    }
    status: ToolUseData['status']
    timestamp: number
    duration?: number
    metadata?: string
  }
  return {
    id: o.id,
    toolName: o.toolName,
    toolType: o.toolType,
    parameters: JSON.parse(o.parameters || '{}'),
    result: o.result
      ? {
          data: JSON.parse(o.result.data || 'null'),
          success: o.result.success,
          error: o.result.error,
          metadata: o.result.metadata ? JSON.parse(o.result.metadata) : undefined
        }
      : undefined,
    status: o.status,
    timestamp: o.timestamp,
    duration: o.duration,
    metadata: o.metadata ? JSON.parse(o.metadata) : undefined
  }
}

export function serializeThinkingForDb(t: ThinkingData | undefined): string | null {
  if (!t) return null
  return JSON.stringify({
    ...t,
    metadata: t.metadata ? JSON.stringify(t.metadata) : undefined
  })
}

export function serializeContentSegmentsForDb(segments: ContentSegment[] | undefined): string | null {
  if (!segments?.length) return null
  return JSON.stringify(segments)
}

export function deserializeContentSegmentsFromDb(raw: string | null | undefined): ContentSegment[] | undefined {
  if (!raw) return undefined
  try {
    const arr = JSON.parse(raw) as ContentSegment[]
    return Array.isArray(arr) ? arr : undefined
  } catch {
    return undefined
  }
}

/** toolkit 网关工具名（内部点号名 + API compat 名双口径，与 chatSearchFragments 同口径） */
const TOOLKIT_PERSIST_TOOL_NAMES = new Set(['toolkit.find', 'toolkit_find', 'toolkit.call', 'toolkit_call'])

export function serializeToolCallsForDb(calls: ToolCallRecord[] | undefined): string | null {
  if (!calls || calls.length === 0) return null
  // H3：toolkit 网关入参含凭据（action.mcp.add 的 accessToken/headerValue/env 等）——
  // 落库前与展示/搜索片段同口径净化（凭据值布尔化），明文不进 messages.tool_calls / 会话备份。
  const toolkitNames = TOOLKIT_PERSIST_TOOL_NAMES
  return JSON.stringify(
    calls.map((c) => ({
      ...c,
      input: JSON.stringify(
        toolkitNames.has(c.toolName) ? (sanitizeCapabilityParamsForDisplay(c.input) as Record<string, unknown>) : c.input
      ),
      result: c.result
        ? {
            ...c.result,
            data: c.result.data !== undefined
              ? JSON.stringify(typeof c.result.data === 'string' ? compactOversizedToolResultContent(c.result.data).content : c.result.data)
              : undefined
          }
        : undefined
    }))
  )
}

export function deserializeToolCallsFromDb(raw: string | null | undefined): ToolCallRecord[] | undefined {
  if (!raw) return undefined
  try {
    const arr = JSON.parse(raw) as Array<
      ToolCallRecord & { input: string; result?: { success: boolean; data?: string; error?: string; executionOutcome?: ToolCallResultPersisted['executionOutcome']; executorEntry?: ToolCallResultPersisted['executorEntry']; executionErrorCode?: string; invocationDisposition?: ToolCallResultPersisted['invocationDisposition']; auditRef?: string; decisionRuleId?: string; userMessage?: string; dependencyRecovery?: ToolCallResultPersisted['dependencyRecovery']; autoApprovedWrite?: ToolCallResultPersisted['autoApprovedWrite']; displayData?: McpResultDisplay; notExecuted?: true; notExecutedReason?: ToolCallResultPersisted['notExecutedReason'] } }
    >
    if (!Array.isArray(arr)) return undefined
    return arr.map((c) => ({
      id: c.id,
      toolName: c.toolName,
      input: typeof c.input === 'string' ? JSON.parse(c.input || '{}') : (c.input as Record<string, unknown>),
      ...(c.mcp ? { mcp: c.mcp } : {}),
      ...(c.approval ? { approval: c.approval } : {}),
      result: c.result
        ? {
            success: c.result.success,
            error: c.result.error,
            data: c.result.data !== undefined ? JSON.parse(c.result.data) : undefined,
            ...(c.result.executionOutcome ? { executionOutcome: c.result.executionOutcome } : {}),
            ...(c.result.executorEntry ? { executorEntry: c.result.executorEntry } : {}),
            ...(c.result.executionErrorCode ? { executionErrorCode: c.result.executionErrorCode } : {}),
            ...(c.result.invocationDisposition ? { invocationDisposition: c.result.invocationDisposition } : {}),
            ...(c.result.displayData ? { displayData: c.result.displayData } : {}),
            ...(typeof c.result.auditRef === 'string' ? { auditRef: c.result.auditRef } : {}),
            ...(typeof c.result.decisionRuleId === 'string' ? { decisionRuleId: c.result.decisionRuleId } : {}),
            ...(typeof c.result.userMessage === 'string' ? { userMessage: c.result.userMessage } : {}),
            ...(c.result.dependencyRecovery ? { dependencyRecovery: c.result.dependencyRecovery } : {}),
            ...(c.result.autoApprovedWrite ? { autoApprovedWrite: c.result.autoApprovedWrite } : {}),
            ...(c.result.notExecuted ? { notExecuted: true as const } : {}),
            ...(c.result.notExecutedReason ? { notExecutedReason: c.result.notExecutedReason } : {})
          }
        : undefined,
      status: c.status,
      riskLevel: c.riskLevel,
      ...(Array.isArray(c.memoryTiers) ? { memoryTiers: c.memoryTiers } : {}),
      confirmDiff: c.confirmDiff,
      ...(typeof c.shellSecurityHints === 'object' && c.shellSecurityHints ? { shellSecurityHints: c.shellSecurityHints } : {}),
      ...(c.executionIsolation === 'sandboxed' || c.executionIsolation === 'unsandboxed' ? { executionIsolation: c.executionIsolation } : {}),
      ...(typeof c.autoApproveFallback === 'object' && c.autoApproveFallback ? { autoApproveFallback: c.autoApproveFallback } : {}),
      ...(typeof c.autoAnswerer === 'boolean' ? { autoAnswerer: c.autoAnswerer } : {}),
      ...(c.remoteConfirmation === 'wechat' || c.remoteConfirmation === 'feishu'
        ? { remoteConfirmation: c.remoteConfirmation }
        : {}),
      confirmedAt: c.confirmedAt,
      startedAt: c.startedAt,
      completedAt: c.completedAt,
      duration: c.duration,
      processPid: c.processPid,
      processGroupId: c.processGroupId,
      processOwnerToken: c.processOwnerToken,
      ...(typeof c.currentPageUrl === 'string' ? { currentPageUrl: c.currentPageUrl } : {}),
      ...(typeof c.dangerInfo === 'object' && c.dangerInfo ? { dangerInfo: c.dangerInfo } : {}),
      ...(c.sessionTrustedHint === true ? { sessionTrustedHint: true as const } : {}),
      corrupted: c.corrupted,
      interrupted: c.interrupted
    }))
  } catch (e) {
    logAgentEvent('warn', 'db.tool_calls.deserialize_failed', { error: String(e) })
    return [createCorruptedToolCallPlaceholder()]
  }
}

export function serializeSkillHintsForDb(hints: SkillHintRecord[] | undefined): string | null {
  if (!hints?.length) return null
  return JSON.stringify(hints)
}

export function deserializeSkillHintsFromDb(raw: string | null | undefined): SkillHintRecord[] | undefined {
  if (!raw) return undefined
  try {
    const arr = JSON.parse(raw) as SkillHintRecord[]
    if (!Array.isArray(arr)) return undefined
    return arr
      .filter((h) => h && typeof h.id === 'string' && typeof h.text === 'string' && typeof h.shownAt === 'number')
      .map((h) => ({
        id: h.id,
        text: h.text,
        shownAt: h.shownAt,
        ...(h.category === 'status' ? { category: 'status' as const } : {}),
        ...(h.status === 'continuation-started' ? { status: 'continuation-started' as const } : {})
      }))
  } catch {
    return undefined
  }
}

export function serializeAttachmentsForDb(attachments: Message['attachments']): string | null {
  if (!attachments?.length) return null
  return JSON.stringify(attachments)
}

export function rowToMessage(row: {
  id: string
  sessionId: string
  role: string
  content: string
  toolUse: string | null
  toolCalls?: string | null
  thinking: string | null
  contentSegments?: string | null
  skillHints?: string | null
  attachments?: string | null
  imagesDeliveredToApi?: boolean | null
  status: string
  schemaVersion: number
  timestamp: number
  sequence: number
}): Message {
  return {
    id: row.id,
    sessionId: row.sessionId,
    role: row.role as Message['role'],
    content: row.content,
    timestamp: row.timestamp,
    toolUse: deserializeToolUseFromDb(row.toolUse),
    toolCalls: deserializeToolCallsFromDb(row.toolCalls),
    thinking: deserializeThinkingFromDb(row.thinking),
    contentSegments: deserializeContentSegmentsFromDb(row.contentSegments),
    skillHints: deserializeSkillHintsFromDb(row.skillHints),
    attachments: deserializeAttachmentsFromDb(row.attachments),
    imagesDeliveredToApi: row.imagesDeliveredToApi ?? undefined,
    status: row.status as Message['status'],
    schemaVersion: row.schemaVersion
  }
}
