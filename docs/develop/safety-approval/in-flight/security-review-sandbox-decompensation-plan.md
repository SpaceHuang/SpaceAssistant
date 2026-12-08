# 安全审核去沙箱代偿与精简架构技术方案

> **文档类型**：技术方案（规格、迁移、回滚与决策记录；任务拆解与进度跟踪另立执行计划，不进本文）
> **当前状态**：决策已定稿（`D-1`～`D-5` 及界面归属卡 A/B 均由项目负责人批准采用方案甲，2026-11-29），已按最新 `main` `95226f19` 刷新基线，可进入实施
> **核对基线**：`main` `95226f19`（`95226f1970a4698c00972f2aa5c836d1940e424e`，2026-11-18）
> **关联现状**：[`../确认与审批-现状.md`](../确认与审批-现状.md)
> **规则遵循**：按 `docs/rules/technical-plan-writing-guide.md`、`docs/rules/document-writing-guide.md` §8–§11 与 `docs/rules/interaction-design-guide.md` 组织。

---

## 第 0 层：决策层【人必读】

### 一句话
当前安全审核里超过一半的代码都在弥补「没有操作系统级隔离沙箱」的短板，维护和包体代价极高却天然防不住绕过；本方案先把这些高成本代偿降级为更诚实的「先问人再执行」，保留对外发送与远程通道审核，并为未来接入三方沙箱留出干净的替换接口。

### 只有 3 分钟的话，先看这 5 条决策
请直接裁决下面的 **决策一至决策五**：它们分别决定脚本执行、命令行执行、本地文件读写在「接入三方沙箱前」的打断频率与兜底体验，以及历史数据和设置页的取舍。其余内部清理与架构收口不需要你操心。

---

### 需要你决定的事项

#### 决策一：接入沙箱前，桌面与微信/飞书上的脚本执行怎么兜底？【已拍板：采用方案甲】
- **背景**：为了让模型在桌面或微信/飞书里运行脚本时少问人，产品目前内置了一整套脚本代码静态解析器，试图在运行前猜出脚本有没有偷读敏感文件、联网或做危险操作。这堆解析器超过三千行，还把多套语言语法包塞进了客户端安装包，但面对动态拼接代码天然防不住绕过；而自动审核助手目前看不到脚本正文，只能看解析器抽出的零散标签。未来接入三方沙箱后，整套解析器都会直接作废。
- **要决定什么**：砍掉静态解析器后、三方沙箱尚未接入的过渡期，桌面与微信/飞书上的脚本执行应采用哪种兜底方式？
  - **方案甲（已采纳）**：桌面端与微信/飞书渠道在标准档统一把**完整脚本源码**送给自动审核助手审一遍（设长度上限八千字节，**超长不截断盲审，直接转人工**；源码放进防注入隔离区）。审核助手确认符合任务且无敏感路径、无私自外连、无代码混淆就自动放行；发现危险则拒绝；拿不准或脚本超长时回退人工确认（桌面弹窗、微信/飞书转异步待办）。严格档仍一律人工确认。
  - **方案乙**：仅桌面端走上述自动审核助手自动放行；微信/飞书渠道在未接入沙箱前保守处理，一律人工确认或暂时禁止。
  - **方案丙**：桌面与微信/飞书渠道在未接入沙箱前全部不自动放行，一律弹窗确认或直接禁止。
- **各选项的后果**：
  - 选方案甲：桌面与微信/飞书都能保留「常规小脚本零打断自动放行」的顺滑体验，同时砍掉三千多行静态解析器与全部语法树安装包，仅增加约一到两秒审核耗时；代价是在无沙箱宿主机上，若极少数情况下外部不可信文本成功骗过审核模型并放行恶意脚本，影响面为本机权限。
  - 选方案乙：桌面体验顺滑、微信/飞书无人值守时更保守，但远程渠道脚本能力受限。
  - 选方案丙：过渡期最保守，但高频数据处理任务会频繁打断或不可用。
- **可逆性**：完全可逆。只需调整默认策略表，不改底层机制；三方沙箱上线后会进一步升级为「沙箱内直接低摩擦放行」。
- **依据强度**：静态解析器体量、自动审核助手当前未传脚本正文的现状均已从源码核实；审核助手对真实脚本的回退率待上线后观测。
- **裁决记录**：项目负责人已确认采用 **方案甲**（2026-11-29）。
- *下钻*：关联规则与契约见 `F-01`、`INV-1`、`2.3.2`、`AC-1`、`Stage 1`。

#### 决策二：接入沙箱前，命令行执行的确认体验要保留到什么程度？【已拍板：采用方案甲】
- **背景**：产品目前为了分析一条命令会碰哪些文件、是不是纯只读、有没有危险参数，集成了两套语法树解析器并反复解析同一条命令，接近三千行代码；而且实际运行中还存在两套解析结果互相打架的缺陷（例如带就地修改参数的命令被同时标成只读和未知）。接入三方沙箱后，命令直接在隔离环境里运行，这套深度语法推演也会整体淘汰。
- **要决定什么**：砍掉深度语法树解析后、接入三方沙箱前，桌面端命令行执行应如何处理确认与放行？
  - **方案甲（已采纳）**：只保留极简的「单条无拼接常见只读命令」直接免确认（例如查看目录、查看文件内容、查看版本与仓库状态，只要带管道、重定向、命令替换或多命令拼接就一律不走只读免确认），其余命令按策略档位审核（标准档由自动审核助手审完整原命令，拿不准或严格档弹窗展示原命令由人确认），同时保留「本会话记住该命令前缀」的轻记忆能力。微信/飞书渠道维持现有禁用命令行不变。
  - **方案乙**：连只读命令白名单也不保留，未接入沙箱前桌面端所有命令行一律先审或弹窗确认（仍保留会话内记住）。
- **各选项的后果**：
  - 选方案甲：查看文件列表、检查代码状态等高频无害命令继续零打断；一旦出现复杂拼接或写入操作就老实审核，安装包也能立刻摘掉全部语法树依赖包，不再出现双份规则打架。
  - 选方案乙：规则最简单、几乎不可能有白名单边界漏判，但桌面端每次让助手执行哪怕一句简单的查看命令都要多走一次审核或打断。
- **可逆性**：高度可逆，只是过渡期一条极简列表的开关与条目增减。
- **依据强度**：深度语法解析的重复解析次数与矛盾判定缺陷已从代码实测核实；简化白名单后用户确认次数的变化幅度暂无线上统计数据。
- **裁决记录**：项目负责人已确认采用 **方案甲**（2026-11-29）。
- *下钻*：关联规格见 `F-02`、`INV-1`、`2.3.2`、`AC-2`、`Stage 1`。

#### 决策三：是否取消「每次读写目录启动独立子进程」的防替换代偿，改为常规路径边界检查？【已拍板：采用方案甲】
- **背景**：为了防范一种极端的本地攻击（在用户点击批准到实际读写文件的几毫秒内，宿主机上有恶意程序把目标目录调包成指向系统敏感目录的快捷方式），当前每次列目录和写文件都会额外启动一个全新进程去锁住目录，并叠加了两套复杂的读写凭证与文件属性核对逻辑，接近两千行代码。这不仅拖慢文件操作、且当前存在并发改文件时列目录误报失败的缺陷；未来接入沙箱后，越权目录本来就不在沙箱视野内。
- **要决定什么**：在接入沙箱前，是否取消这套「每次列目录/写文件都起独立子进程 + 复杂读写凭证」的防替换机制？
  - **方案甲（已采纳）**：取消独立子进程与两套复杂凭证，统一回到「执行前解析真实路径并核对仍在工作目录或用户已授权目录内 + 临时文件安全替换写入」的常规路径边界检查。
  - **方案乙**：保留现有独立子进程锁目录机制，仅修复当前并发列目录误报缺陷，等三方沙箱正式上线后再删。
- **各选项的后果**：
  - 选方案甲：目录浏览与文件写入响应更快、稳定性更高（消除并发改文件导致的误报），砍掉近两千行高维护成本代码；代价是在三方沙箱上线前，如果用户本机已经被其他恶意软件入侵并在毫秒级调包快捷方式，应用层不再做内核级句柄对抗（常规路径检查仍会拦截所有越界路径和明显快捷方式跳出）。
  - 选方案乙：保留极窄场景的防竞态能力，但继续背负每次操作启动子进程的性能开销与两千行代码维护负担。
- **可逆性**：中等可逆（删掉独立子进程与两套凭证后，若要恢复需要从版本历史找回代码）。
- **依据强度**：独立子进程启动开销、两千行代码规模及并发列目录误报缺陷均已从源码核实。
- **裁决记录**：项目负责人已确认采用 **方案甲**（2026-11-29）。
- *下钻*：关联规格见 `F-03`、`INV-2`、`AC-3`、`Stage 2`。

