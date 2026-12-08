import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'antd'
import { ChevronRight } from 'lucide-react'
import type { ShellConfig, ShellTerminalScrollback, ToolCallRecord } from '../../../shared/domainTypes'
import { projectPersistedMcpResult, type McpResultDisplay } from '../../../shared/mcpToolResultDisplay'
import { sanitizeCapabilityParamsForDisplay } from '../../../shared/capabilityParamSanitize'
import type { ToolConfirmHandler } from '../../../shared/toolConfirm'
import {
  hasShellOutput,
  hasTerminalScrollback,
  isShellSilentResult,
  parseShellResultData
} from '../../../shared/shellToolDisplay'
import { resolveEffectiveShellOutputMode } from '../../../shared/shellOutputMode'
import { resolveShellTuiNotice } from '../../../shared/shellToolDisplay'
import { patchShellTerminalScrollback } from '../../services/shellScrollbackPatch'
import { toolCallDetailsLoader } from '../../services/toolCallDetailsLoader'
import { formatUserFacingError } from '../../utils/formatUserFacingError'
import {
  formatToolLabel,
  formatToolLabelTitle,
  isFileTool,
  isFileWriteTool,
  shouldCollapseBrowserDetectRow,
  shellToolCompletedLabel
} from './toolCallDisplay'
import { formatBrowserToolLabel, formatBrowserToolLabelTitle } from './browserConfirmDisplay'
import { ToolRowIcon } from './ToolRowIcon'
import { WriteConfirmCard } from './WriteConfirmCard'
import { ReadConfirmCard } from './ReadConfirmCard'
import { GenericConfirmCard } from './GenericConfirmCard'
import { BrowserConfirmCard } from './BrowserConfirmCard'
import { McpConfirmCard } from './McpConfirmCard'
import { ToolkitConfirmCard } from './ToolkitConfirmCard'
import { ShellConfirmCard } from './ShellConfirmCard'
import { ScriptConfirmCard } from './ScriptConfirmCard'
import { ScriptCodePreview, ScriptTimeoutMeta } from './ScriptCodePreview'
import { LarkCliConfirmCard } from './LarkCliConfirmCard'
import { BrowserDependencyGuideCard } from './BrowserDependencyGuideCard'
import { WriteSuccessCard } from './WriteSuccessCard'
import { ShellOutputView } from './ShellOutputView'
import { ShellTerminalView } from './ShellTerminalView'
import { ShellScrollbackView } from './ShellScrollbackView'
import { ShellTuiFallbackHint } from './ShellTuiFallbackHint'
import { McpToolResultView } from './McpToolResultView'

function isMcpRecord(record: ToolCallRecord): boolean {
  return Boolean(record.mcp) || record.toolName.startsWith('mcp_')
}

function getMcpDisplay(record: ToolCallRecord): McpResultDisplay | undefined {
  if (record.result?.displayData) return record.result.displayData
  if (!isMcpRecord(record) || !record.result?.success) return undefined
  return projectPersistedMcpResult(record.result.data)
}
import { McpElapsed } from './McpElapsed'
import { scrollIntoViewWithMotionPreference } from '../../utils/motionPreference'
import { useTypedTranslation } from '../../i18n/useTypedTranslation'
import { buildFragmentId } from '../../../shared/chatSearchFragments'
import { formatToolDuration } from '../../../shared/toolDurationFormat'
import { getToolDurationPhases } from '../../../shared/toolDurationPhases'
import type { ChatSearchActiveTarget } from '../../services/chatSearchActiveTarget'
import type { ToolCallDisplaySummary } from '../../../shared/turnDisplayProtocol'
import { projectApprovalPresentation } from '../../../shared/approvalPresentation'

type Props = {
  record: ToolCallRecord
  focus?: boolean
  workDir?: string
  messageId?: string
  turnId?: string
  displaySummary?: ToolCallDisplaySummary
  confirmationReady?: boolean
  sessionId?: string
  shellConfig?: ShellConfig
  sessionMetadata?: Record<string, unknown>
  toolCalls?: ToolCallRecord[]
  onConfirm?: ToolConfirmHandler
  onCancel?: () => void
  onOpenFile?: (relPath: string) => void
  activeSearchTarget?: ChatSearchActiveTarget | null
}

// 流式期间每次投影 flush 都以新引用重建 record/input/result（内容通常不变），
// 默认浅比较恒失效 → 终态工具卡每帧空转重渲染。按展示影响字段做内容相等比较，
// 内容相同的重建在 memo 边界被拦截；字段集必须覆盖 ToolCallRecord 的全部展示输入，
// 新增展示字段时同步维护（漏字段 = 卡片静默不更新）。

/** 读取类工具的敏感路径确认（path-sensitive-read-confirm 等）走 ReadConfirmCard */
const READ_CONFIRM_TOOLS = new Set(['grep', 'read_file', 'list_directory', 'read_feishu_attachment'])

const inputFingerprints = new WeakMap<object, string>()
function inputFingerprint(input: Record<string, unknown>): string {
  let fp = inputFingerprints.get(input)
  if (fp === undefined) {
    try {
      fp = JSON.stringify(input) ?? 'null'
    } catch {
      fp = String(input)
    }
    inputFingerprints.set(input, fp)
  }
  return fp
}

