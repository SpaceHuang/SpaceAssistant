# 安全审核去沙箱代偿与精简架构执行计划

> **文档类型**：执行计划（任务拆解、唯一依赖 DAG、门禁与进度追踪；不变量、契约与验收真源在主方案，本文只引用 ID、不重写规格）
> **关联技术方案（真源）**：[`security-review-sandbox-decompensation-plan.md`](./security-review-sandbox-decompensation-plan.md)（决策 `D-1`～`D-5` 及界面归属卡 A/B 均已批准采用方案甲，2026-11-29）
> **核对基线**：`main` `95226f19`（`95226f1970a4698c00972f2aa5c836d1940e424e`，2026-11-18）
> **状态标记规范**：`- [ ]` 未开始｜`- [～]` 进行中（统一用全角 `～`）｜`- [x]` 完成（须附产物与验证证据）

---

## 第 0 层：执行概览与验收边界【人必读】

### 一句话
把已经定稿的「去掉无沙箱代偿、保留业务审核、预留三方沙箱接口」方案拆成五个可独立交付、可独立回退的实施阶段，每阶段收尾提交一次，确保改动随时可控、随时可回退。

### 只有 3 分钟的话
- **当前无新增待拍板事项**：全部五条产品决策及两处既有界面微调已在技术方案里由你批准，本计划可直接开工。
- **执行节奏**：按五个阶段顺序推进（先修现有缺陷与清死代码 → 再卸掉脚本与命令行深度解析器及语法树安装包 → 再取消子进程目录锁并压扁内部凭证 → 再拆分巨型文件、落地界面微调与合并异步审批数据库表 → 最后接出三方沙箱替换接口）。
- **本机能验什么 vs 哪些需要真机或真实渠道复验**（先对齐边界，避免收尾扯皮）：
  - **当前开发机可完全验收（作为开发完成门槛）**：全部自动化单元测试与边界回归、并发与随机序列压力测试、本地数据库迁移与回退演练、文案完整性检查、完整桌面端构建以及确认安装包不再夹带旧语法树文件。
  - **依赖外部环境的验收项（归入发布前复验，不阻断代码交付）**：在真实微信与飞书账号上端到端收发引用审批回复、在另一套操作系统上的正式安装包验证、以及上线后对自动审核助手审脚本的真实回退率观测。

### 不需要你决定（Agent 负责）
- 每个任务内部的具体代码拆分、定向测试选取、增量编译校验、提交切分（文档与代码严格分开提交）以及执行偏差记录，均由执行者在完成判据约束下自主推进。

---

## 第 1 层：阶段边界与执行约束【人机共读】

### 1.1 环境准备与基线就绪判据
在启动 `S0-01` 前，执行者必须确认本机满足：
1. Node / npm 依赖完整（`node_modules` 存在，可执行 `npm exec vitest -- --version`）；
2. 当前工作区干净（`git status --short` 仅含预期文档变更或已独立提交）；
3. `S0-01` 首步记录基线失败分流（针对主方案 `U-04` 提及的历史全量失败项，区分环境故障与既有失败，避免与本轮回归混淆）。

### 1.2 五阶段边界总览（单向引用主方案 `Stage 0`～`Stage 4`）

