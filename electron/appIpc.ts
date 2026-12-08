// Phase 2 拆分后:本文件仅保留 IPC 组合器与 IpcContext 类型(driver-authority-refactor Phase 2)。
// 各领域 handler 见 electron/ipc/ 下按域文件;通道名与行为不变(纯移动)。
import type { IpcMain } from 'electron'
import { AppDatabase } from './database'
import { BrowserDetectContext } from './browser/browserDependencyDetect'
import { ClaudeTurnExecution } from './claudeStreamHandlers'
import { SessionBackupLifecycle } from './sessionBackupLifecycle'
import { TurnRuntime } from './turnRuntime'
import { WorkDirManager } from './workDirManager'
import { registerAgentIpc } from './ipc/agentProtocolIpc'
import { registerConfigIpc } from './ipc/configIpc'
import { registerDesktopIpc } from './ipc/desktopIpc'
import { registerFileIpc } from './ipc/fileIpc'
import { registerMcpIpcHandlers } from './mcp/mcpIpc'
import { registerSearchIpc } from './ipc/searchIpc'
import { registerSecurityIpc } from './ipc/securityIpc'
import { registerSessionIpc } from './ipc/sessionIpc'
import { registerStorageMaintenanceIpc } from './ipc/storageMaintenanceIpc'
import { registerPolicyIpc } from './ipc/policyIpc'
import { makePushExposureToolsChanged } from './ipc/ipcShared'
import { StorageProfileCoordinator } from './storageProfile/storageProfileCoordinator'
import { runStorageProfileWorker } from './storageProfile/storageProfileWorkerClient'
import type { SessionStorage } from './sessionStorage/host/ports'
import { createSecuritySettingsStorage } from './confirmation/securitySettingsStorage'
import type { OutboundDrainWakeReason } from './outbound/drainWake'

// 兼容 re-export:既有外部消费方(butler/main/llmSystemPrompt)从本文件导入
export { readAppLocale } from './ipc/ipcShared'

export type AppIpcContext = {
  db: AppDatabase
  storageProfileCoordinator?: StorageProfileCoordinator
  /** Bound session capabilities created once at this composition root. */
  sessionStorage: SessionStorage
  /** Security policy/cache persistence adapter bound at this composition root. */
  securitySettingsStorage?: ReturnType<typeof createSecuritySettingsStorage>
  backup: SessionBackupLifecycle
  workDirManager: WorkDirManager
  getWorkDir: () => string
  setWorkDir: (dir: string) => void
  getUserDataPath: () => string
  getApiKey: () => Promise<string | null>
  setApiKey: (value: string) => Promise<void>
  getBrowserDetectContext: () => BrowserDetectContext
  floatingNotificationManager?: import('./floatingNotificationManager').FloatingNotificationManager
  turnRuntime: TurnRuntime
  /** Wake the durable source-truth spill collection queue after its owning session is deleted. */
  wakeSourceTruthSpillGc?: () => void
  executeTurn?: ClaudeTurnExecution
  /** Internal composition hook used by the durable trigger dispatcher after ordinary turn preparation is installed. */
  publishRuntimeTriggerReceiverStarter?: (starter: (input: import('./triggers/receiverStarter').RuntimeTriggerReceiverStartInput) => Promise<'started' | 'busy' | 'unavailable'>) => void
  /** Internal composition hook: publish the single desktop drainer to host capabilities after it is created. */
  publishDesktopDrainRequester?: (requester: (sessionId: string, reason?: OutboundDrainWakeReason) => void | Promise<void>) => void
  /** Host policy/authorization resolver for the dedicated agent-session queue claim path. */
  agentSessionExecutionAuthorization?: import('./capabilities/agentSessionExecutionAuthorization').AgentSessionExecutionAuthorizationPort
  /** P0 托盘常驻前提：管家定时任务依赖「关窗进程存活」，设置页据此提示。 */
  isTrayEnabled?: () => boolean
}

/**
 * 组合器:按域注册全部 IPC handler。保留既有导出名以兼容装配方与测试。
 */
export function registerAppIpcHandlers(ipcMain: IpcMain, ctx: AppIpcContext): StorageProfileCoordinator {
  const storageProfileCoordinator = ctx.storageProfileCoordinator ?? new StorageProfileCoordinator({
    run: (request, options) => runStorageProfileWorker(request, { signal: options.signal })
  })
  const context = { ...ctx, storageProfileCoordinator,
    sessionStorage: ctx.sessionStorage,
    securitySettingsStorage: ctx.securitySettingsStorage ?? createSecuritySettingsStorage(ctx.db) }
  registerDesktopIpc(ipcMain, context)
  registerAgentIpc(ipcMain, context)
  registerSessionIpc(ipcMain, context)
  registerStorageMaintenanceIpc(ipcMain, context)
  registerFileIpc(ipcMain, context)
  registerSearchIpc(ipcMain, context)
  registerConfigIpc(ipcMain, context)
  const pushExposureToolsChanged = makePushExposureToolsChanged(context)
  registerPolicyIpc(ipcMain, context.db, {
    onPolicyChanged: (lane) => pushExposureToolsChanged(lane)
  })
  registerSecurityIpc(ipcMain, context)
  registerMcpIpcHandlers(ipcMain, context)
  return storageProfileCoordinator
}