#### 决策四：微信/飞书异步审批的数据库表精简，以及旧版本信任数据的清理，本期要不要一起做？【已拍板：采用方案甲】
- **背景**：当前微信/飞书的异步审批拆成了十二张本地数据库表，其中几张表只存重复字段或从未被读取（甚至有一张空表导致审批失效记录永远显示为空）；另外，用户批准过的「记住命令/记住域名」目前同时写进新旧两套存储，导致撤销和迁移代码纠缠不清。这两项改动都涉及本地数据库结构升级或旧版本升级路径。
- **要决定什么**：如何安排这两项持久化清理？
  - **方案甲（已采纳）**：异步审批的冗余表合并纳入本期后半段（自动迁移现有待办数据，用户无感知）；旧版本信任数据的退场（停止同时写旧存储）单独留到下个大版本，等老版本用户覆盖完成后再删。
  - **方案乙**：本期完全不动任何本地数据库表结构，只做代码与解析器精简；数据库表合并与旧存储退场全部延期。
  - **方案丙**：本期一次性同时做完异步审批表合并，以及停止写旧信任存储（放弃极老版本直接跨多代升级的自动迁移）。
- **各选项的后果**：
  - 选方案甲：既修好异步审批失效记录永远为空的缺陷、把表结构减半，又不冒老版本用户升级丢信任配置的风险；代价是本期包含一次本地数据库结构升级，回退旧版本应用时需注意数据兼容。
  - 选方案乙：本期最稳妥，完全零数据迁移风险，但异步审批的多表漂移问题和冗余表结构会继续残留。
  - 选方案丙：包袱清得最彻底，但长期未升级的老用户升级后可能丢失以前记住的受信任命令或域名，需要重新点一次确认。
- **可逆性**：选方案甲或方案丙时，数据库迁移属于**半不可逆操作**（需依赖迁移前备份或兼容读逻辑才能回退）。
- **依据强度**：十二张表冗余关系与空表缺陷已从源码核实；目前线上停留在极老版本的活跃用户占比暂无统计数据（待验证项）。
- **裁决记录**：项目负责人已确认采用 **方案甲**（2026-11-29）。
- *下钻*：关联规格见 `F-05`、`INV-5`、`AC-6`、`Stage 3`。

#### 决策五：本次精简对「确认卡片」与「安全设置页」的展示微调是否批准？【已拍板：采用方案甲】
- **背景**：精简掉脚本与命令行静态解析器后，原来的脚本确认卡片不再有「静态扫描发现某条疑似路径/动态执行风险」这类明细可展示；另外安全设置页当前存在两个已知缺陷——在微信/飞书页签会错误显示桌面端的规则覆盖状态，且审计日志筛选下拉框漏掉了十一种正在产生的事件类型（导致用户查不到拒绝和异步审批记录）。本方案**不新增任何设置开关，也不新增任何新页面或新面板**。
- **要决定什么**：是否批准以下两处既有界面微调（均在原有区域内调整，不增新入口）：
  1. 脚本与命令行确认卡片：移除依赖静态解析器的细分风险标签，统一直接展示将要执行的源码或命令原文、工作目录以及当前是否处于沙箱隔离状态的一行简短说明；
  2. 安全设置页：修复微信/飞书页签错用桌面规则状态的问题，并把审计日志筛选下拉框补齐为全部现行事件类型。
  - **方案甲（已采纳）**：批准上述两处既有界面微调，随对应精简阶段一并落地。
  - **方案乙**：仅批准修复安全设置页两处缺陷；确认卡片上暂不增加「是否处于沙箱隔离」这一行提示，等真正接入三方沙箱时再展示。
- **各选项的后果**：
  - 选方案甲：确认卡片干净诚实，用户一眼知道当前是在宿主机直接跑还是在沙箱里跑，未来接入沙箱时界面形态零跳变；设置页显示与审计查询准确完整。
  - 选方案乙：确认卡片改动最小，过渡期少一行状态说明，等未来接入沙箱时再补一行提示。
- **可逆性**：完全可逆，仅涉及既有卡片的展示行与下拉选项。
- **依据强度**：设置页错显与审计筛选缺项均已从源码核实。
- **裁决记录**：项目负责人已确认采用 **方案甲**，同步批准下方两张界面归属卡（2026-11-29）。
- *下钻*：界面归属卡见第 1 层「界面归属卡」与 `AC-5`。

---

### 不需要你决定（Agent 负责）
以下事项完全属于内部工程清理、缺陷修复与机制收口，不影响产品交互取舍，由实现者按本方案第 2 层规格直接执行并自验：
- 删除已核实零生产调用的死代码与误入主进程编译目录的测试/基准脚本（约 1,500–1,800 行，含旧写锁目录、旧协调器链路、前端 5 个孤儿文件等）。
- 修复 6 处已核实的内部缺陷（自动化链路审计域错记、桌面与微信/飞书策略读取分叉、策略变更后未广播工具暴露面更新、双份矛盾命令标签、设置页接口传输未使用的冗余字段等）。
- 将过长的单个文件拆分为职责清晰的小模块、合并零散的极小工具文件、统一重复实现的序列化与路径分类函数。
- 压扁内部多层重复的状态机与凭证包装，统一为单一执行准入校验与简洁的沙箱替换接口。
- 整理开发文档根目录下散落的旧阶段记录文档。

---

## 第 1 层：概要层【人机共读】

### 1.1 目标与方向
本方案的核心架构转向是**「去沙箱代偿、留业务审核、留沙箱接缝」**：

1. **去沙箱代偿（做减法）**：停止在无沙箱的宿主机上用 9,400+ 行应用层静态分析、WASM 语法树、子进程锁目录和多层凭证去模拟操作系统隔离。在三方沙箱（如 macOS Seatbelt、Linux Bubblewrap、Windows AppContainer、Docker 或云端沙箱）接入前，诚实地以「边界清晰 + 默认确认」兜底，预计净裁减 **7,500–9,500 行生产代码**（含同步裁减大量对应的代偿性测试与全部 `tree-sitter` WASM 打包依赖）。
2. **留业务审核（守底线）**：沙箱解决的是**能力与爆炸半径隔离（Isolation）**，解决不了**合法通道上的意图滥用（Business Governance）**。因此完整保留并打磨：对外发送审核（微信/飞书消息、外部 MCP 写操作、已登录浏览器动作）、远程 IM 入站鉴权与工具暴露面控制、审批 Agent（语义把关）、桌面/IM 确认交互与基础安全审计。
3. **留沙箱接缝（向未来）**：在工具执行层抽象出极薄的 `ExecutionSandboxProvider`（执行沙箱提供方）端口，在策略层引入正交的 `executionIsolation`（执行隔离态势）事实维度。当下默认实现为 `UnsandboxedHostProvider`（宿主机直跑）；未来只需插入三方沙箱实现，即可在沙箱边界内自动低摩擦放行，无需再重写策略引擎。

### 1.2 范围三清单与需求外扩声明

| 清单 | 内容 |
|---|---|
| **本期做什么** | ① 修复 `95226f19` 上仍存的 4 处在线缺陷；② 清理 ~1,500–1,800 行纯死代码与混入主进程的测试脚本；③ 按 `D-1`～`D-3` 精简 `run_script`（已膨胀至 ~4,600 行）、`run_shell` 静态分析代偿、子进程锁目录及重型 Read/Write Permit；④ 压扁多层 Recheck 与 SDK/宿主重复状态机；⑤ 拆分 `toolCallGate.ts`（已达 1,773 行）与 `ToolsSecuritySettingsTab.tsx`、收口 Cache/Audit 碎片文件；⑥ 抽象 `ExecutionSandboxProvider` 接缝；⑦ 按 `D-4` 合并异步审批冗余表（已获批）。 |
| **本期不做什么** | ① **不实现具体三方沙箱集成**（Seatbelt / bwrap / Docker / E2B 留待下一独立项目，本期只留接口与默认宿主机实现）；② **不削弱外发/远程安全底线**，并**完整保留 `95226f19` 新增的核心业务能力**（`reviewScope*` 同文件/跨会话审核快速通道、`imStandardV3Rules` 与自定义策略全控、Wiki 领域路径隔离与定时任务多工作目录路径策略）；③ **不新增任何设置开关或新界面面板**；④ 本期**不强行移除老版本 `im-v1.6` 迁移器与旧信任双写兼容**（按 `D-4=甲` 留待下个大版本）。 |

#### 需求外扩声明（对照用户诉求逐条核对）
相对「精简无沙箱代偿工作、为未来接入三方沙箱铺路」这一诉求，本方案显式列出所有涉及外部契约、数据或界面的交付面及其裁决来源：
1. **脚本审核与外部渠道行为变更**（桌面与 IM 端 `run_script` 在标准档统一改为审批 Agent 审阅完整源码 ≤ 8KB，超长/存疑回退人工）→ 来源：`D-1`（**已批准：方案甲**）。
2. **确认交互行为变更**（`run_shell` 保留单条无拼接只读免确认、`run_script` 走审批 Agent 审源码、取消子进程目录锁）→ 来源：`D-1`（**已批准：方案甲**）、`D-2`（**已批准：方案甲**）、`D-3`（**已批准：方案甲**）。
3. **持久化结构变更**（异步审批 12 张表收敛至 7 张表；旧信任双写退场留待下个大版本）→ 来源：`D-4`（**已批准：方案甲**）。
4. **既有界面展示微调**（确认卡片精简 + 隔离态一行提示；设置页修 Bug 与补全审计下拉项）→ 来源：`D-5` + 下方界面归属卡（**已批准：方案甲，2026-11-29**）。
5. **内部新增端口契约**（`ExecutionSandboxProvider` 纯 TypeScript 内部接口，无新 IPC、无新开关、无持久化字段）→ 直接服务于“未来集成三方沙箱”核心目标，无外扩。