| 阶段 | 输入 | 核心产出 | 允许改动范围 | 本阶段移除的兼容 / 代偿代码 | 失败回退实体 |
|---|---|---|---|---|---|
| **Stage 0**（基线清理） | `main` `95226f19` + 干净工作区 | 4 处在线缺陷修复、~1,500–1,800 行纯死代码清除、测试脚本迁出主进程编译目录（原 `docs/develop/` 根目录 21 份文档已在 `95226f19` 归置） | `electron/confirmation/`、`electron/writeSafety/`、`electron/toolWriteConflict.ts`、`electron/tools/`（旧 coordinator 4 文件）、`electron/ipc/`、`src/shared/policy/imChannelContract.ts`、`src/renderer/`（5 孤儿文件） | `electron/writeSafety/*`、`toolWriteConflict.ts`、旧 coordinator 4 文件、`safetyRecheck.ts`、`imChannelContract.ts`、`decisionCache.ts`、`deferredApprovalCachePolicy.ts`、`confirmCardPayload.ts`、`shellConfirmationAdapter.ts`、`confirmationAuthorizationRegistry.ts`、前端 5 孤儿文件、3 个误入生产目录的测试/基准文件 | 独立 Git 提交集合，零持久化改动，可直接 `git revert` |
| **Stage 1**（卸脚本/Shell 静态代偿） | Stage 0 关闭证据 `G0` | `ApprovalScriptSourceClue`（≤8KB 围栏透传 + 超长直转人工）、`shellQuickClassifier.ts`、精简版 `defaultRules` / `imPolicyBehavior`、摘除全部 `tree-sitter` WASM 与 `after-pack` 校验 | `electron/shell/`、`electron/confirmation/`（`toolCallGate`、`agentChannel`、`approvalAgent`、`extractors/script*`、`extractors/commandSequence*`、`extractors/shellEffect*`）、`src/shared/policy/`、`src/shared/confirmation/types.ts`、`package.json`、`resources/tree-sitter/`、`scripts/` | `scriptContentSecurity.ts`、`scriptParserService.ts`、`scriptIr/*`、`scriptPathFacts.ts`、`scriptAnalysisExtractor.ts`、`analyzeShellCommand.ts`、`bashCommandFacts.ts`、`bashSecurityRules.ts`、`powershellCommandFacts.ts`、`psSecurityRules.ts`、`shellAnalyzer.ts`、`shellCommandParser.ts`、`shellPathAnalysis.ts`、`shellPermissions.ts`、`shellSecurity.ts`、`shellSecurityHelpers.ts`、`shellSensitivePaths.ts`、`commandSequenceExtractor.ts`、`shellEffectFacts.ts`、`web-tree-sitter` 及 3 个 WASM 包与 golden 夹具 | 独立 Git 提交集合，零 DB schema 改动，可直接 `git revert` |
| **Stage 2**（退子进程目录锁 + 单层 Permit） | Stage 1 关闭证据 `G1` | 统一 `pathSecurity.ts` + `safeAtomicWrite.ts` 读写边界、SDK 单层原子 `executionPermit.ts`、同步更新 `systemInvariantRegistry.ts` | `electron/pathSecurity.ts`、`electron/safeAtomicWrite.ts`、`electron/tools/builtinExecutors.ts`、`electron/tools/*RegisteredTools.ts`、`electron/confirmation/`（read/write permit & directoryHandle & extractors）、`packages/agent-sdk/src/`、`src/shared/confirmation/`、`src/shared/security/` | `directoryHandleReader.ts`、`directoryHandleWriter.ts`、`readConfirmationRegistry.ts`、`readConfirmationFlow.ts`、`readExecutionBoundary.ts`、`readExecutionPermit.ts`、`readPermitExecutor.ts`、`writeExecutionPermit.ts`、`writePermitExecutor.ts`、`readPathFacts.ts`、`writePathFacts.ts`、`pathClassifier.ts`、`readRegisteredTools.ts`、`writeFileRegisteredTools.ts`、`readPolicyV1.ts`、`executionAuthorizationCheck.ts`、`safetyPermit.ts` + `executionAdmission.ts`（合并替换）、SDK 未投产 `ApprovalFactStore` 与内存 `ConfirmationCommit`、重型 `factsCompleteness` / `factsSupplement` / `recheckInvocationFacts` | 独立 Git 提交集合，零持久化改动，可直接 `git revert` |
| **Stage 3**（核心收口 + UI 微调 + 异步表合并） | Stage 2 关闭证据 `G2` | 瘦身拆分 `toolCallGate.ts` 与 `ToolsSecuritySettingsTab.tsx`、微文件/Cache/Audit 收口、确认卡与设置页微调（含 `$impeccable` 审查）、异步审批 12→7 表事务迁移与回退演练 | `electron/confirmation/`、`electron/ipc/`、`electron/feishu/`、`electron/wechat/`、`electron/remote/`、`electron/database/`、`src/shared/`、`src/renderer/components/Chat/`、`src/renderer/components/Config/`、`src/renderer/i18n/` | `deferredApprovalAdapter.ts`、`deferredTodoAdmission.ts`、`deferredTodoCapacity.ts`、`securityActionIntentStore.ts`、`securityActionIntentRecovery.ts`、8 个微文件合并、SQLite 5 张冗余/空表（`deferred_todo_capacity_reservations`、`security_action_intents`、`security_action_intent_outbox`、`deferred_completion_outbox`、`policy_deferred_todos`） | 代码与 UI 可 `git revert`；SQLite 迁移启用前执行 `S3-04` 备份恢复演练，回退旧客户端时由迁移前自动备份 `spaceassistant-data.db.bak-pre-v<N>` 还原 |
| **Stage 4**（预留三方沙箱接缝） | Stage 3 关闭证据 `G3` | `ExecutionSandboxProvider` 契约、`UnsandboxedHostProvider` 默认实现、`runShellExecutor` / `scriptRunner` 收口至 provider、`execution-isolation` 策略信号与 mock 沙箱验证 | `src/shared/security/sandboxProvider.ts`、`electron/runtime/unsandboxedHostProvider.ts`、`electron/runtime/invocationAssembler.ts`、`electron/tools/runShellExecutor.ts`、`electron/tools/scriptRunner.ts`、`electron/confirmation/toolCallGate.ts`、`src/shared/policy/defaultRules.ts` | `runShellExecutor` / `scriptRunner` 直调 `child_process.spawn` 的散落路径 | 独立 Git 提交集合，零持久化改动，可直接 `git revert` |