function sameToolRecord(a: ToolCallRecord, b: ToolCallRecord): boolean {
  if (a === b) return true
  return a.id === b.id
    && a.toolName === b.toolName
    && a.status === b.status
    && a.riskLevel === b.riskLevel
    && a.autoAnswerer === b.autoAnswerer
    && a.remoteConfirmation === b.remoteConfirmation
    && a.confirmedAt === b.confirmedAt
    && a.startedAt === b.startedAt
    && a.completedAt === b.completedAt
    && a.duration === b.duration
    && a.progressOutput === b.progressOutput
    && a.progressOutputRaw === b.progressOutputRaw
    && a.progressOutputRawLabel === b.progressOutputRawLabel
    && a.progressSeq === b.progressSeq
    && a.processPid === b.processPid
    && a.processGroupId === b.processGroupId
    && a.processOwnerToken === b.processOwnerToken
    && a.currentPageUrl === b.currentPageUrl
    && a.sessionTrustedHint === b.sessionTrustedHint
    && a.corrupted === b.corrupted
    && a.interrupted === b.interrupted
    && inputFingerprint(a.input) === inputFingerprint(b.input)
    && (a.result === b.result || JSON.stringify(a.result ?? null) === JSON.stringify(b.result ?? null))
    && a.approval === b.approval
    && a.memoryTiers === b.memoryTiers
    && a.confirmDiff === b.confirmDiff
    && a.shellSecurityHints === b.shellSecurityHints
    && a.executionIsolation === b.executionIsolation
    && a.scriptPathHint === b.scriptPathHint
    && a.autoApproveFallback === b.autoApproveFallback
    && a.dangerInfo === b.dangerInfo
    && a.mcp === b.mcp
}

export function areToolCallCardPropsEqual(prev: Props, next: Props): boolean {
  if (!sameToolRecord(prev.record, next.record)) return false
  return prev.focus === next.focus
    && prev.workDir === next.workDir
    && prev.messageId === next.messageId
    && prev.turnId === next.turnId
    && prev.sessionId === next.sessionId
    && prev.shellConfig === next.shellConfig
    && prev.sessionMetadata === next.sessionMetadata
    && prev.confirmationReady === next.confirmationReady
    && prev.onConfirm === next.onConfirm
    && prev.onCancel === next.onCancel
    && prev.onOpenFile === next.onOpenFile
    && prev.activeSearchTarget === next.activeSearchTarget
    && ((prev.displaySummary === next.displaySummary) || (
      prev.displaySummary !== undefined && next.displaySummary !== undefined
      && prev.displaySummary.hasDetails === next.displaySummary.hasDetails
      && prev.displaySummary.resultPreviewTruncated === next.displaySummary.resultPreviewTruncated
    ))
}

export function getMcpStatusTranslationKey(status: ToolCallRecord['status'], interrupted = false):
  | 'mcp.statusRunning'
  | 'mcp.statusSuccess'
  | 'mcp.statusRejected'
  | 'mcp.statusInterrupted'
  | 'mcp.statusAwaitingConfirm'
  | 'mcp.statusFailed' {
  if (status === 'calling' || status === 'executing') return 'mcp.statusRunning'
  if (status === 'confirming') return 'mcp.statusAwaitingConfirm'
  if (status === 'completed') return 'mcp.statusSuccess'
  if (status === 'rejected') return 'mcp.statusRejected'
  return interrupted ? 'mcp.statusInterrupted' : 'mcp.statusFailed'
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s
  return s.slice(0, max) + '\n…'
}

/** 浏览器列表行默认收起；确认态与执行中由 BrowserConfirmCard / 详情区展示 */
function isBrowserListRowCollapsed(record: ToolCallRecord): boolean {
  return record.toolName === 'browser' && record.status !== 'confirming' && record.status !== 'executing'
}

function shouldAutoExpandExecuting(record: ToolCallRecord): boolean {
  if (record.status !== 'executing') return false
  if (record.toolName === 'run_shell' || record.toolName === 'run_script') return true
  if (record.progressOutput?.trim() || record.progressOutputRaw?.trim()) return true
  return record.toolName === 'browser'
}

function defaultExpanded(record: ToolCallRecord): boolean {
  if (isFileWriteTool(record.toolName) && record.status === 'confirming') return true
  if (isBrowserListRowCollapsed(record)) return false
  if (shouldCollapseBrowserDetectRow(record)) return false
  if (record.status === 'failed' || record.status === 'rejected') return true
  if (isFileTool(record.toolName)) return false
  if (record.status === 'confirming') return true
  if (shouldAutoExpandExecuting(record)) return true
  if (record.status === 'completed') return false
  return false
}