### 1.3 界面归属卡（遵循《交互设计指南》I8，**已由项目负责人随 `D-5` 批准，2026-11-29**）

> **卡片 A：确认卡片（脚本与命令行）展示微调**
> 1. **放哪个入口**：聊天区内既有的 `ScriptConfirmCard` / `ShellConfirmCard`（确认动作原本就在此处发生，不新增设置项或浮窗）。
> 2. **形态**：移除依赖静态扫描的细分风险徽章列表；在卡片头部元信息区域保留一行既有样式的只读说明文本（展示「当前未启用沙箱隔离，将在本机直接执行」或「将在沙箱隔离环境中执行」）。
> 3. **样式来源**：完全沿用现有 `write-confirm-card` / `ConfirmCardCollapsible` / `ConfirmCardDecision` 组件与现有 CSS token；**不新增任何新设计变量或新组件**。
> 4. **新增还是改造**：改造既有确认卡内容（纯减法 + 一行状态文案）。
> 5. **成本**：需补充 2 条 i18n 文案（`zh-CN` / `en-US`）并同步清理已删除静态风险标签对应的废弃 i18n key。

> **卡片 B：安全设置页（审计筛选与 IM 规则显示修复）**
> 1. **放哪个入口**：设置弹窗 → 既有的「安全」页签（`ToolsSecuritySettingsTab.tsx` 内的策略规则表与审计日志筛选器）。
> 2. **形态**：不改变任何页面布局与控件形态；仅修正既有规则表数据源，并在既有审计类型下拉框（Ant Design `Select`）补齐缺失的事件枚举项。
> 3. **样式来源**：100% 沿用既有 Ant Design 表格与下拉组件；**不新增任何控件、开关或样式**。
> 4. **新增还是改造**：修复既有入口缺陷，零新增入口。
> 5. **成本**：补充缺失审计事件类型的 i18n 标签（`zh-CN` / `en-US`）；无额外状态组合成本。

### 1.4 排除方案（为什么不选其他路）
1. **排除「原地修补静态分析器」**：继续维护 6,300+ 行 Python/JS/Bash/PowerShell 静态分析与 `tree-sitter` WASM，修完 `command-effect` 矛盾后还会持续遭遇动态求值、子进程间接调用、平台方言差异的无底洞，且未来接入三方沙箱后投入全部归零。
2. **排除「等三方沙箱选型落地后再一次性重写」**：当前无沙箱代偿已造成 6 处实锤缺陷、`toolCallGate.ts` 1322 行单点膨胀、安装包背负多份 WASM 和编译器依赖、每次列目录起子进程的性能开销。先做减法并留好 `ExecutionSandboxProvider` 接口，反而能极大降低后续接入三方沙箱的耦合难度。
3. **排除「连外发、审批 Agent 与远程 IM 审核一起砍掉」**：三方沙箱只能隔离本地文件系统与裸网络，无法阻止模型通过合法登录态的微信/飞书通道、已授权 MCP Token 或已登录浏览器把私密信息发给外部人员。业务意图层审核是长期核心竞争力，必须保留并精简强化。

### 1.5 主要风险与应对
- **过渡期宿主机安全边界变化**：砍掉静态分析自动放行后，安全基线实质上是**收紧**（由“猜它安全就放行”变为“未沙箱化默认问人”），不会扩大未授权执行面；唯一放宽点是 `D-3` 取消毫秒级本地符号链接竞态子进程锁，已显式交由 `D-3` 裁决，且仍保留 `realpath` + 前缀边界检查防所有常规越界。
- **既有测试大面积绑定代偿实现**：当前有约 178 个安全相关测试文件（~2.4 万行），其中相当比例直接测试 `scriptContentSecurity` / `bashCommandFacts` / `directoryHandleReader` 内部细节。各阶段必须**先建立行为级不变量回归测试**，再连同被删代偿模块一起删除其专属内部单测，严禁用“跳过测试”掩盖回归。

---

## 第 2 层：规格层【机｜人工可跳过】

### 2.1 事实卡与绕过通道清单（基线：`95226f19`）

#### 事实卡 `F-*`

| ID | 现状事实（已核实） | 复现命令 |
|---|---|---|
| `F-01` | `run_script` 静态分析在 `95226f19` 已膨胀至 ~4,600+ 行生产代码（`scriptContentSecurity.ts` 1,997、`pythonAdapter.ts` 948、`scriptPathFacts.ts` 834、新增 `scriptSnippetProjection.ts` 109、`scriptClassDisposition.ts` 35、`extractorVersion.ts` 6 及大量 `testdata/golden/python/` 夹具），打包依赖 `web-tree-sitter` 与 `tree-sitter-python`（全仓无安全审核之外的 `tree-sitter` 消费者，仅另被 `scripts/after-pack.cjs` 与 `scripts/*treesitter*` 校验；`typescript` 包仍被 `electron/tools/scriptRunner.ts:1` 用于转译执行 TS 脚本，故保留 `typescript`）；`ecd3fb9a` 已落地有界脚本证据透传给审批 Agent，可直接简化收口为完整源码 ≤ 8KB 围栏透传。 | `git grep -n "tree-sitter\|web-tree-sitter" -- electron src packages scripts ":(exclude)*test*"`；`git grep -n "from 'typescript'" -- electron src packages ":(exclude)*test*"` |
| `F-02` | `run_shell` 深度解析占 17 文件 2,923 行生产代码，打包依赖 `tree-sitter-bash` / `tree-sitter-powershell` WASM；单次调用仍重复解析 4–6 次，且 `shellEffectFacts` 与 `commandSequenceExtractor.ts:120` 仍同时产出互相矛盾的 `command-effect` 信号。 | `git grep -n "analyzeShellCommand\|classifyShellCommandEffect" -- electron ":(exclude)*test*"`；`git grep -n "command-effect" -- electron/confirmation/extractors` |
| `F-03` | FS TOCTOU 与读写 Permit 占 24 文件 1,921 行生产代码（含零调用死代码 `electron/writeSafety/*` + `toolWriteConflict.ts` 共 300 行）；`directoryHandleReader.ts:28` 仍校验 `size`/`mtimeMs` 与规格冲突；`readConfirmationFlow.ts:settleReadConfirmation` 0 生产调用；`95226f19` 新增了 Wiki 领域路径隔离与定时任务多工作目录路径策略，收口至 `pathSecurity.ts` 时须完整保留。 | `git grep -n "actual.size !== expected.size" electron/confirmation/directoryHandleReader.ts`；`git grep -n "claimWritePath" -- electron ":(exclude)*test*"` |
| `F-04` | Recheck、快照与 Permit 锁链存在 4 套叠加 Permit；`executionAuthorizationCheck.ts` 函数体 0 生产调用；`safetyRecheck.ts` + `agentSdkTurnDispatch.ts` 等 4 文件构成 0 生产调用的旧适配闭环；SDK `ApprovalFactStore` 与 `ConfirmationCommit` 类 0 生产实例化。 | `git grep -n "checkExecutionAuthorization\|isSafetyRecheckAllowed\|createAgentSdkTurnDispatch\|ConfirmationCommitStateMachine" -- electron packages src ":(exclude)*test*"` |
| `F-05` | 异步审批横跨 25 文件 / 12 张 SQLite 表；`deferred_todo_capacity_reservations`、`security_action_intents`、`security_action_intent_outbox`（`recoverSecurityActionIntents` 0 生产调用）、`deferred_completion_outbox`、`policy_deferred_todos`（`95226f19` 已补写同步，不再为空但仍属纯镜像冗余表）共 5 张表可合并精简。 | `git grep -n "policy_deferred_todos\|recoverSecurityActionIntents\|deferred_todo_capacity_reservations" -- electron ":(exclude)*test*"` |
| `F-06` | `95226f19` 上仍有 2 处策略/审计一致性缺陷未修：`policyRulesRuntime.ts:256` `loadEffectivePolicyRules` 与 `resolveEffectivePolicyRulesWithOrigin` 分叉；`toolCallGate.ts:1647` 把 `automation` 审计 `policyDomain` 错记为 `desktop`；设置页 `ToolsSecuritySettingsTab.tsx:382` IM 串显已在 `95226f19` 修复，但 `AUDIT_EVENT_KINDS` 下拉仍待对齐全量事件枚举。 | `git grep -n "policyDomain: 'desktop'" electron/confirmation/toolCallGate.ts`；`git grep -n "loadEffectivePolicyRules" electron/confirmation/policyRulesRuntime.ts` |
| `F-07` | 主进程编译目录仍混入 3 个纯测试/基准文件（`remoteAsyncApprovalAcceptanceMatrix.ts`、`securityTaskSet.ts`、`imChannelTestUtils.ts`），渲染层 5 个孤儿/空壳文件、策略层 `imChannelContract.ts` 与 `decisionCache.ts` 仍为 0 生产调用；原 `docs/develop/` 根目录 21 份 `security-policy-*.md` 已在 `95226f19` 归置完毕。 | `git grep -n "inspectRemoteAsyncApprovalAcceptanceMatrix\|SECURITY_TASKS\|validateImChannelContract\|LegacyExemptionAdapter\|canApproveConfirmation" -- electron src ":(exclude)*test*"` |