### 1.3 跨阶段执行铁律
1. **文档与代码严格分开提交**：`S0-04` 仅包含 `docs/` 搬迁与整理，不混入任何 `.ts`/`.tsx` 改动。
2. **测试执行分层**：单任务开发期只跑定向 `npm exec vitest run <文件>` 或 `npm run test:related -- <改动文件>`；每阶段收尾门禁跑增量构建与类型检查；全量 `npm test` 与 `npm run build` 仅在阶段门禁 / 最终源码关闭 `S4-03` 运行。
3. **不变量测试优先**：`S2-02`（`ExecutionPermitStore`）与 `S3-03`（`deferredTodoStore` 合并容量计数）必须包含「随机操作序列 + 状态不变量断言」测试（见 `docs/develop/platform-eng/testing-guide.md` §2）。
4. **安全登记同步**：任何涉及 `SYS-*` 机制位置或边界的改动提交前必须通过 `npm run check:system-invariant-registry`。

---

## 第 2 层：唯一任务追踪与依赖表（DAG 真源）【机｜人工可跳过】

> **唯一真源声明**：全部任务前后置依赖仅在下表「依赖」列维护，不在正文他处重复声明；所有门禁仅引用排在自身之前的任务编号，无自环、无跨阶段环、无验收自环。

### Stage 0：修真 Bug + 清理零生产调用死代码

| 状态 | 任务 ID | 动作（改了什么行为） | 依赖 | 对应方案 AC / INV | 目标文件 / 模块（允许改动范围） | 产物与完成判据 | 本机验证命令 / 证据 | 环境 |
|---|---|---|---|---|---|---|---|---|
| `- [x]` | `S0-01` | 记录当前测试与构建基线，分流历史已知失败项 | — | `U-04` | 仅读写日志记录（不改源码） | 已记录：Windows 沙箱环境下 `check:no-nul`/`check:system-invariant-registry`/`build:electron`/`typecheck:renderer`/`typecheck:shared` 全绿；`check-agent-sdk-dependencies.test.mjs` 有 1 处 Windows 路径分隔符格式差异；`toolCallGate.test.ts` 12 项沙箱 `EPERM`/路径探测失败（均已分流） | `npm run check:no-nul && npm run check:system-invariant-registry && npm run build:electron:incremental && npm run typecheck:renderer`（已实跑通过） | 本机 |
| `- [x]` | `S0-02` | 修复 `95226f19` 仍存的在线策略与审计一致性缺陷 | `S0-01` | `INV-4`, `AC-5`（部分：后端一致与审计域） | `electron/confirmation/policyRulesRuntime.ts`、`electron/ipc/agentProtocolIpc.ts`、`electron/ipc/policyIpc.ts`、`electron/confirmation/toolCallGate.ts` | ① `loadEffectivePolicyRules` 委托 `resolveEffectivePolicyRulesWithOrigin`；② 抽共享 `resolveLanePolicyAuthorization` 对齐续跑快照哈希；③ `policy:write` 触发 `onPolicyChanged` 广播曝光面更新；④ `toolCallGate` `automation` 审计 `policyDomain === 'automation'` | `vitest run electron/confirmation/policyRulesRuntime.test.ts electron/ipc/policyIpc.test.ts electron/ipc/agentContinuationIpc.test.ts`（56/56 通过）+ `toolCallGate.test.ts -t "hard-denies automation page writes"`（通过） | 本机 |
| `- [x]` | `S0-03` | 删除全仓零生产调用死代码，并将 3 个测试/基准脚本迁出主进程编译目录 | `S0-02` | `F-03`, `F-04`, `F-07` | 删除 `electron/writeSafety/*`、`electron/toolWriteConflict.ts`、`electron/tools/{agentSdkTurnDispatch,permitBoundCoordinatorDispatch,coordinatorConfirmationAdapter,toolInvocationCoordinator}.ts`、`electron/confirmation/{safetyRecheck,decisionCache,deferredApprovalCachePolicy,confirmCardPayload,shellConfirmationAdapter,confirmationAuthorizationRegistry}.ts`、`src/shared/policy/imChannelContract.ts`、`src/renderer/services/{pendingConfirmationService,confirmationSnapshotGate,confirmStoresInit}.ts`、`src/renderer/hooks/useActionablePendingConfirms.ts`、`src/renderer/components/Chat/writeConfirmDiff.ts` 及配套死导出/清理 `toolChatLoop.ts`；迁出 `remoteAsyncApprovalAcceptanceMatrix.ts`、`securityTaskSet.ts`、`imChannelTestUtils.ts` 脱离 `tsconfig.electron.json` 生产产物（**完整保留 `95226f19` 新增的 `reviewScope*`、`imStandardV3Rules`、`securitySettingsStorage`、`imEditReviewMaterials`**） | 生产引用 0 断裂；`dist-electron/` 不含 3 个 `testSupport` 文件；`confirmationAuthorizationRegistry.ts` 按计划留至 `S2-03` 与 `SYS-PERMIT-001` 一并切换 | `vitest run` 10 个定向文件（194 用例 + `policyIntegration.test.ts` 3/3 通过） | 本机 |
| `- [x]` | `G0` | **Stage 0 门禁检查点**：验收基线清理完成并提交（原 `docs/develop/` 根目录 21 份文档已在 `95226f19` 归置完毕，无需重复搬迁） | `S0-01`, `S0-02`, `S0-03` | `INV-4` | 无新增改动（仅核验） | 以上 3 项产出证据齐全，基线与死代码清理已提交 | `npm run check:no-nul && npm run check:system-invariant-registry && npm run build:electron:incremental && npm run typecheck:renderer && npm run typecheck:shared`（全绿） | 本机 |