export const ToolCallCard = memo(function ToolCallCard({
  record: sourceRecord,
  focus,
  workDir,
  messageId,
  turnId,
  displaySummary,
  confirmationReady,
  sessionId,
  shellConfig,
  sessionMetadata,
  toolCalls,
  onConfirm,
  onCancel,
  onOpenFile,
  activeSearchTarget = null
}: Props) {
  const { t } = useTypedTranslation('chat')
  const [loadedDetail, setLoadedDetail] = useState<ToolCallRecord | undefined>()
  // 详情是补充数据；只有它对应当前 source 快照时才允许参与展示。
  const [loadedForSource, setLoadedForSource] = useState<ToolCallRecord | undefined>()
  const record = loadedDetail && loadedForSource === sourceRecord
    ? { ...loadedDetail, ...sourceRecord, input: Object.keys(sourceRecord.input).length ? sourceRecord.input : loadedDetail.input, result: sourceRecord.result ?? loadedDetail.result }
    : sourceRecord
  const approvalPresentation = record.approval ? projectApprovalPresentation(record.approval) : undefined
  const approvalReasonLabel = approvalPresentation?.reasonCode === 'analysis-incomplete'
    ? t('confirm.reason.analysisIncomplete')
    : approvalPresentation?.reasonCode === 'target-changed'
      ? t('confirm.reason.targetChanged')
      : approvalPresentation?.reasonCode === 'policy-rule' && approvalPresentation.reasonRuleId
        ? t('confirm.reason.policyRule', { ruleId: approvalPresentation.reasonRuleId })
        : approvalPresentation?.reason
  const mcp = isMcpRecord(record)
  const currentLoadedDetail = loadedDetail && loadedForSource === sourceRecord ? loadedDetail : undefined
  const cardRef = useRef<HTMLDivElement>(null)
  // toolCalls 仅被终端 scrollback 回写回调使用、不参与渲染输出；memo 比较器忽略其引用,
  // 用 ref 保证回调拿到的是最新数组（每帧投影都会重建该数组）
  const toolCallsRef = useRef(toolCalls)
  toolCallsRef.current = toolCalls
  const [executingHint, setExecutingHint] = useState(false)
  const [mcpRequestExpanded, setMcpRequestExpanded] = useState(false)
  const [terminalFallbackPlain, setTerminalFallbackPlain] = useState(false)
  const scrollbackPatchedRef = useRef(false)
  const shellOutputMode = resolveEffectiveShellOutputMode(shellConfig, sessionMetadata)
  const scriptCode =
    record.toolName === 'run_script' && typeof record.input.code === 'string' ? record.input.code : ''
  const scriptTimeout =
    record.toolName === 'run_script' && typeof record.input.timeout === 'number' ? record.input.timeout : undefined
  const tuiNotice = resolveShellTuiNotice(record.result?.data)
  const isInteractiveTui = tuiNotice !== undefined
  const hasPlainProgress = Boolean(record.progressOutput?.trim())
  const hasRawProgress = Boolean(record.progressOutputRaw?.trim())
  const useTerminalUi =
    record.toolName === 'run_shell' &&
    shellOutputMode === 'terminal' &&
    !terminalFallbackPlain &&
    !isInteractiveTui
  const isPending = record.status === 'calling' || record.status === 'executing'
  const isFailed = record.status === 'failed' || record.status === 'rejected'
  const fileTool = isFileTool(record.toolName)
  const fileWriteTool = isFileWriteTool(record.toolName)
  const browserConfirming = record.toolName === 'browser' && record.status === 'confirming'
  const shellConfirming = record.toolName === 'run_shell' && record.status === 'confirming'
  const scriptConfirming = record.toolName === 'run_script' && record.status === 'confirming'
  const larkCliConfirming = record.toolName === 'run_lark_cli' && record.status === 'confirming'
  const writeConfirming = fileWriteTool && record.status === 'confirming'
  // 读取类工具（grep/read_file/list_directory/read_feishu_attachment）的敏感路径确认：
  // 此前无确认卡分支，桌面 lane 批准入口缺失（真机验证发现，评审二轮后追加修复）
  const readConfirming = READ_CONFIRM_TOOLS.has(record.toolName) && record.status === 'confirming'
  const shellResultData = useMemo(
    () => (record.toolName === 'run_shell' ? parseShellResultData(record.result?.data) : undefined),
    [record.toolName, record.result?.data]
  )
  const scriptResultData = useMemo(
    () => (record.toolName === 'run_script' ? parseShellResultData(record.result?.data) : undefined),
    [record.toolName, record.result?.data]
  )
  const shellHasFormattedOutput = record.toolName === 'run_shell' && hasShellOutput(shellResultData)
  const silentShellComplete =
    record.toolName === 'run_shell' &&
    record.status === 'completed' &&
    isShellSilentResult(record.result?.data)
  const pendingHasDetail =
    isPending &&
    (record.toolName === 'run_shell' ||
      (record.toolName !== 'browser' &&
        record.toolName !== 'browser_detect' &&
        record.toolName !== 'grep'))
  const hasDetail =
    !silentShellComplete &&
    (Boolean(displaySummary?.hasDetails) || Boolean(displaySummary?.resultPreviewTruncated) ||
      isFailed ||
      pendingHasDetail ||
      Boolean(record.result?.success && record.result.data !== undefined) ||
      Boolean(record.confirmDiff) ||
      Boolean(record.toolName === 'run_shell' && (record.progressOutput || record.progressOutputRaw)) ||
      Boolean(record.toolName === 'run_script' && scriptCode.trim()) ||
      (!fileTool && record.status === 'completed' && Object.keys(record.input).length > 0))

  const [expanded, setExpanded] = useState(() => defaultExpanded(record))
  const userExpandedBeforeSearchRef = useRef<boolean | null>(null)
  const searchReveal =
    Boolean(activeSearchTarget?.revealPath?.toolUseId) &&
    activeSearchTarget?.revealPath?.toolUseId === record.id
  const searchSection = searchReveal ? activeSearchTarget?.revealPath?.toolSection : undefined

  useEffect(() => {
    if (!expanded || !sessionId || !turnId || !messageId || sourceRecord.result || sourceRecord.status === 'confirming') return
    let alive = true
    const sourceAtRequest = sourceRecord
    const revision = `${sourceRecord.status}:${sourceRecord.completedAt ?? ''}:${sourceRecord.result ? 'result' : 'preview'}`
    void toolCallDetailsLoader.load({ sessionId, turnId, messageId, toolCallId: sourceRecord.id, revision }).then((detail) => {
      if (alive && detail) {
        setLoadedDetail(detail)
        setLoadedForSource(sourceAtRequest)
      }
    }).catch(() => {})
    return () => { alive = false }
  }, [expanded, messageId, sourceRecord, sourceRecord.result, sourceRecord.status, sessionId, turnId])

  useEffect(() => {
    if (searchReveal) {
      if (userExpandedBeforeSearchRef.current == null) {
        userExpandedBeforeSearchRef.current = expanded
      }
      setExpanded(true)
      return
    }
    if (userExpandedBeforeSearchRef.current != null) {
      setExpanded(userExpandedBeforeSearchRef.current)
      userExpandedBeforeSearchRef.current = null
    }
  }, [searchReveal]) // eslint-disable-line react-hooks/exhaustive-deps -- 仅搜索覆盖进出时恢复

  useEffect(() => {
    if (record.toolName !== 'run_shell' || record.status !== 'executing') {
      setExecutingHint(false)
      return
    }
    const t = window.setTimeout(() => setExecutingHint(true), 2000)
    return () => window.clearTimeout(t)
  }, [record.toolName, record.status])

  const handleTerminalBeforeDispose = useCallback(
    (scrollback: ShellTerminalScrollback | null) => {
      if (scrollbackPatchedRef.current || !scrollback || !messageId || !sessionId) return
      if (record.status === 'executing') return
      scrollbackPatchedRef.current = true
      patchShellTerminalScrollback({
        sessionId,
        messageId,
        toolUseId: record.id,
        toolCalls: toolCallsRef.current,
        scrollback
      })
    },
    [messageId, sessionId, record.id, record.status]
  )

  useEffect(() => {
    if (record.status === 'executing') scrollbackPatchedRef.current = false
  }, [record.status, record.id])

  useEffect(() => {
    if (focus && cardRef.current) {
      scrollIntoViewWithMotionPreference(cardRef.current, { block: 'nearest', behavior: 'smooth' })
      setExpanded(true)
    }
  }, [focus])

  useEffect(() => {
    // 搜索定位是一次明确的用户意图，不能被下面按工具状态的自动收起规则覆盖。
    if (focus) return
    if (fileWriteTool) {
      if (record.status === 'confirming') {
        setExpanded((prev) => (prev ? prev : true))
        return
      }
      if (record.status === 'completed' || record.status === 'executing') {
        setExpanded((prev) => (prev ? false : prev))
        return
      }
      if (isFailed) {
        setExpanded((prev) => (prev ? prev : true))
      }
      return
    }
    if (fileTool && record.status === 'completed') {
      setExpanded((prev) => (prev ? false : prev))
      return
    }
    if (isBrowserListRowCollapsed(record)) {
      setExpanded((prev) => (prev ? false : prev))
      return
    }
    if (shouldCollapseBrowserDetectRow(record)) {
      setExpanded((prev) => (prev ? false : prev))
      return
    }
    if (record.status === 'confirming' || isFailed) {
      setExpanded((prev) => (prev ? prev : true))
      return
    }
    if (shouldAutoExpandExecuting(record)) {
      setExpanded((prev) => (prev ? prev : true))
    }
  }, [focus, fileTool, fileWriteTool, isFailed, record.status, record.toolName, record.progressOutput, record.progressOutputRaw])

  const showDetail =
    (expanded ||
      searchReveal ||
      writeConfirming ||
      browserConfirming ||
      shellConfirming ||
      scriptConfirming ||
      larkCliConfirming) &&
    hasDetail

  const mcpDisplay = useMemo(
    () => record.result?.displayData ?? ((showDetail || activeSearchTarget) ? getMcpDisplay(record) : undefined),
    [record.result, showDetail, activeSearchTarget]
  )

  const label = useMemo(() => {
    const silent = shellToolCompletedLabel(record, t)
    if (silent) return silent
    if (record.toolName === 'browser') return formatBrowserToolLabel(record.input)
    return formatToolLabel(record.toolName, record.input, t, record.mcp)
  }, [record, t])
  const labelTitle = useMemo(() => {
    if (record.toolName === 'browser') return formatBrowserToolLabelTitle(record.input)
    return formatToolLabelTitle(record.toolName, record.input, t, record.mcp)
  }, [record.toolName, record.input, record.mcp, t])
  const durationPhases = mcp && showDetail
    ? getToolDurationPhases({ startedAt: record.startedAt, confirmedAt: record.confirmedAt, completedAt: record.completedAt })
    : {}

  const paramPreview = useMemo(() => {
    if (!showDetail) return ''
    if (record.toolName === 'run_shell' && typeof record.input.command === 'string') return record.input.command
    try {
      // toolkit.call 详情展开与确认卡同口径：凭据类入参只出存在性布尔（v2 评审 R1）
      const isToolkit = record.toolName === 'toolkit.call' || record.toolName === 'toolkit_call'
      const input = isToolkit ? sanitizeCapabilityParamsForDisplay(record.input) : record.input
      return JSON.stringify(input, null, 2)
    } catch {
      return String(record.input)
    }
  }, [showDetail, record.input])

  const resultStr = useMemo(() => {
    const result = currentLoadedDetail?.result ?? record.result
    if (!showDetail || !result) return ''
    if (mcp && mcpDisplay) return ''
    if (record.toolName === 'run_shell' && (shellHasFormattedOutput || isShellSilentResult(result.data))) {
      return ''
    }
    if (record.toolName === 'run_script') return ''
    if (result.executionOutcome === 'unknown-after-dispatch') return t('tool.unknownAfterDispatch')
    if (result.success) {
      if (result.data === undefined) return ''
      return typeof result.data === 'string' ? result.data : JSON.stringify(result.data, null, 2)
    }
    return formatUserFacingError(result.error ?? '')
  }, [showDetail, currentLoadedDetail?.result, record.result, record.toolName, shellHasFormattedOutput])

  const labelFragmentId =
    messageId != null ? buildFragmentId(messageId, { kind: 'tool-label', toolUseId: record.id }) : undefined
  const inputFragmentId =
    messageId != null ? buildFragmentId(messageId, { kind: 'tool-input', toolUseId: record.id }) : undefined
  const resultFragmentId =
    messageId != null ? buildFragmentId(messageId, { kind: 'tool-result', toolUseId: record.id }) : undefined

  const showSearchInput =
    searchReveal && (searchSection === 'input' || searchSection == null) && Boolean(paramPreview)
  const showSearchResult =
    searchReveal && (searchSection === 'result' || searchSection == null) && Boolean(resultStr)
  const searchInputOwnsFragment = activeSearchTarget?.fragmentId === inputFragmentId
  const searchResultOwnsFragment = activeSearchTarget?.fragmentId === resultFragmentId
  const renderFullSearchInput = searchInputOwnsFragment && (activeSearchTarget?.end ?? 0) > 4000
  const renderFullSearchResult = searchResultOwnsFragment && (activeSearchTarget?.end ?? 0) > 4000
  const displayedResultText = searchResultOwnsFragment ? activeSearchTarget?.searchableText ?? resultStr : resultStr

  const toggleExpanded = () => {
    if (!hasDetail || writeConfirming) return
    setExpanded((v) => !v)
  }

  const writeSucceeded = fileWriteTool && record.status === 'completed' && record.result?.success
  const showShellLiveTerminal =
    record.toolName === 'run_shell' &&
    record.status === 'executing' &&
    useTerminalUi &&
    (hasRawProgress || !hasPlainProgress)
  const showShellLivePlain =
    record.toolName === 'run_shell' &&
    record.status === 'executing' &&
    hasPlainProgress &&
    !showShellLiveTerminal
  const keepLiveTerminalMounted = showShellLiveTerminal
  const showShellCompletedOutput =
    record.toolName === 'run_shell' &&
    (record.status === 'completed' || record.status === 'failed') &&
    (shellHasFormattedOutput || hasTerminalScrollback(shellResultData))
  const showShellCompletedTerminal =
    showShellCompletedOutput && useTerminalUi && hasTerminalScrollback(shellResultData) && !searchResultOwnsFragment
  const showShellCompletedPlain =
    showShellCompletedOutput && (!useTerminalUi || !hasTerminalScrollback(shellResultData) || searchResultOwnsFragment)
  const showScriptCode = record.toolName === 'run_script' && Boolean(scriptCode.trim())
  const showScriptLiveOutput =
    record.toolName === 'run_script' && record.status === 'executing' && Boolean(record.progressOutput?.trim())
  const showScriptCompletedOutput =
    record.toolName === 'run_script' &&
    (record.status === 'completed' || record.status === 'failed') &&
    hasShellOutput(scriptResultData)
  const showGenericFailureMessage =
    (record.status === 'failed' || record.status === 'rejected') &&
    !(record.toolName === 'run_shell' && showShellCompletedOutput) &&
    !(record.toolName === 'run_script' && showScriptCompletedOutput)
  const earlySearchFragmentId =
    activeSearchTarget && [labelFragmentId, inputFragmentId, resultFragmentId].includes(activeSearchTarget.fragmentId)
      ? activeSearchTarget.fragmentId
      : undefined
  const earlySearchText = earlySearchFragmentId ? activeSearchTarget?.searchableText : undefined

  const mcpConfirming = Boolean(mcp && record.status === 'confirming')
  // toolkit 网关确认卡：事件名为 compat 名（toolkit_call），双口径匹配
  const toolkitConfirming =
    (record.toolName === 'toolkit.call' || record.toolName === 'toolkit_call') && record.status === 'confirming'

  // §8.5：回退原因 banner 提升到确认态统一层级——autoApproveFallback 是通用字段，
  // 七类确认卡片均显示（此前只有文件类卡片渲染它，回退对非文件类工具会丢失「为什么要我确认」）
  const fallbackBannerNode = record.autoApproveFallback ? (
    <div className="write-confirm-card__fallback-banner" role="status">
      {t('fileAutoApprove.fallbackBanner', { reason: record.autoApproveFallback.reason })}
    </div>
  ) : null

  // H1：审批 Agent 裁决路径（AgentChannel 无 waiter）——渲染只读「自动审批中」卡，
  // 不出交互按钮与信任选项；无 pending 的信任写入已在 IPC 层拒绝（纵深防御第二层）
  if (record.status === 'confirming' && record.autoAnswerer) {
    return (
      <div ref={cardRef} className={focus ? 'tool-row--focus' : undefined}>
        <div className="sa-chat-inset-code sa-auto-answering-status" role="status">
          {t('confirm.autoAnswering')}
        </div>
        {earlySearchText ? <pre className="sa-chat-inset-code sa-search-reveal-source" data-search-fragment-id={earlySearchFragmentId}>{earlySearchText}</pre> : null}
      </div>
    )
  }

  if (record.status === 'confirming' && record.remoteConfirmation) {
    return (
      <div ref={cardRef} className={focus ? 'tool-row--focus' : undefined}>
        <div className="sa-chat-inset-code sa-auto-answering-status" role="status">
          {t(record.remoteConfirmation === 'wechat' ? 'confirm.remoteWaitingWechat' : 'confirm.remoteWaitingFeishu')}
        </div>
        {earlySearchText ? <pre className="sa-chat-inset-code sa-search-reveal-source" data-search-fragment-id={earlySearchFragmentId}>{earlySearchText}</pre> : null}
      </div>
    )
  }

  if (mcpConfirming && onConfirm && confirmationReady !== false) {
    return (
      <div ref={cardRef} className={focus ? 'tool-row--focus' : undefined}>
        {fallbackBannerNode}
        <McpConfirmCard record={record} onConfirm={onConfirm} sessionId={sessionId} />
        {earlySearchText ? <pre className="sa-chat-inset-code sa-search-reveal-source" data-search-fragment-id={earlySearchFragmentId}>{earlySearchText}</pre> : null}
      </div>
    )
  }

  if (toolkitConfirming && onConfirm && confirmationReady !== false) {
    return (
      <div ref={cardRef} className={focus ? 'tool-row--focus' : undefined}>
        {fallbackBannerNode}
        <ToolkitConfirmCard record={record} onConfirm={onConfirm} />
        {earlySearchText ? <pre className="sa-chat-inset-code sa-search-reveal-source" data-search-fragment-id={earlySearchFragmentId}>{earlySearchText}</pre> : null}
      </div>
    )
  }

  if (writeConfirming && onConfirm && confirmationReady !== false) {
    return (
      <div ref={cardRef} className={focus ? 'tool-row--focus' : undefined}>
        {fallbackBannerNode}
        <WriteConfirmCard record={record} onConfirm={onConfirm} />
        {earlySearchText ? <pre className="sa-chat-inset-code sa-search-reveal-source" data-search-fragment-id={earlySearchFragmentId}>{earlySearchText}</pre> : null}
      </div>
    )
  }

  if (readConfirming && onConfirm && confirmationReady !== false) {
    return (
      <div ref={cardRef} className={focus ? 'tool-row--focus' : undefined}>
        {fallbackBannerNode}
        <ReadConfirmCard record={record} onConfirm={onConfirm} />
        {earlySearchText ? <pre className="sa-chat-inset-code sa-search-reveal-source" data-search-fragment-id={earlySearchFragmentId}>{earlySearchText}</pre> : null}
      </div>
    )
  }

  if (browserConfirming && onConfirm && confirmationReady !== false) {
    return (
      <div ref={cardRef} className={focus ? 'tool-row--focus' : undefined}>
        {fallbackBannerNode}
        <BrowserConfirmCard record={record} onConfirm={onConfirm} />
        {earlySearchText ? <pre className="sa-chat-inset-code sa-search-reveal-source" data-search-fragment-id={earlySearchFragmentId}>{earlySearchText}</pre> : null}
      </div>
    )
  }

  if (shellConfirming && onConfirm && confirmationReady !== false) {
    return (
      <div ref={cardRef} className={focus ? 'tool-row--focus' : undefined}>
        {fallbackBannerNode}
        <ShellConfirmCard record={record} workDir={workDir} onConfirm={onConfirm} />
        {earlySearchText ? <pre className="sa-chat-inset-code sa-search-reveal-source" data-search-fragment-id={earlySearchFragmentId}>{earlySearchText}</pre> : null}
      </div>
    )
  }

  if (scriptConfirming && onConfirm && confirmationReady !== false) {
    return (
      <div ref={cardRef} className={focus ? 'tool-row--focus' : undefined}>
        {fallbackBannerNode}
        <ScriptConfirmCard record={record} onConfirm={onConfirm} reasonLabel={approvalReasonLabel} />
        {earlySearchText ? <pre className="sa-chat-inset-code sa-search-reveal-source" data-search-fragment-id={earlySearchFragmentId}>{earlySearchText}</pre> : null}
      </div>
    )
  }

  if (larkCliConfirming && onConfirm && confirmationReady !== false) {
    return (
      <div ref={cardRef} className={focus ? 'tool-row--focus' : undefined}>
        {fallbackBannerNode}
        <LarkCliConfirmCard record={record} onConfirm={onConfirm} />
        {earlySearchText ? <pre className="sa-chat-inset-code sa-search-reveal-source" data-search-fragment-id={earlySearchFragmentId}>{earlySearchText}</pre> : null}
      </div>
    )
  }

  // 通用兜底：任何 confirming 工具都有批准入口（strict/custom 套餐可对任意工具设 ask，
  // 白名单枚举制的结构性补位——toolkit.find/tool_search/管理类工具等无专用卡也不挂起）。
  // 与远端 93d133a5 的内联实现收敛为一处：参数脱敏在 GenericConfirmCard 内部完成。
  if (record.status === 'confirming' && onConfirm && confirmationReady !== false) {
    return (
      <div ref={cardRef} className={focus ? 'tool-row--focus' : undefined}>
        {fallbackBannerNode}
        <GenericConfirmCard record={record} onConfirm={onConfirm} />
        {earlySearchText ? <pre className="sa-chat-inset-code sa-search-reveal-source" data-search-fragment-id={earlySearchFragmentId}>{earlySearchText}</pre> : null}
      </div>
    )
  }

  if (record.toolName === 'browser' && record.result?.dependencyRecovery) {
    return (
      <div ref={cardRef} className={focus ? 'tool-row--focus' : undefined}>
        <BrowserDependencyGuideCard
          dependencyRecovery={record.result.dependencyRecovery}
          actionLabel={label}
        />
        {earlySearchText ? <pre className="sa-chat-inset-code sa-search-reveal-source" data-search-fragment-id={earlySearchFragmentId}>{earlySearchText}</pre> : null}
      </div>
    )
  }

  if (writeSucceeded) {
    return (
      <div ref={cardRef} className={focus ? 'tool-row--focus' : undefined}>
        <WriteSuccessCard record={record} onView={onOpenFile} />
        {earlySearchText ? <pre className="sa-chat-inset-code sa-search-reveal-source" data-search-fragment-id={earlySearchFragmentId}>{earlySearchText}</pre> : null}
      </div>
    )
  }

  return (
    <div
      ref={cardRef}
      className={[
        'tool-row',
        isPending ? 'tool-row--pending' : '',
        isFailed ? 'tool-row--failed' : '',
        record.interrupted ? 'tool-row--interrupted' : '',
        hasDetail ? 'tool-row--clickable' : '',
        showDetail ? 'tool-row--expanded' : ''
      ]
        .filter(Boolean)
        .join(' ')}
      data-approval-status={approvalPresentation?.presentation}
    >
      <div
        className="tool-row__main"
        onClick={toggleExpanded}
        role={hasDetail ? 'button' : undefined}
        tabIndex={hasDetail ? 0 : undefined}
        aria-expanded={hasDetail ? showDetail : undefined}
        onKeyDown={(e) => {
          if (!hasDetail) return
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            toggleExpanded()
          }
        }}
      >
        <ToolRowIcon toolName={record.toolName} pending={isPending} />
        <span
          className="tool-row__label"
          title={labelTitle ?? label}
          data-search-fragment-id={labelFragmentId}
        >
          {label}
        </span>
        {!mcp && record.interrupted ? (
          <span className="tool-row__status tool-row__status--interrupted">{t('tool.interrupted')}</span>
        ) : null}
        {mcp ? (
          <span className={`tool-row__status tool-row__status--${record.status}`} data-testid="mcp-status">
            {t(getMcpStatusTranslationKey(record.status, record.interrupted))}
          </span>
        ) : null}
        {approvalPresentation ? (
          <span className={`tool-row__status tool-row__status--approval-${approvalPresentation.presentation}`}>
            {approvalPresentation.presentation === 'denied' ? t('tool.rejected') :
              approvalPresentation.presentation === 'incomplete' ? t('tool.failed') :
                approvalPresentation.presentation === 'approved' ? t('tool.completed') : t('tool.pending')}
          </span>
        ) : null}
        {mcp && record.duration !== undefined && record.status !== 'rejected' ? (
          <span className="tool-row__duration" data-testid="tool-duration">{formatToolDuration(record.duration)}</span>
        ) : null}
        {mcp && (record.status === 'calling' || record.status === 'executing') && record.startedAt !== undefined ? (
          <McpElapsed startedAt={record.startedAt} />
        ) : null}
        {hasDetail ? (
          <ChevronRight size={12} strokeWidth={2} className="tool-row__chevron" aria-hidden />
        ) : null}
      </div>

      {(hasDetail || keepLiveTerminalMounted) ? (
        <div
          className={[
            'tool-row-detail',
            showDetail ? 'tool-row-detail--open' : 'tool-row-detail--collapsed'
          ].join(' ')}
          aria-hidden={!showDetail}
        >
          <div className="tool-row-detail__inner">
          {approvalReasonLabel ? <div className="tool-row-detail__message">{approvalReasonLabel}</div> : null}
          {mcp && showDetail && Object.keys(record.input).length > 0 ? (
            <div className="tool-row-request">
              <div className="tool-row-request__heading">{t('mcp.request')}</div>
              <pre className="sa-chat-inset-code sa-command-inset" data-search-fragment-id={inputFragmentId}>
                {searchInputOwnsFragment || mcpRequestExpanded ? paramPreview : truncate(paramPreview, 1600)}
              </pre>
              {paramPreview.length > 1600 ? <Button size="small" type="text" className="tool-row-detail__action" onClick={() => setMcpRequestExpanded((value) => !value)}>{mcpRequestExpanded ? t('mcp.collapseRequest') : t('mcp.expandRequest')}</Button> : null}
            </div>
          ) : null}
          {mcp && showDetail && durationPhases.totalMs !== undefined ? (
            <div className="tool-row-detail__message tool-row__duration-phases">
              {durationPhases.waitingMs !== undefined ? `${t('mcp.waitingConfirm', { value: formatToolDuration(durationPhases.waitingMs) })} · ` : ''}
              {t('mcp.execution', { value: formatToolDuration(durationPhases.executionMs ?? 0) })} · {t('mcp.total', { value: formatToolDuration(durationPhases.totalMs) })}
            </div>
          ) : null}
          {showShellLiveTerminal ? (
            <ShellTerminalView
              progressOutputRaw={record.progressOutputRaw}
              outputEncodingLabel={record.progressOutputRawLabel}
              visible={showDetail}
              onBeforeDispose={handleTerminalBeforeDispose}
              onInitFailed={() => setTerminalFallbackPlain(true)}
            />
          ) : null}

          {showShellLivePlain ? <ShellOutputView content={record.progressOutput} isLive /> : null}

          {record.status === 'executing' &&
          record.toolName === 'run_shell' &&
          !showShellLiveTerminal &&
          !showShellLivePlain &&
          !isInteractiveTui &&
          executingHint ? (
            <span className="tool-row-detail__message">{t('tool.pending')}</span>
          ) : null}

          {record.toolName === 'run_shell' ? <ShellTuiFallbackHint workDir={workDir} resultData={record.result?.data} /> : null}

          {record.status === 'executing' &&
          onCancel &&
          record.toolName !== 'browser' &&
          record.toolName !== 'browser_detect' &&
          record.toolName !== 'grep' &&
          record.toolName !== 'run_shell' ? (
            <Button danger size="small" type="text" className="tool-row-detail__action" onClick={onCancel}>
              {t('tool.cancel')}
            </Button>
          ) : null}

          {showGenericFailureMessage ? (
            <span className="tool-row-detail__message">
              {record.result?.executionOutcome === 'unknown-after-dispatch'
                ? <>{t('tool.unknownAfterDispatch')}{record.result.executionErrorCode ? ` (${record.result.executionErrorCode})` : ''}</>
                : record.interrupted ? t('tool.interrupted')
                  : record.result?.userMessage ?? record.result?.error ?? (record.status === 'rejected' ? t('tool.rejected') : t('tool.failed'))}
            </span>
          ) : null}
          {mcp && record.status === 'failed' ? (
            <Button size="small" type="link" className="tool-row-detail__action" onClick={() => window.dispatchEvent(new CustomEvent('sa-open-settings', { detail: { tab: 'tools', toolsSubTab: 'mcp' } }))}>
              {t('mcp.openSettings')}
            </Button>
          ) : null}

          {showShellCompletedTerminal && shellResultData ? (
            <div data-search-fragment-id={resultFragmentId}>
              <ShellScrollbackView
                scrollback={shellResultData.terminalScrollback}
                stdout={shellResultData.stdout ?? shellResultData.terminalScrollback?.plainText ?? shellResultData.terminalScrollback?.ansiText}
                stderr={shellResultData.stderr}
                exitCode={shellResultData.exitCode}
                truncated={shellResultData.truncated}
                artifactId={shellResultData.artifactId}
                persistedOutputPath={shellResultData.persistedOutputPath}
                outputTrust={shellResultData.outputTrust}
                expanded={expanded}
              />
            </div>
          ) : null}

          {showShellCompletedPlain && shellResultData ? (
            <div data-search-fragment-id={resultFragmentId}>
              <ShellOutputView
                stdout={shellResultData.stdout ?? shellResultData.terminalScrollback?.plainText ?? shellResultData.terminalScrollback?.ansiText}
                stderr={shellResultData.stderr}
                exitCode={shellResultData.exitCode}
                truncated={shellResultData.truncated}
                artifactId={shellResultData.artifactId}
                persistedOutputPath={shellResultData.persistedOutputPath}
                outputTrust={shellResultData.outputTrust}
              />
            </div>
          ) : null}

          {showScriptCode ? (
            <div className="tool-code-preview tool-row-detail__script-code">
              <ScriptCodePreview code={scriptCode} />
              {scriptTimeout !== undefined ? <ScriptTimeoutMeta timeout={scriptTimeout} /> : null}
            </div>
          ) : null}

          {showScriptLiveOutput ? <ShellOutputView content={record.progressOutput} isLive /> : null}

          {showScriptCompletedOutput && scriptResultData ? (
            <div data-search-fragment-id={resultFragmentId}>
              <ShellOutputView
                stdout={scriptResultData.stdout}
                stderr={scriptResultData.stderr}
                exitCode={scriptResultData.exitCode}
              />
            </div>
          ) : null}

          {record.status === 'completed' && resultStr ? (
            <pre
              className="sa-chat-inset-code sa-command-inset"
              data-search-fragment-id={resultFragmentId}
            >
              {renderFullSearchResult ? displayedResultText : truncate(displayedResultText, 4000)}
            </pre>
          ) : null}

          {mcp && showDetail && record.status === 'completed' && mcpDisplay ? (
            <McpToolResultView display={mcpDisplay} fragmentId={resultFragmentId} messageId={messageId} toolUseId={record.id} activeSearchTarget={searchResultOwnsFragment ? activeSearchTarget : null} />
          ) : null}

          {showSearchResult && !(record.status === 'completed' && resultStr) ? (
            <pre
              className="sa-chat-inset-code sa-command-inset"
              data-search-fragment-id={resultFragmentId}
            >
              {renderFullSearchResult ? displayedResultText : truncate(displayedResultText, 4000)}
            </pre>
          ) : null}

          {!mcp && record.toolName !== 'run_shell' && ((showDetail && Object.keys(record.input).length > 0 &&
            (record.status !== 'completed' || (!resultStr && !fileTool && !showShellCompletedOutput && record.toolName !== 'run_script'))) ||
          showSearchInput) ? (
            <pre
              className="sa-chat-inset-code sa-command-inset"
              data-search-fragment-id={inputFragmentId}
            >
              {renderFullSearchInput ? paramPreview : truncate(paramPreview, 4000)}
            </pre>
          ) : null}
          </div>
        </div>
      ) : null}
    </div>
  )
}, areToolCallCardPropsEqual)