#### 绕过通道清单（所有不经过 `toolCallGate` 或独立执行副作用的入口）

| 入口 | 当前机制 | 改造后的处理结论 |
|---|---|---|
| `electron/ipc/fileIpc.ts`（桌面文件树/查看器读写） | 直接经 `pathSecurity.ts` 校验工作区，不走 `toolCallGate` | **保留且复用同一 `pathSecurity.ts`**；属于用户显式点击 UI 的直接文件操作，不经 LLM 工具门禁 |
| `electron/remote/deferredImDispatch.ts` + `electron/tools/imDeferredToolExecutor.ts`（异步审批恢复执行） | 离线恢复不重走初判 `toolCallGate`，而是验 `deferredEnvelopeStore` 摘要 + `authorization_epoch` + 策略围栏后直接派发 | **保留独立验证门，并与单层参数摘要契约对齐**；IM 策略变更仍通过 `authorization_epoch` 与 `deferred_todos` 状态失效阻断旧待办 |
| `electron/remote/imInboundGuard.ts`（IM 入站消息准入） | 走 `decideIngress`，独立于工具调用门禁 | **保留不变** |
| `electron/tools/builtinExecutors.ts:1944`（内部辅助直建 permit） | 跳过 `toolCallGate` 构造 `ReadExecutionPermit` | 随 `Stage 2` 移除结构化 Read Permit，改由 `pathSecurity` 统一边界校验，消除内部造 permit 后门 |
| `electron/tools/runShellExecutor.ts` & `electron/tools/scriptRunner.ts`（真实进程 spawn 落点） | 直接调用 `child_process.spawn` | **全部收口至 `ExecutionSandboxProvider`**（`Stage 4`），禁止任何工具执行器绕过 provider 直接 `spawn` |
| `electron/ipc/securityIpc.ts:299-316`（设置页清理缓存） | 直接实例化裸 `SqliteDecisionCache` 并手写审计，绕过 `AuditedDecisionCache` | `Stage 3` 统一经单一 `DecisionCacheService` 写入与审计，消除绕过 |

---

### 2.2 模型卡：不变量、状态所有权与恢复路径

#### 系统不变量 `INV-*`

| ID | 不变量表述 | 承载机制 | 验证点 |
|---|---|---|---|
| `INV-1` | **无沙箱不静默放行任意代码/未白名单命令，审批 Agent 绝不截断盲审脚本**：当 `executionIsolation.mode === 'unsandboxed'` 时，`run_script` 永不走确定性自动 `allow`（按 `D-1=甲`，桌面与 IM 标准档走 `auto-evaluator` 由审批 Agent 审阅完整源码，超过 `8192` 字节时**严禁截断送审，必须直接回退人工确认/异步待办**；严格档一律人工确认）；`run_shell` 仅当命中单段无元字符只读前缀白名单或有效会话记忆时免确认，其余走策略档位（标准档可由审批 Agent 审完整原命令，拿不准回退人工；IM 保持 `deny`）。 | `defaultRules.ts`（按 `isolation` 维度匹配）+ `agentChannel.ts` / `approvalAgent.ts`（`scriptSource` 围栏透传 + 8KB 硬上限不截断）+ 极简 `shellQuickClassifier.ts` | 边界单测覆盖超长脚本（>8KB）强制回退、源码反引号围栏逃逸、命令元字符注入（`\|`, `;`, `&&`, `` ` ``, `$()`, `>`, `<`, `\n`）与跨 lane 矩阵（`AC-1`, `AC-2`） |
| `INV-2` | **路径逃逸拦截不依赖外部子进程**：所有内置文件读写（`read_file`、`list_directory`、`grep`、`write_file`、`edit_file`）在执行前必须经过统一 `pathSecurity.resolveBoundedPath()` 做 `realpath` 解析与工作区/授权目录前缀比对，禁止符号链接越出边界；写入采用同目录临时文件 + 原子 `rename`。 | `electron/pathSecurity.ts` + `safeAtomicWrite.ts`（单进程内完成） | 符号链接指向工作区外、相对路径 `../` 逃逸、大小写/Windows 盘符绕过、并发目录变更列举单测（`AC-3`） |
| `INV-3` | **所批即所执（单层绑定原子性）**：经用户或审批 Agent 批准的工具调用，在进入真实执行器前必须通过单层 `ExecutionPermit` 同步临界区校验：`permit.toolName === call.toolName`、`permit.argsDigest === canonicalDigest(call.input)`、`permit.policyEpoch === currentEpoch`、`!aborted`；**消费 permit 与获取执行租约在同一无 `await` 同步块内原子完成**，防止同一 permit 被重复消费或取消后仍启动执行。 | 合并后的 `packages/agent-sdk/src/executionPermit.ts`（同步临界区 + 一次性状态位） | 并发重复消费、取消与派发竞态、入参篡改、策略版本递增失效单测（`AC-4`） |
| `INV-4` | **策略单一读取源与实时失效**：同一 `lane` 的暴露面（`exposure`）、工具裁决（`invocation`）、续跑哈希（`authorizationVersion`）与设置页视图必须读取**同一份**生效策略源；任何策略变更必须递增版本/epoch 并广播 `policyAuthorizationChanges` 与 `exposure` 变更。 | `policyRulesRuntime.ts` 单入口 `resolveEffectivePolicyRulesWithOrigin` + `policyIpc.ts` 补齐广播 | 切换 IM 套餐/覆盖规则后，暴露面、续跑哈希、设置页与实时裁决四处对拍一致（`AC-5`） |
| `INV-5` | **异步待办单表真相与事务原子性**（`D-4` 选甲/丙时生效）：待办容量限制（session ≤ 5 / identity ≤ 10）、checkpoint 绑定、完成外发状态与策略失效审计均以 `deferred_todos` / `deferred_execution_results` 同一 SQLite 事务（`runInTransaction`）为唯一真相，不再依赖镜像容量表或空影子表。 | `deferredTodoStore.ts` 事务内 `COUNT(*)` + 合并列；`imPolicyStore.ts` 失效时同步返回真实 `deferred_todos` 的 `todo_id` 列表 | 并发创建待办压测（不变量序列测试验证总数永不超限）、策略变更后审计 `invalidatedTodoIds` 非空且准确匹配（`AC-6`） |
| `INV-6` | **沙箱执行器零旁路**：所有进程执行型工具（`run_shell`、`run_script`）只能通过注入的 `ExecutionSandboxProvider.exec()` 执行，策略层仅消费 provider 声明的 `isolation` 元数据，工具自身不得自称 `sandboxed`。 | `ExecutionSandboxProvider` 接口 + `registeredAgentTurnTools.ts` 统一装配 | 静态检查 `runShellExecutor` / `scriptRunner` 无直调 `child_process.spawn`；伪造输入字段无法把 `isolation` 改写为 `sandboxed`（`AC-7`） |

#### 状态与所有权矩阵

| 状态实体 | 唯一 Writer | 唯一提交点 | 唯一恢复者 / 清理者 | 存储介质 |
|---|---|---|---|---|
| 工具执行一次性凭证 (`ExecutionPermit`) | `SafetyGate`（SDK 内） | `ExecutionPermitStore.consumeAndLease()`（同步无 `await`） | Turn 结束 `finally` / `abort` 信号统一销毁 | 内存（单 Turn 生命周期） |
| 桌面同步确认等待者 (`ToolConfirmWaiter`) | `toolConfirmRegistry.ts` | `agentProtocolIpc.ts` 经 `persistentConfirmationCommit` SQLite 事务 | 启动时 `reconcileConfirmationSubmissions`；超时/取消由 `toolConfirmRegistry` 清理 | 内存 waiter + SQLite `confirmation_submissions` |
| 决策记忆缓存 (`DecisionCacheEntry`) | `DecisionCacheService`（原 `decisionCacheWriter` + `AuditedDecisionCache` 合一） | `sqliteDecisionCache` 事务提交 + 同链路写 `cache.*` 审计 | 启动时 `cacheMaintenance` 清理休眠条目；删会话时清理会话条目 | SQLite `decision_cache` |
| IM 策略快照 (`PolicyBehaviorSnapshot`) | `imPolicyStore.commitImPolicySnapshot` | SQLite 单事务（写快照 + 递增 `epoch` + 失效 `deferred_todos` + 写审计） | 启动时 `legacyImConfigBoundary` 兜底初始化 | SQLite `policy_behavior_snapshots` |
| IM 延迟异步待办 (`DeferredTodo`) | `deferredTodoStore` | SQLite 单事务（校验容量 + 写 todo + 写 checkpoint 引用） | `deferredResumeCoordinator` 恢复派发；到期由 `deferredTodoStore.expireStale` 回收 | SQLite `deferred_todos`（`D-4` 后） |
| 执行沙箱态势 (`ExecutionIsolation`) | `ExecutionSandboxProvider.describe()` | Invocation 装配期只读注入 `ToolExecutionContext` | 无持久状态（每次装配从当前 provider 读取） | 内存只读值对象 |

#### 崩溃窗口与恢复路径
1. **窗口 W1：用户点击桌面确认后、工具启动前进程崩溃** → `confirmation_submissions` 保留已提交回执，内存 `ExecutionPermit` 丢失；重启后 `reconcileConfirmationSubmissions` 核销未闭合记录，已记录的记忆缓存有效，未执行的工具调用不会幽灵重放。
2. **窗口 W2：IM 异步待办写入与容量/checkpoint 之间崩溃** → `D-4` 合并后全部落入单个 `runInTransaction`，要么全提交、要么全回滚，彻底消除「容量占位成功但待办未落库」的半残状态。
3. **窗口 W3：异步待办执行完成后、回推 IM 结果前崩溃** → `deferred_execution_results` 在单事务中同时持久化 `result_json`、`outbox_state = 'pending'` 与 `wake_events`，重启由 `deferredCompletionWakeRecovery` 幂等补发，不重跑工具。
4. **窗口 W4：`safeAtomicWrite` 写临时文件后、`rename` 前崩溃** → 原文件未被破坏；同目录残留 `.sa-tmp-*` 文件不影响下次读取，由临时文件清理逻辑回收。

---

### 2.3 契约卡与目标接口

#### 2.3.1 `ExecutionSandboxProvider`（预留三方沙箱接缝，新增于 `src/shared/security/sandboxProvider.ts`）

```ts
export type ExecutionIsolationMode = 'unsandboxed' | 'sandboxed'