---

### Stage 1：裁减 `run_script` 与 `run_shell` 静态分析代偿层

| 状态 | 任务 ID | 动作（改了什么行为） | 依赖 | 对应方案 AC / INV | 目标文件 / 模块（允许改动范围） | 产物与完成判据 | 本机验证命令 / 证据 | 环境 |
|---|---|---|---|---|---|---|---|---|
| `- [x]` | `S1-01` | 实现 `ApprovalScriptSourceClue` 源码围栏透传与 8KB 不截断硬上限（`D-1=甲`） | `G0` | `INV-1`, `AC-1` | `src/shared/confirmation/types.ts`、`electron/confirmation/agentChannel.ts`、`electron/confirmation/approvalAgent.ts`、`electron/skills/bundled/securityApprovalSkill.ts`、`electron/confirmation/toolCallGate.ts` | 新增 `SCRIPT_AUTO_REVIEW_MAX_BYTES = 8192`；≤8KB 经 `neutralizeFence` 围栏送审；>8KB 附加 `script-oversize-for-auto-review` 直接回退人工且绝不截断；补齐 RED/GREEN 边界单测（含反引号围栏逃逸、恰好 8192B 与 8193B） | `npm exec vitest run electron/confirmation/agentChannel.test.ts electron/confirmation/approvalAgent.test.ts electron/confirmation/toolCallGate.test.ts` | 本机 |
| `- [x]` | `S1-02` | 下线 `run_script` 静态分析模块（含 `95226f19` 新增的 `scriptSnippetProjection`、`scriptClassDisposition`、`extractorVersion` 及 `testdata/golden/python/`），收口 `defaultRules` / `imPolicyBehavior` / `imStandardV3Rules` 脚本规则并兼容旧覆盖 ID | `S1-01` | `INV-1`, `AC-1` | 删除 `electron/shell/{scriptContentSecurity,scriptParserService}.ts`、`electron/shell/scriptIr/*`、`electron/shell/testdata/golden/python/`、`electron/confirmation/extractors/{scriptPathFacts,scriptAnalysisExtractor}.ts`、`src/shared/confirmation/{scriptSnippetProjection,extractorVersion}.ts`、`src/shared/policy/scriptClassDisposition.ts`（及其专属内部测试）；修改 `src/shared/policy/{defaultRules,imPolicyBehavior,imStandardV3Rules}.ts`、`electron/confirmation/policyRulesRuntime.ts`、`electron/confirmation/toolCallGate.ts` | 桌面与 IM 标准档 `run_script` 均走 `auto-evaluator`（>8KB 转人工），严格档一律人工确认，永不无审 `allow`；老配置残留废弃 `script-*` 覆盖 ID 静默忽略不报错 | `npm exec vitest run src/shared/policy/policyEngine.test.ts electron/confirmation/policyRulesRuntime.test.ts electron/confirmation/toolCallGate.test.ts` | 本机 |
| `- [x]` | `S1-03` | 新建 `shellQuickClassifier.ts`（`D-2=甲`），以极简单条只读分类替代 `run_shell` 深度解析与双份矛盾 `command-effect` | `G0` | `INV-1`, `AC-2` | 新增 `electron/shell/shellQuickClassifier.ts` + `shellQuickClassifier.test.ts`；替换并删除 `electron/shell/{analyzeShellCommand,bashCommandFacts,bashSecurityRules,powershellCommandFacts,psSecurityRules,shellAnalyzer,shellCommandParser,shellPathAnalysis,shellPermissions,shellSecurity,shellSecurityHelpers,shellSensitivePaths}.ts`、`electron/confirmation/extractors/{commandSequenceExtractor,shellEffectFacts}.ts` 及 `electron/shell/testdata/golden/shell/`；更新 `electron/tools/runShellPlan.ts`、`electron/shell/shellToolLoopHelpers.ts`、`electron/confirmation/toolCallGate.ts` | 管道/重定向/分号/子壳/换行/`sed -i`/`find -delete` 等 100% 判为 `requires-review`；无矛盾双份 `command-effect`；纯只读单条命令免确认、保留会话前缀记忆与 IM 禁用 | `npm exec vitest run electron/shell/shellQuickClassifier.test.ts electron/confirmation/toolCallGate.test.ts electron/tools/runShellPlan.test.ts` | 本机 |
| `- [x]` | `S1-04` | 移除 `web-tree-sitter` 与 3 个语法 WASM 包、`resources/tree-sitter/` 及 `after-pack` 校验钩子（保留 `typescript` 供 `scriptRunner`） | `S1-02`, `S1-03` | `AC-2` | `package.json`、`package-lock.json`、`scripts/after-pack.cjs`；删除 `resources/tree-sitter/`、`scripts/check-treesitter-wasm.mjs`、`scripts/probe-treesitter.mjs`、`scripts/generate-shell-golden-samples.mjs` | `git grep "tree-sitter"` 在生产代码与构建脚本中 0 命中；`npm run build` 完整构建成功且不因缺失 tree-sitter 资产失败；`scriptRunner` TS 转译测试仍绿 | `npm exec vitest run electron/tools/scriptRunner.test.ts && npm run build` | 本机 |
| `- [x]` | `G1` | **Stage 1 门禁检查点**：验收 `AC-1`、`AC-2` 闭合并提交 | `S1-01`, `S1-02`, `S1-03`, `S1-04` | `AC-1`, `AC-2`, `INV-1` | 无新增改动（仅核验） | `S1-01`～`S1-04` 全部证据齐全；主进程安全定向测试与系统不变量检查全绿 | `npm run check:system-invariant-registry && npm run test:electron`（或定向全量 `electron/confirmation` + `electron/shell` + `src/shared/policy`） | 本机 |