export type SandboxNetworkPolicy = 'none' | 'allowlist' | 'full'

export interface ExecutionIsolationDescriptor {
  /** 只能由受信任的 Provider 声明，禁止从模型入参读取 */
  readonly mode: ExecutionIsolationMode
  /** 例如 'host-unsandboxed' | 'macos-seatbelt' | 'linux-bwrap' | 'docker' | 'e2b' */
  readonly providerId: string
  /** 沙箱允许写入的宿主机映射根路径（unsandboxed 时为空数组） */
  readonly writableRoots: readonly string[]
  /** 沙箱网络策略（unsandboxed 时固定为 'full'） */
  readonly network: SandboxNetworkPolicy
}

export interface SandboxExecRequest {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly stdin?: string
  readonly timeoutMs: number
  readonly signal?: AbortSignal
}

export interface SandboxExecResult {
  readonly exitCode: number | null
  readonly timedOut: boolean
  readonly aborted: boolean
  readonly stdout: string
  readonly stderr: string
}

export interface ExecutionSandboxProvider {
  describe(workDir: string): ExecutionIsolationDescriptor
  exec(req: SandboxExecRequest): Promise<SandboxExecResult>
}
```

- **本期唯一实现**：`UnsandboxedHostProvider`（`electron/runtime/unsandboxedHostProvider.ts`），`describe()` 恒返回 `{ mode: 'unsandboxed', providerId: 'host-unsandboxed', writableRoots: [], network: 'full' }`，`exec()` 复用现有受控输出管道与孤儿进程清理（`processSupervisor` / `boundedOutput`）。
- **策略层信号映射**：`toolCallGate` 自动向 `facts.signals` 注入 `{ kind: 'execution-isolation', mode: descriptor.mode, network: descriptor.network }`。未来接入三方沙箱后，只需在 `defaultRules.ts` 增加规则：`match: { tool: ['run_shell', 'run_script'], signal: 'execution-isolation:sandboxed-offline' } -> allow`，即可零侵入切换。

#### 2.3.2 过渡期 `run_script` 审批线索与 `run_shell` 极简分类契约（取代 6,337 行深度解析）

**（1）`run_script` 源码透传与硬上限契约（依据 `D-1=甲`）**：
- 在 `ApprovalCluePack`（`src/shared/confirmation/types.ts`）扩展可选字段：
  ```ts
  export const SCRIPT_AUTO_REVIEW_MAX_BYTES = 8192

  export interface ApprovalScriptSourceClue {
    readonly language: string
    readonly code: string
    readonly byteLength: number
  }
  ```
- **唯一硬规则**：
  1. `toolCallGate` 不再执行 AST/IR 静态安全分析，仅提取 `{ language, code, byteLength: Buffer.byteLength(code, 'utf8') }` 挂入脚本事实；
  2. 当 `byteLength > SCRIPT_AUTO_REVIEW_MAX_BYTES` 且当前无沙箱时，`toolCallGate` 附加信号 `script-oversize-for-auto-review`，策略层直接判为 `require-confirm(answerer: 'user', cause: 'script-source-exceeds-review-limit')`（桌面弹窗 / IM 转异步待办），**严禁截断源码后送交审批 Agent**；
  3. 当 `byteLength <= SCRIPT_AUTO_REVIEW_MAX_BYTES` 且命中标准档 `auto-evaluator` 时，`agentChannel` 将完整 `scriptSource` 经 `neutralizeFence` 转义后放入 `renderCluePack` 的「不可信证据数据」围栏内交审批 Agent 审阅；审批 Agent 依 `securityApprovalSkill` 判定 `approve | deny | undetermined`（`undetermined` / 超时按既有回退链转人工确认或 IM 异步待办）。

**（2）`run_shell` 极简分类契约（新建 `electron/shell/shellQuickClassifier.ts`，目标 ≤ 150 行）**：

```ts
export type ShellQuickClass = 'simple-readonly' | 'requires-review' | 'hard-blocked'

export interface ShellQuickClassification {
  readonly kind: ShellQuickClass
  readonly normalizedPrefix?: string // 仅在无元字符单条命令时生成，用于会话记忆键
  readonly reasonCode?: 'SHELL_META_OPERATOR' | 'SHELL_DANGEROUS_PATTERN' | 'SHELL_NOT_READONLY'
}
```

- **确定性判定规则（无歧义、单一顺序）**：
  1. 命中极少量宿主毁灭性防呆黑名单（如格式化/清盘、删除根目录、清空用户主目录等明确字面模式）→ `hard-blocked`（`SHELL_DANGEROUS_PATTERN`，桌面仍可由策略决定 deny 或强人工确认，不静默放行）。
  2. 含任何 shell 控制/组合元字符（`|`、`&`、`;`、`>`、`<`、`` ` ``、`$(`、`${`、`\n`、`\r`、PowerShell `|`, `;`, `$(`, `@(`）→ 一律 `requires-review`（`SHELL_META_OPERATOR`），且禁止自动生成宽松前缀记忆。
  3. 拆出首个命令词（含子命令如 `git status/log/diff/branch/show`）命中保守只读白名单（`ls`, `dir`, `pwd`, `echo`, `cat`, `head`, `tail`, `wc`, `which`, `where`, `whoami`, `uname`, `env` 排除，`git status|log|diff|show|branch`, `node -v`, `npm -v`, `python --version`, `rg`, `findstr` 等，**严禁包含 `find`/`sed`/`sort`/`awk`/`xargs`** 这类带执行或就地写参数的命令）且不含越界敏感路径字面量 → `simple-readonly`（若 `D-2` 选乙，则本步直接归入 `requires-review`）。
  4. 其余全部 → `requires-review`（`SHELL_NOT_READONLY`）。

#### 2.3.3 精简版单层 `ExecutionPermit` 契约（合并 `SafetyPermitStore` + `ExecutionAdmissionCoordinator`）

在 `packages/agent-sdk/src/executionPermit.ts` 中合并为单一状态机：
- **绑定键**：`{ invocationId, turnId, toolUseId, toolName, argsDigest, policyEpoch }`，其中 `argsDigest = sha256(stableSerialize(rawInput))`（全仓统一采用单一 `src/shared/stableSerialize.ts`）。
- **状态转移**：`issued` → `leased`（同步无 `await` 原子切换，同时校验 `argsDigest`、`policyEpoch`、`!invalidated`、`!signal.aborted`）→ `settled`。
- **稳定失败错误码**：
  - `PERMIT_MISSING`：未持证调用执行器
  - `PERMIT_ALREADY_CONSUMED`：重复消费同一 permit
  - `PERMIT_ARGS_MISMATCH`：执行入参与审批通过时的 `argsDigest` 不一致
  - `PERMIT_POLICY_STALE`：签发后策略版本/epoch 已递增或被撤销
  - `PERMIT_EXPIRED`：超过 TTL（默认 30s）
  - `PERMIT_CANCELLED`：Turn 已取消

#### 2.3.4 统一路径边界契约（取代 `directoryHandleReader/Writer` + 读写 Permit）

收口到 `electron/pathSecurity.ts`：
- `resolveBoundedReadPath(rawPath, { workDir, allowedRoots, wikiRoots })`：解析规范路径与 `realpath`（处理尚不存在的末尾文件名时回溯最近存在父目录 `realpath`），验证落于 `workDir`、`allowedRoots`（会话已授权目录）或受控 `wikiRoots` 内；越界返回稳定错误码 `PATH_OUTSIDE_BOUNDARY` 或 `PATH_SENSITIVE_ROOT`（供策略层路由为确认或拒绝）。
- `resolveBoundedWritePath(rawPath, { workDir, allowedRoots, wikiRoots })`：同理验证父目录真实路径不逃逸，禁止写入受保护敏感目录（`.ssh`, `.aws`, 系统目录, `userData` 密钥库等）。
- `safeAtomicWrite(targetPath, content, bounds)`：校验边界 → 同目录生成随机临时文件（`O_CREAT | O_EXCL`）→ 写入并 `fsync` → 原子 `rename` 覆盖（不 `spawn` 子进程）。

---

### 2.4 场景矩阵（反例与边界推演）

| 场景 | 涉及模块 | 唯一确定行为 |
|---|---|---|
| **正常：桌面 `run_shell` 执行 `git status`** | `shellQuickClassifier` → `toolCallGate` → `UnsandboxedHostProvider` | `D-2=甲` 时归为 `simple-readonly`，免确认直接执行并落审计；`D-2=乙` 时弹窗确认。 |
| **正常：桌面 `run_shell` 执行 `sed -i 's/a/b/' f.txt` 或 `cat a \| rm -rf b`** | `shellQuickClassifier` → `toolCallGate` | 均归为 `requires-review`（不再产出矛盾的双份 `command-effect`），桌面弹窗展示完整原命令请求确认；标准档若交给审批 Agent，按既有规则裁决。 |
| **正常：无沙箱 `run_script` 执行 ≤ 8KB 脚本（桌面 / IM 标准档）** | `toolCallGate` → `AgentChannel` → `approvalAgent` | 不跑任何 AST 分析，将完整源码经 `neutralizeFence` 包入不可信围栏交审批 Agent 审阅；确认无风险即自动放行，发现敏感路径/外连/混淆即拒绝，拿不准回退人工（桌面弹窗 / IM 异步待办）；严格档一律人工确认。 |
| **边界：无沙箱 `run_script` 执行 > 8KB 超长脚本** | `toolCallGate` → `decide()` | 附加 `script-oversize-for-auto-review` 信号，跳过自动审核助手（绝不截断盲审），直接回退人工确认（桌面弹窗 / IM 异步待办）。 |
| **并发：同一 `list_directory` 执行期间同目录有其他进程新增文件** | `builtinExecutors` → `pathSecurity` + `fs.readdir` | 正常返回目录内容，**不再因 `size/mtimeMs` 变化误报 `read-directory-identity-changed`**，且不再启动子进程。 |
| **并发：同一工具调用的 `ExecutionPermit` 被并发消费两次** | `ExecutionPermitStore.consumeAndLease` | 无 `await` 同步块内仅第一次切换为 `leased`，第二次必然返回 `PERMIT_ALREADY_CONSUMED` 且不调用执行器。 |
| **并发：用户点击批准的瞬间同时触发 Turn 取消或策略套餐切换** | `ExecutionPermitStore` + `policyEpoch` | 取消标记或 `policyEpoch` 递增与 `consumeAndLease` 严格线性化：若先递增/取消，返回 `PERMIT_POLICY_STALE` / `PERMIT_CANCELLED` 且执行器不启动；若已进入 `leased`，取消信号透传至 `SandboxExecRequest.signal` 中止子进程。 |
| **超时：用户未在超时时间内响应确认卡片 / 审批 Agent 超时（30s）** | `toolConfirmRegistry` / `AgentChannel` | 仅保留 `AgentChannel` 单层权威超时（移除 `approvalAgent` 重复 `setTimeout`）；桌面审批 Agent 超时按既有规则回退人工卡片，人工超时按拒绝结束工具调用并返回明确超时原因，释放所有 waiter。 |
| **取消：IM 策略切换时存在 pending 异步待办** | `imPolicyStore` | 同一事务把 `deferred_todos` 中 `state='pending'` 置 `invalidated`，递增 `epoch`，并把真实失效的 `todo_id` 列表写入 `policy_audit_events.invalidatedTodoIds`（不再查空表 `policy_deferred_todos`）。 |
| **重启：迁移后首次启动（含老用户已有 `deferred_todos` 与 `decision_cache`）** | DB Migration + `cacheMaintenance` | `D-4=甲` 时迁移脚本在单事务内把旧 `security_action_intents` 的 `checkpoint_id/revision` 回填到 `deferred_todos`，把 `deferred_completion_outbox` 状态回填到 `deferred_execution_results`，保留所有未完结待办不丢数据；迁移版本仅在事务提交成功后写入。 |
| **重复：同一确认响应 IPC 被前端双击重复提交** | `persistentConfirmationCommit` | 沿用现有 `confirmation_submissions` 幂等提交与单一共享校验 helper，二次提交返回既有回执，不重复写缓存、不重复唤醒执行器。 |
| **乱序：旧确认快照回包晚于新 Turn 投影到达渲染层** | `pendingConfirmStore` | 保持既有 `turnVersion` 单调性校验，丢弃乱序旧快照，确保用户点击前看到的是最新权威参数。 |
| **部分失败：IM 渠道修改规则成功但前端未刷新暴露面** | `policyIpc` → `policyAuthorizationChanges` + `pushExposureToolsChanged` | 写库事务成功后统一触发授权变更与暴露面推送；若推送回调异常仅记日志不回滚已提交策略，下次 `resolveEffectivePolicyRulesWithOrigin` 仍读到最新真源。 |
| **旧数据：老版本已保存的 `script-*` 规则覆盖项存在于 `policy_rules` 或 IM 快照中** | `policyRulesRuntime` + `ToolsSecuritySettingsTab` | 读取生效规则时静默忽略已下线的废弃 `script-*`/`shell-*` 静态分析规则 ID（不抛错、不阻断启动、不在设置页渲染幽灵行），审计历史记录按原样可读回。 |

---

### 2.5 验收映射表（`AC-* ↔ INV-* ↔ D-* ↔ 可达用例`）

> 严禁以“删了多少行代码”作为验收标准；所有 `AC` 均以可观测安全行为、不变量回归与构建门禁验证。

| AC ID | 对应不变量 / 决策 | 可观测验收判据 | 验证方式 / 用例落点 |
|---|---|---|---|
| `AC-1` | `INV-1`, `D-1` | 无沙箱态下，`run_script` 永不无审自动 `allow`：桌面与 `wechat`/`feishu` 标准档对 ≤ 8KB 脚本均将完整源码经 `neutralizeFence` 围栏送审批 Agent 裁决（无风险放行、危险拒绝、拿不准回退人工/异步待办）；> 8KB 脚本不截断且强制直转人工；严格档一律人工确认；老配置残留旧 `script-*` 覆盖 ID 不报错。 | `toolCallGate` + `approvalAgent` 线索包围栏/超长测试 + `defaultRules` / `imPolicyBehavior` 合约测试 + `npm run check:system-invariant-registry` |
| `AC-2` | `INV-1`, `D-2` | 无沙箱态下，`run_shell` 对含管道/重定向/分号/子壳/换行/危险参数（如 `sed -i`、`find -delete`）的命令 100% 归为 `requires-review` 且不产出重复/矛盾信号；`D-2=甲` 时纯只读单命令正常放行；打包检查不再依赖 `web-tree-sitter` 与 3 个 WASM 文件。 | `shellQuickClassifier.test.ts`（含注入 fuzz/边界矩阵）+ `toolCallGate.test.ts` + `npm run build` |
| `AC-3` | `INV-2`, `D-3` | `read_file`/`list_directory`/`grep`/`write_file`/`edit_file` 均拦截符号链接越界、`../` 逃逸与敏感目录访问；`list_directory` 在并发增删文件时不误报且不 spawn 子进程；原子写异常不破坏原文件。 | `pathSecurity.test.ts` + `builtinExecutors` 读写边界与并发列目录测试 |
| `AC-4` | `INV-3` | 单层 `ExecutionPermitStore` 在「重复消费 / 入参篡改 / 策略 epoch 变更 / 取消与派发竞态 / TTL 过期」五类故障注入下均拒绝执行且返回稳定错误码，执行器调用次数恒为 0。 | `packages/agent-sdk/src/executionPermit.test.ts`（含随机操作序列 + 状态不变量断言，符合 `testing-guide.md` §2） |
| `AC-5` | `INV-4`, `D-5` | 修改桌面或 IM 策略套餐/规则后，暴露面、续跑哈希、设置页显示与实时工具裁决四者 100% 一致；IM 页签不再串显桌面覆盖；设置页审计筛选可查出 `policy.execution-veto` 与 `deferred-approval.*`；`automation` 审计事件 `policyDomain === 'automation'`；`i18n:check:strict` 通过。 | `policyRulesRuntime.test.ts` + `agentProtocolIpc` / `policyIpc` 测试 + `ToolsSecuritySettingsTab.test.tsx` + `npm run i18n:check:strict` |
| `AC-6` | `INV-5`, `D-4` | （`D-4=甲/丙` 时）并发创建异步待办的随机序列测试中，活跃待办数恒不超限（session ≤ 5 / identity ≤ 10）；策略变更失效待办时，`policy_audit_events.invalidatedTodoIds` 精确等于实际失效的 `deferred_todos` 集合；含旧表数据的数据库迁移测试幂等通过且不丢未完结待办。 | `deferredTodoStore` 不变量随机序列测试 + `imPolicyStore.test.ts` + DB 迁移升级回归测试 |
| `AC-7` | `INV-6` | `run_shell` 与 `run_script` 均通过 `ExecutionSandboxProvider.exec()` 执行；mock 一个 `mode: 'sandboxed', network: 'none'` 的测试 provider 时，策略层按沙箱规则放行；工具入参中伪造 `executionIsolation` 字段无法影响策略判定。 | `sandboxProvider.test.ts` + `toolCallGate` 沙箱态势注入测试 |
| `AC-8` | 全链路收口 | 全量定向安全测试、`npm run typecheck:renderer`、`npm run typecheck:shared`、`npm run check:system-invariant-registry`、`npm run check:no-nul`、`npm run build` 全部通过（全量 `npm test` 需在最终验收前对比既有已知基线失败集，确认零新增失败）。 | CI 级本地命令复现 |