---

### Stage 2：退掉子进程目录锁与重型 Permit / Recheck 链

| 状态 | 任务 ID | 动作（改了什么行为） | 依赖 | 对应方案 AC / INV | 目标文件 / 模块（允许改动范围） | 产物与完成判据 | 本机验证命令 / 证据 | 环境 |
|---|---|---|---|---|---|---|---|---|
| `- [x]` | `S2-01` | 将文件读写边界统一收口至 `pathSecurity.ts` + `safeAtomicWrite.ts`，移除子进程锁目录与重型 Read/Write Permit（`D-3=甲`） | `G1` | `INV-2`, `AC-3` | 修改 `electron/pathSecurity.ts`、`electron/safeAtomicWrite.ts`、`electron/tools/builtinExecutors.ts`、`electron/tools/registeredAgentTurnTools.ts`、`electron/confirmation/toolCallGate.ts`、`electron/confirmation/agentSdkSafetyPolicy.ts`；删除 `electron/confirmation/{directoryHandleReader,directoryHandleWriter,readConfirmationRegistry,readConfirmationFlow,readExecutionBoundary,readExecutionPermit,readPermitExecutor,writeExecutionPermit,writePermitExecutor}.ts`、`electron/confirmation/extractors/{readPathFacts,writePathFacts,pathClassifier}.ts`、`electron/tools/{readRegisteredTools,writeFileRegisteredTools,readPermitTestUtils}.ts`、`src/shared/policy/readPolicyV1.ts`（保留 wiki 挂载与敏感根目录规则并并入 `pathSecurity.ts`） | 拦截符号链接越界、`../` 逃逸与敏感目录；`list_directory` 并发增删文件不误报且 0 子进程 spawn；原子写异常不破坏原文件 | `npm exec vitest run electron/pathSecurity.test.ts electron/safeAtomicWrite.test.ts electron/tools/builtinExecutors.wikiRead.test.ts electron/tools/builtinExecutors.wikiWrite.test.ts electron/tools/listDirectoryErrors.test.ts` | 本机 |
| `- [x]` | `S2-02` | 在 SDK 内合并 `SafetyPermitStore` + `ExecutionAdmissionCoordinator` 为单层原子 `executionPermit.ts`，并移除未投产内存实现 | `G1` | `INV-3`, `AC-4` | 新增 `packages/agent-sdk/src/executionPermit.ts` + `executionPermit.test.ts`；替换并清理 `packages/agent-sdk/src/{safetyPermit,executionAdmission}.ts`、`packages/agent-sdk/src/turn.ts`、`packages/agent-sdk/src/approval.ts`（剥离零调用 `ApprovalFactStore`）、`packages/agent-sdk/src/confirmationCommit.ts`（精简为纯类型/状态转移表）、`packages/agent-sdk/src/index.ts` | `consumeAndLease` 在同步无 `await` 临界区内完成一次性消费与租约签发；覆盖 5 类故障注入（重复消费/入参篡改/epoch 过期/取消竞态/TTL 过期）+ 随机操作序列不变量断言测试 | `npm exec vitest run packages/agent-sdk/src/executionPermit.test.ts packages/agent-sdk/src/turn.test.ts` | 本机 |
| `- [x]` | `S2-03` | 宿主侧接入单层 `ExecutionPermit`，清理重型 Recheck/快照链与未接线 `executionAuthorizationCheck.ts`，同步更新系统不变量登记表 | `S2-01`, `S2-02` | `INV-3`, `AC-4` | 修改 `electron/confirmation/agentSdkSafetyPolicy.ts`、`electron/confirmation/toolCallGate.ts`、`electron/runtime/invocationAssembler.ts`、`src/shared/confirmation/types.ts`（迁入 `ExecutionVetoFailureClass`）、`src/shared/security/systemInvariantRegistry.ts`；删除 `src/shared/security/executionAuthorizationCheck.ts`、`src/shared/confirmation/{factsCompleteness,factsSupplement,recheckInvocationFacts}.ts` | 审批→执行只做规范化入参摘要与 `policyEpoch` 一致性校验；`npm run check:system-invariant-registry` 与 `check:agent-sdk` 全通过 | `npm run check:system-invariant-registry && npm run build:electron:incremental && npm exec vitest run electron/confirmation/agentSdkSafetyPolicy.test.ts electron/runtime/invocationAssembler.test.ts` | 本机 |
| `- [x]` | `G2` | **Stage 2 门禁检查点**：验收 `AC-3`、`AC-4` 闭合并提交 | `S2-01`, `S2-02`, `S2-03` | `AC-3`, `AC-4`, `INV-2`, `INV-3` | 无新增改动（仅核验） | `S2-01`～`S2-03` 全部证据齐全；SDK 与主进程构建、类型检查及边界测试全绿 | `npm run check:system-invariant-registry && npm run build:electron:incremental && npm run typecheck:shared` | 本机 |