---

### 2.6 分阶段迁移与回滚设计（无任务复选框；每阶段独立编译、验收、可回退）

> 规则门禁：`D-1`～`D-5` 与界面归属卡 A/B 均已由项目负责人批准（2026-11-29，全部采纳方案甲），Stage 0～Stage 4 均可按序拆入独立执行计划并推进实施。

#### Stage 0：修真 Bug + 清理零生产调用死代码（零风险基线清理）
- **输入**：`main` `8b59a4c8` 基线代码。
- **核心动作**：
  1. 修复 `F-06` 中全部无决策争议的内部缺陷：`policyRulesRuntime.ts:loadEffectivePolicyRules` 委托 `resolveEffectivePolicyRulesWithOrigin`；修复 `agentProtocolIpc.ts:76-105` 续跑快照漏算 `imPolicyBinding`；`policyIpc.ts` 写后补发 `policyAuthorizationChanges` 与 `pushExposureToolsChanged`；修复 `toolCallGate.ts:1265` `automation` 审计域错记；修复 `imPolicyStore.ts:114` 从真实 `deferred_todos` 采集 `invalidatedTodoIds`。
  2. 删除 `F-03`/`F-04`/`F-07` 已核实 0 生产调用的死代码与死导出：`electron/writeSafety/*`、`electron/toolWriteConflict.ts`、`electron/tools/agentSdkTurnDispatch.ts` 等 4 文件旧 coordinator 闭环、`electron/confirmation/safetyRecheck.ts`、`src/shared/policy/imChannelContract.ts`、`electron/confirmation/decisionCache.ts`、`electron/confirmation/deferredApprovalCachePolicy.ts`、`electron/confirmation/confirmCardPayload.ts`、`electron/confirmation/shellConfirmationAdapter.ts`、`electron/confirmation/confirmationAuthorizationRegistry.ts`（及 `recordUserAnswerToCacheWithPermit`）、前端 5 个孤儿文件。
  3. 将 3 个误入主进程编译目录的测试/基准文件（`remoteAsyncApprovalAcceptanceMatrix.ts`、`securityTaskSet.ts`、`imChannelTestUtils.ts`）移至测试辅助目录或测试文件内，确保不再打进 `dist-electron/`。
  4. 归置 `docs/develop/` 根目录 21 份历史阶段件并移除 `in-flight/` 下重复旧副本（单独文档提交，遵循「文档与代码分开提交」纪律）。
- **出口证据**：定向测试集 + `build:electron:incremental` + `typecheck:renderer` + `check:system-invariant-registry` 全绿。
- **可回退实体**：纯 Git commit 级回退，零数据库或配置文件格式变更。

#### Stage 1：裁减 `run_script` 与 `run_shell` 静态分析代偿层（依赖批准 `D-1`、`D-2`）
- **输入**：Stage 0 合入后的干净基线 + `D-1`、`D-2` 裁决结果。
- **核心动作**：
  1. 下线 `run_script` 静态分析 7 文件（`scriptContentSecurity.ts`、`scriptParserService.ts`、`scriptIr/*`、`scriptPathFacts.ts`、`scriptAnalysisExtractor.ts`），精简 `defaultRules.ts` 中 15 条 `script-*` 静态规则与 `imPolicyBehavior.ts` 中的 `certified-clean-script` 映射为基于 `execution-isolation` 的简洁规则（按 `D-1=甲`：标准档 `auto-evaluator`、超 8KB 直转人工、严格档人工确认），并在 `agentChannel.ts` / `approvalAgent.ts` 补齐 `scriptSource` 围栏透传与 8KB 不截断硬上限，同步兼容老配置残留的废弃规则 ID。
  2. 新增 `electron/shell/shellQuickClassifier.ts`（按 `D-2`），替换 `analyzeShellCommand` / `bashCommandFacts` / `powershellCommandFacts` / `shellPathAnalysis` / `shellSecurity` / `commandSequenceExtractor` / `shellEffectFacts` 等重型解析模块，消除 4–6 次重复解析与双份矛盾 `command-effect`。
  3. 从 `package.json`、`electron-builder` 配置及构建脚本中移除 `web-tree-sitter`、`tree-sitter-bash`、`tree-sitter-powershell`、`tree-sitter-python`、`resources/tree-sitter`、`scripts/check-treesitter-wasm.mjs`、`scripts/probe-treesitter.mjs`、`scripts/generate-shell-golden-samples.mjs`，并同步移除 `scripts/after-pack.cjs:167-190` 的 tree-sitter 资产哈希校验（保留 `typescript` 依赖供 `scriptRunner.ts` 转译 TS 脚本）。
  4. 同步删除上述被裁模块的专属内部单元测试与 `electron/shell/testdata/golden/shell/` 夹具，补足 `AC-1`、`AC-2` 行为边界回归测试。
- **出口证据**：`AC-1`、`AC-2` 全部用例通过；`npm run build` 成功且产物不含 `tree-sitter` WASM。
- **可回退实体**：单个独立分支/提交集合，可整段 `git revert`；无 DB schema 变更。

#### Stage 2：退掉子进程目录锁与重型 Permit/Recheck 链（依赖批准 `D-3`）
- **输入**：Stage 1 基线 + `D-3` 裁决结果。
- **核心动作**：
  1. 取消 `directoryHandleReader.ts`、`directoryHandleWriter.ts`、`readConfirmationRegistry.ts`、`readConfirmationFlow.ts`、`readExecutionBoundary.ts`、`readExecutionPermit.ts`、`readPermitExecutor.ts`、`writeExecutionPermit.ts`、`writePermitExecutor.ts`、`readPathFacts.ts`、`writePathFacts.ts`、`pathClassifier.ts`、`readRegisteredTools.ts`、`writeFileRegisteredTools.ts`、`readPolicyV1.ts` 中的冗余层，所有文件读写统一经 `electron/pathSecurity.ts` + `safeAtomicWrite.ts` 做边界与原子写保护（保留 wiki 挂载锚点与敏感根目录规则并并入 `pathSecurity.ts`）。
  2. 将 SDK 侧 `SafetyPermitStore` + `ExecutionAdmissionCoordinator` 合并为单层 `packages/agent-sdk/src/executionPermit.ts`（含 `INV-3` 同步原子临界区），移除未投产的 `ApprovalFactStore` 与内存版 `ConfirmationCommit` 类；下线未接线的 `executionAuthorizationCheck.ts`（迁移 `ExecutionVetoFailureClass` 类型到 `src/shared/confirmation/types.ts`）以及重型 `factsCompleteness` / `factsSupplement` / `recheckInvocationFacts` 链路。
  3. 同步更新 `src/shared/security/systemInvariantRegistry.ts`（保持 `SYS-*` 登记与新单层 Permit 实现一致并通过 `check:system-invariant-registry`）。
- **出口证据**：`AC-3`、`AC-4` 全部用例通过（含 `executionPermit` 随机操作序列不变量测试）。
- **可回退实体**：独立提交集合，无持久化变更，可整段 `git revert`。

#### Stage 3：核心审核收口、UI 微调与异步审批表精简（依赖批准 `D-4`、`D-5`）
- **输入**：Stage 2 基线 + `D-4`、`D-5` 裁决结果。
- **核心动作**：
  1. **闸门与微文件收口**：拆分 `toolCallGate.ts`（瘦身后控制在 ~250–350 行主干 + 清晰子模块）；合并微文件（`confirmationTimeout`、`auditFactId`、`approvalToolset`、`cacheMaintenance`、`fallbackReason`、`policyBehaviorVersion` + `imPolicyBehaviorResolvers`）；收口 Cache（6→2 文件，消除 `securityIpc` 绕过）与 Audit（6→3 文件，消除 `AuditSink` 双重定义）；合并飞书/微信确认提交器、取消 `AgentChannel` 与 `approvalAgent` 双重 `setTimeout`、统一全仓 `stableSerialize` 与 `PolicyDomain`。
  2. **前端确认卡与设置页**（须获批 `D-5` 与界面归属卡 A/B，且过 `$impeccable` 检查点 A/B）：拆分 `ToolsSecuritySettingsTab.tsx` 为 Policy / Memory / Audit 三子模块；修复 IM 规则串显与补齐审计事件筛选枚举；移除 `security:get-settings-model` 未消费字段与 `securityDeps()` 动态 import；收敛 `ToolCallCard.tsx` 9 类确认卡分发并下沉 `MemoryTierSelect`；按界面归属卡 A 精简 `ScriptConfirmCard` / `ShellConfirmCard`。
  3. **异步审批持久化收敛**（仅当 `D-4` 选甲/丙时执行）：
     - **迁移算法与事务边界**：新增单一版本化 SQLite 迁移（在 `runInTransaction` 内执行）：① 为 `deferred_todos` 增加可空列 `checkpoint_id`、`checkpoint_workflow_revision`，从 `security_action_intents` 回填；② 为 `deferred_execution_results` 增加 `outbox_state` 列，从 `deferred_completion_outbox` 回填；③ 归档/删除 `deferred_todo_capacity_reservations`、`security_action_intents`、`security_action_intent_outbox`、`deferred_completion_outbox`、`policy_deferred_todos` 5 张表；④ 仅在全事务提交成功时写入 schema 版本标记（失败整事务回滚，不写完成标记）。
     - 同步折叠 `deferredApprovalAdapter.ts` + `deferredTodoAdmission.ts` 进 `imDeferredApprovalProducer.ts`，删除 `deferredTodoCapacity.ts`、`securityActionIntentStore.ts`、`securityActionIntentRecovery.ts`。
- **出口证据**：`AC-5`、`AC-6`（若含迁移）通过 + `npm run i18n:check:strict`。
- **可回退实体**：代码结构与 UI 部分可独立 `git revert`；若执行了 SQLite 迁移，回退旧版客户端需配合迁移前数据库自动备份文件恢复（迁移器启动前须拷贝 `spaceassistant-data.db.bak-pre-v<N>`）。

#### Stage 4：抽象 `ExecutionSandboxProvider` 接缝（为三方沙箱接入就绪）
- **输入**：Stage 3 收口基线。
- **核心动作**：
  1. 落地 `src/shared/security/sandboxProvider.ts` 契约与 `electron/runtime/unsandboxedHostProvider.ts` 默认实现。
  2. 将 `runShellExecutor.ts` 与 `scriptRunner.ts` 统一改为经 `ExecutionSandboxProvider.exec()` 执行；`invocationAssembler.ts` 注入当前 provider，`toolCallGate.ts` 自动注入 `execution-isolation` 信号。
  3. 在 `defaultRules.ts` 中固化基于 `execution-isolation` 的规则骨架（未沙箱化走过渡规则，沙箱化规则由 `AC-7` mock provider 验证可达）。
- **出口证据**：`AC-7`、`AC-8` 全通。
- **可回退实体**：纯代码抽象层提交，无持久化改动，可独立 `git revert`。

---

## 附录【机｜人工可跳过】

### A. 业务词 ↔ 内部词对照表（遵循 R6）

| 业务词（用于第 0 层与对外沟通） | 内部词 / 符号 |
|---|---|
| 命令行执行 | `run_shell` 工具 |
| 脚本执行 | `run_script` 工具 |
| 自动审核助手 | `approvalAgent` / `AgentChannel`（审批 Agent） |
| 微信与飞书渠道 | `wechat` / `feishu` lane（IM 域） |
| 桌面端 | `desktop` lane |
| 自动化任务 | `automation` lane |
| 静态解析器 / 语法树依赖包 | `scriptContentSecurity`、`scriptIr`、`analyzeShellCommand`、`web-tree-sitter`、`tree-sitter-*` |
| 独立子进程锁目录 | `directoryHandleReader.ts`、`directoryHandleWriter.ts` |
| 复杂读写凭证 | `ReadExecutionPermit`、`WriteExecutionPermit`、`ReadConfirmationRegistry` |
| 常规路径边界检查 | `electron/pathSecurity.ts`（`realpath` + 前缀校验）+ `safeAtomicWrite.ts` |
| 异步审批 | IM `deferredApproval` / `deferred_todos` 链路 |
| 安全套餐 / 档位 | `PolicyPackage`（`strict` / `standard` / `loose` / `custom`） |
| 沙箱隔离状态 | `ExecutionIsolationDescriptor`（`sandboxed` / `unsandboxed`） |

### B. 事实取证命令包（基线 `8b59a4c8`）

```powershell
# 1. 验证基线提交
git rev-parse --short HEAD

# 2. 验证受影响的默认规则（script / shell / read / write）
git grep -n "id: '.*\(script\|shell\|read\|write\)" src/shared/policy/defaultRules.ts

# 3. 验证零生产调用的死模块（仅统计非 test 文件）
git grep -n -E "claimWritePath|checkWritePathConflict|isSafetyRecheckAllowed|createAgentSdkTurnDispatch|validateImChannelContract|LegacyExemptionAdapter|inspectRemoteAsyncApprovalAcceptanceMatrix|SECURITY_TASKS|recoverSecurityActionIntents|checkExecutionAuthorization" -- electron src packages ":(exclude)*test*"

# 4. 验证 tree-sitter 是否有安全审核之外的其他消费者
git grep -n "tree-sitter\|web-tree-sitter" -- electron src packages scripts ":(exclude)*test*"

# 5. 验证设置页审计枚举与核心类型的差集
git grep -n "AUDIT_EVENT_KINDS" src/renderer/components/Config/ToolsSecuritySettingsTab.tsx
```

### C. 待定项与未验证项清单

| 编号 | 待定 / 未验证内容 | 影响面 | 拍板 / 验证责任人 |
|---|---|---|---|
| `U-01` | 按 `D-1=甲` 上线后，审批 Agent 对常规小脚本的真实回退率与误拒率是多少？ | 若误拒率偏高，后续仅需微调 `securityApprovalSkill` 提示词口径，不涉及架构返工 | Stage 1 上线后通过安全审计日志观测 |
| `U-02` | 线上仍停留在需迁移旧 `shellConfig.trustedCommands` / `im-v1.6` 版本的活跃用户占比是多少？ | 决定 `D-4` 及后续旧迁移器退场时机 | 项目负责人拍板 `D-4`（`D-4=甲` 已规避此风险） |
| `U-03` | 未来首选对接的三方沙箱形态是「本机 OS 沙箱（Seatbelt / bwrap / AppContainer）」还是「容器/云沙箱（Docker / E2B）」？ | 仅影响未来新项目实现 `ExecutionSandboxProvider`，不阻断本期任何阶段（本方案 `ExecutionSandboxProvider` 接口同时兼容两类形态） | 项目负责人后续立项时决定 |
| `U-04` | 历史遗留的全量 `npm test` 基线失败（见 `security-policy-phase5-test-record.md` 记录的 12 文件环境/路由失败）在当前 `8b59a4c8` 上是否已全部修复？ | 决定最终全量测试验收基线口径 | 实现 Agent 在 Stage 0 收尾时实跑确认基线 |

### D. 交付前自检核验记录

- **通用层八条（元指南 §11）**：
  1. 第 0 层 5 条决策均含六要素（背景、选项、后果、可逆性、依据强度、推荐与默认），单条可独立裁决。
  2. 第 0 层裁决正文全部使用业务语言，零代码标识符、模块名、内部编号（内部索引仅放行末「下钻」）。
  3. 第 0 层明确界定了「不需要你决定（Agent 负责）」清单，可由证据核实的事实（如 `tree-sitter` 与 `typescript` 消费者边界）均已当场查清，未包装成决策。
  4. 事实卡 `F-01`～`F-07` 均带基线提交 `8b59a4c8` 与可复现 `git grep` 命令，且附完整绕过通道清单。
  5. 所有强断言（原子消费 permit、事务迁移、失效审计一致）均同行给出机制与验证点（`INV-1`～`INV-6`）。
  6. 未验证项与假设全部显式收敛在附录 C，并标明影响与责任人。
  7. 裁决条目均已按 R7 改写为「用户/数据上可见的表现」，无内部命题名。
  8. 所有涉及界面、数据迁移、外部渠道行为的变更均已升为 `D-1`～`D-5` 交人批，无一以「推荐默认值」绕过；且不新增任何设置开关（符合 I6/I7）。
- **方案特有九条（技术方案指南附录）**：
  1. 模型卡齐备（不变量、状态唯一所有权矩阵、4 个崩溃窗口恢复路径）。
  2. 契约卡文档内闭合（类型形状、缺省值、稳定错误码、`shellQuickClassifier` 单一顺序规则无二选一）。
  3. 验收映射表 `AC-1`～`AC-8` 全为行为级可达用例，覆盖并发/竞态/超时/取消/重启/重复/乱序/旧数据。
  4. Stage 0–Stage 4 均明确定义输入、输出、迁移事务边界与可回退实体。
  5. 排除方案 §1.4 明确写出三个被排除方向及理由。
  6. 待定项已显式化（附录 C）。
  7. 本文不含任何进度复选框或任务状态维护约定。
  8. 既有界面微调已附完整 5 行界面归属卡（卡片 A / 卡片 B），须随 `D-5` 获批后方可执行（实现期另过 `$impeccable` 检查点 A/B）。
  9. 需求外扩声明已在 §1.2 逐条列出并绑定至对应决策项。