---

### Stage 3：核心审核收口、UI 微调与异步审批表精简

| 状态 | 任务 ID | 动作（改了什么行为） | 依赖 | 对应方案 AC / INV | 目标文件 / 模块（允许改动范围） | 产物与完成判据 | 本机验证命令 / 证据 | 环境 |
|---|---|---|---|---|---|---|---|---|
| `- [ ]` | `S3-01` | 拆分瘦身 `toolCallGate.ts`，合并微文件、Cache/Audit 分层、飞书/微信确认提交器及全仓 `stableSerialize`/`PolicyDomain` | `G2` | `INV-4` | `electron/confirmation/toolCallGate.ts`（拆出清晰子模块）、`electron/confirmation/{sqliteDecisionCache,auditedDecisionCache,decisionCacheWriter,cacheMaintenance,cacheMaintenanceHooks}.ts`（收口并消除 `securityIpc` 绕过）、`electron/confirmation/{audit,auditFactId,settingsAudit,deferredApprovalAudit,securityAuditLog,securityAuditReader}.ts`（统一 `AuditSink`）、`electron/confirmation/{confirmationTimeout,approvalToolset,fallbackReason,fallbackToUser,channels,agentChannel,approvalAgent,imChannel}.ts`、`electron/feishu/feishuImChannel.ts`、`electron/wechat/weChatImChannel.ts`、`electron/ipc/securityIpc.ts`、`src/shared/policy/{policyBehaviorVersion,imPolicyBehaviorResolvers,imPolicyBehavior,policyDomain}.ts`、`src/shared/stableSerialize.ts` | `toolCallGate` 主干清晰且无 `policy-tier` 重复追加；`AgentChannel` 单层权威超时；飞书/微信复用单一提交器；`securityIpc` 不再每次动态 `import` 且统一走审计缓存包装 | `npm run build:electron:incremental && npm run typecheck:shared && npm exec vitest run electron/confirmation/toolCallGate.test.ts electron/confirmation/channels.test.ts electron/confirmation/imChannel.test.ts electron/confirmation/sqliteDecisionCache.test.ts` | 本机 |
| `- [ ]` | `S3-02` | 落地既有界面微调（`D-5=甲` + 获批界面归属卡 A/B）：拆分 `ToolsSecuritySettingsTab.tsx`、修复 IM 串显与补全审计筛选、精简确认卡并下沉 `MemoryTierSelect` | `S3-01` | `INV-4`, `AC-5` | `src/renderer/components/Config/ToolsSecuritySettingsTab.tsx`（拆分为 Policy/Memory/Audit 子组件）、`electron/confirmation/settingsSecurityModel.ts`（移除未消费的 `deniedTools`/`memoryEntries`）、`src/renderer/components/Chat/{ToolCallCard,ConfirmCardDecision,ScriptConfirmCard,ShellConfirmCard,BrowserConfirmCard,LarkCliConfirmCard,WriteConfirmCard}.tsx`、`src/renderer/i18n/resources/{zh-CN,en-US}/*` | IM 页签不继承桌面规则覆盖；审计下拉包含全部现行事件类型；确认卡展示隔离态说明且不增新开关/新面板；通过 `$impeccable` 检查点 A/B 与 `i18n:check:strict` | `npm run i18n:generate-types && npm run i18n:check:strict && npm run typecheck:renderer && npm exec vitest run src/renderer/components/Config/ToolsSecuritySettingsTab.test.tsx src/renderer/components/Chat/ToolCallCard.test.tsx` | 本机 |
| `- [ ]` | `S3-03` | 实现异步审批 12→7 表事务迁移与存储收口（`D-4=甲`）：容量改由 `deferred_todos` 事务计数、合并 `checkpoint` 与 `outbox_state`、废弃 5 张冗余/空表 | `S3-01` | `INV-5`, `AC-6` | `electron/database/schema.ts`、`electron/database/migrations.ts`、`electron/confirmation/deferredTodoStore.ts`、`electron/confirmation/deferredExecutionResultStore.ts`、`electron/confirmation/imPolicyStore.ts`、`electron/remote/imDeferredApprovalProducer.ts`、`electron/remote/deferredImDispatch.ts`；删除 `electron/confirmation/{deferredTodoCapacity,deferredTodoAdmission,deferredApprovalAdapter,securityActionIntentStore,securityActionIntentRecovery}.ts` | 单事务回填旧 `security_action_intents` 与 `deferred_completion_outbox` 数据并写入版本标记；`deferredTodoStore` 随机并发序列测试验证活跃待办永不超限；`imPolicyStore` 失效审计精确命中真实 `deferred_todos` | `npm exec vitest run electron/confirmation/deferredTodoStore.test.ts electron/confirmation/deferredExecutionResultStore.test.ts electron/confirmation/imPolicyStore.test.ts electron/remote/imDeferredApprovalProducer.test.ts` | 本机 |
| `- [ ]` | `S3-04` | 编写并执行 SQLite 迁移备份、故障回滚与旧版数据恢复演练测试（排在 `G3` 启用之前） | `S3-03` | `INV-5`, `AC-6` | `electron/database/migrations.ts`（迁移前自动备份 `spaceassistant-data.db.bak-pre-v<N>`）+ 专项迁移/故障注入/回滚测试文件 | 验证：① 含在途待办与 outbox 数据的老库升级零丢失；② 迁移中途注入异常时整事务回滚且不打完成标记；③ 备份文件可完整还原旧版数据结构 | `npm exec vitest run electron/database/migrations.test.ts`（及新增专项迁移回滚测试） | 本机 |
| `- [ ]` | `G3` | **Stage 3 门禁检查点**：验收 `AC-5`、`AC-6` 与迁移回退演练证据并提交 | `S3-01`, `S3-02`, `S3-03`, `S3-04` | `AC-5`, `AC-6`, `INV-4`, `INV-5` | 无新增改动（仅核验） | `S3-01`～`S3-04` 全部证据齐全（显式引用 `S3-04` 回退演练结果）；前后端类型、i18n 与定向测试全绿 | `npm run i18n:check:strict && npm run typecheck:renderer && npm run typecheck:shared && npm run build:electron:incremental` | 本机 |

---

### Stage 4：抽象 `ExecutionSandboxProvider` 接缝与最终源码收口

| 状态 | 任务 ID | 动作（改了什么行为） | 依赖 | 对应方案 AC / INV | 目标文件 / 模块（允许改动范围） | 产物与完成判据 | 本机验证命令 / 证据 | 环境 |
|---|---|---|---|---|---|---|---|---|
| `- [ ]` | `S4-01` | 落地 `ExecutionSandboxProvider` 契约与 `UnsandboxedHostProvider` 默认实现，收口 `runShellExecutor` 与 `scriptRunner` 进程执行入口 | `G3` | `INV-6`, `AC-7` | 新增 `src/shared/security/sandboxProvider.ts`、`electron/runtime/unsandboxedHostProvider.ts`；修改 `electron/tools/runShellExecutor.ts`、`electron/tools/scriptRunner.ts`、`electron/runtime/invocationAssembler.ts` | `runShellExecutor` 与 `scriptRunner` 均经注入的 `ExecutionSandboxProvider.exec()` 执行，无直调 `child_process.spawn`；超时/取消/输出截断与孤儿进程清理回归全绿 | `npm exec vitest run electron/tools/runShellExecutor.test.ts electron/tools/scriptRunner.test.ts` | 本机 |
| `- [ ]` | `S4-02` | 在 `toolCallGate` 与 `defaultRules` 接入只读 `execution-isolation` 策略信号，并用 mock 沙箱 provider 验证沙箱规则可达且防入参伪造 | `S4-01` | `INV-6`, `AC-7` | `electron/confirmation/toolCallGate.ts`、`src/shared/policy/defaultRules.ts` + 新增 `electron/confirmation/sandboxProvider.test.ts` | ① `UnsandboxedHostProvider` 注入 `mode='unsandboxed'`；② mock `mode='sandboxed', network='none'` provider 时按沙箱规则放行；③ 工具入参伪造 `executionIsolation` 字段无效 | `npm exec vitest run electron/confirmation/sandboxProvider.test.ts electron/confirmation/toolCallGate.test.ts` | 本机 |
| `- [ ]` | `S4-03` | **源码关闭最终验收**：运行全量构建、门禁脚本、安全边界全集与全量 `npm test` 基线对比，并更新 `确认与审批-现状.md` 与 `history.md`（文档更新单独提交） | `S4-01`, `S4-02` | `AC-8` | 无代码改动（验收后独立提交 `docs/develop/safety-approval/{确认与审批-现状.md,history.md}`） | `AC-1`～`AC-8` 全绿；`npm run build` 成功；`npm test` 相对 `S0-01` 基线零新增失败；现状文档与流水账同步 | `npm run check:no-nul && npm run check:system-invariant-registry && npm run i18n:check:strict && npm run typecheck:renderer && npm run typecheck:shared && npm run build && npm test` | 本机 |

---

## 第 3 层：外部验收项（不阻塞源码关闭）【人机共读】

> 按《执行计划写作指南》§3-5 与 §3-7，以下项目依赖本机之外的真实渠道、跨平台环境或线上数据，**不作为源码开发前置门禁**，统一归入发布前外部验收清单：

| 状态 | 验收 ID | 验收项 | 依赖前置 | 外部环境要求 | 通过判据 |
|---|---|---|---|---|---|
| `- [ ]` | `EXT-01` | 真实微信/飞书渠道脚本审核与异步审批往返复验 | `S4-03` | 真实微信/飞书测试账号与在线消息收发 | 小脚本经审批 Agent 审核放行、超 8KB 脚本转异步待办后手机引用回复成功执行且仅执行一次 |
| `- [ ]` | `EXT-02` | Windows / macOS 双端正式安装包验证 | `S4-03` | Windows + macOS 打包机 | `npm run pack:win` / `npm run pack:mac` 产出的安装包可正常安装启动、执行 `run_shell`/`run_script`/文件读写，且包内不含 `resources/tree-sitter` |
| `- [ ]` | `EXT-03` | 上线后观测审批 Agent 脚本回退率与误拒率（对应 `U-01`） | `EXT-02` | 真实桌面/IM 使用日志 | 抽样统计安全审计日志中 `run_script` 的 `approval-agent` 通过/回退比例，决定是否微调 `securityApprovalSkill` 提示词 |

---

## 附录：交付前自检核验（对照《执行计划写作指南》§6）

1. **DAG 唯一真源且无环**：所有依赖仅定义在第 2 层追踪表「依赖」列；按 `S0 -> G0 -> S1 -> G1 -> S2 -> G2 -> S3 -> G3 -> S4` 严格拓扑递增，无自环、跨阶段环或验收自环。
2. **门禁前置严格早于门禁**：`G0` 仅依赖 `S0-01..03`；`G1` 仅依赖 `S1-01..04`；`G2` 仅依赖 `S2-01..03`；`G3` 仅依赖 `S3-01..04`；`S4-03` 仅依赖 `S4-01..02`。
3. **回退演练先于启用**：SQLite 迁移备份与回退演练（`S3-04`）排在 `G3` 与后续阶段之前，并被 `G3` 显式引用。
4. **外部验收与源码关闭分离**：`EXT-01`～`EXT-03` 全部标明外部环境，独立于 `S4-03` 源码关闭门槛。
5. **不重写方案规格**：所有不变量 `INV-1`～`INV-6`、契约与验收 `AC-1`～`AC-8` 均单向引用主方案，零新造验收要求。
6. **最小登记集与状态标记规范**：21 项本机任务/门禁与 3 项外部验收均含动作、依赖、目标文件、产物/完成判据、可执行验证命令、环境与状态（全角 `～` 约定明确，初始全部真实标记为 `- [ ]`）。
