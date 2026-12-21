<p align="center">
  <a href="./public/icon.png"><img src="./public/icon.png" width="92" height="92" alt="浑天 Huntian 应用图标，点击查看原图"></a>
</p>

<h1 align="center">浑天 Huntian</h1>

<p align="center">
  <strong>SSH 终端、SFTP 与机队管理，内置浑天 Agent。</strong><br>
  Windows · macOS · Linux
</p>

<p align="center">
  <a href="https://github.com/gaodeyang/huntian/releases/latest"><strong>下载桌面版</strong></a> ·
  <a href="#start">首次连接</a> ·
  <a href="#agent">浑天 Agent</a> ·
  <a href="#fleet">机队发布</a> ·
  <a href="#recovery">失败恢复</a> ·
  <a href="#data">数据与隐私</a> ·
  <a href="#build">源码运行</a>
</p>

订单服务刚升级，进程还在运行，健康检查却返回 `503`。你可以在终端里查看日志，让浑天 Agent 对照报错提出下一项检查，再交给机队分批执行：先跑一台、查看结果，再决定是否放行其余主机。

[![浑天工作台设计示意：左侧是主机列表，中间是订单服务日志，右侧是 Agent 等待审批的 Redis 检查](./.github/assets/readme/agent-preview.png)](./.github/assets/readme/agent-preview.png)

*工作台设计示意，使用模拟数据。图中 Redis 连通性检查仍在等待批准，尚未执行。点击图片可查看原图。*

**不配置 AI 也能使用终端、SFTP、监控，以及手工编排的机队发布。** 需要模型的是对话分析、让 Agent 起草方案和按架构配置等任务。

| 你想做什么 | 从哪里开始 | 执行前要确认什么 |
| --- | --- | --- |
| 登录一台服务器，传文件、改配置 | [主机与终端](#start) | 主机指纹、账户和文件路径 |
| 分析日志或截图，找出可能的原因 | [AI 助手](#agent) | 会话范围、发给模型的内容和工具权限 |
| 把同一套步骤发布到多台主机 | [机队 → 规划发布](#fleet) | 实际名单、命令、批次与失败策略 |
| 让不同机器满足各自的软件和服务要求 | [机队 → 架构](#architecture) | 每台机器的职责，以及允许 Agent 操作的范围 |
| 接入其他 Agent、MCP 或插件 | [扩展与数据边界](#extensions) | 谁提供工具、谁执行、谁能读到结果 |

<a id="start"></a>
## 安装与首次连接

从 [GitHub Releases](https://github.com/gaodeyang/huntian/releases/latest) 的 **Assets** 选择安装包。只使用桌面版不需要安装 Node.js。

| 平台 | 架构 | 怎么选 |
| --- | --- | --- |
| Windows | x64 | 一般选安装版 `.exe`；文件名含 `portable` 的是便携版，另有 `.zip` |
| macOS | Apple Silicon `arm64`、Intel `x64` | 按芯片选择对应的 `.dmg`，也可下载 `.zip` |
| Linux | x64、arm64 | 按发行版选择 `.deb`、`.rpm`、`.pacman`，或使用 `.AppImage` |

> [!IMPORTANT]
> **从旧版升级到 v1.7.0 前**：这一版将云同步界面替换为「本地备份」，但已开启的自动同步仍会按原配置运行。如需关闭同步或解除账号绑定，请先在旧版操作。升级不会删除云端副本。详见 [v1.7.0 发布说明](.github/release-notes/v1.7.0.md)。

### 先连一台测试机

1. 在 **主机 → 新建主机** 中选择 SSH，填写名称、地址、端口、用户名和认证方式。下面用 `web-01` 作为名称，放在 `staging/web` 分组。
2. 点击 **连接**。首次连接时，用服务器控制台或管理员提供的指纹核对主机身份。已有指纹发生变化时，先查明原因，再更新「已知主机」。
3. 在终端运行 `hostname` 确认目标。打开 **文件传输**，检查远端路径是否与预期一致。没有测试机也可以先打开本地终端体验标签页和分屏。

如果已有一批主机，可以使用 CSV 模板批量导入，也可以从 SecureCRT、Xshell、MobaXterm 等导入会话。建议先核对一台机器的认证、跳板和代理配置，再批量连接。

### 主机台账 · 浅色与深色

| [浅色工作台](./.github/assets/readme/hosts-light.png) | [深色工作台](./.github/assets/readme/hosts-dark.png) |
| :---: | :---: |
| [![浅色主机台账，按分组和主机卡片浏览](./.github/assets/readme/hosts-light.png)](./.github/assets/readme/hosts-light.png) | [![深色主机台账，左侧可切换机队、监控、脚本和日志](./.github/assets/readme/hosts-dark.png)](./.github/assets/readme/hosts-dark.png) |

*桌面应用截图，使用示例主机。可在设置中选择浅色、深色或跟随系统，终端配色可单独指定。*

<details>
<summary><strong>工作台速查：连接、文件、监控和脚本</strong></summary>

| 区域 | 用法 |
| --- | --- |
| 主机台账（Vault） | 用分组和标签整理主机；在钥匙串、代理、已知主机和端口转发中管理连接所需的配置。 |
| 终端 | 支持 SSH、Mosh、Telnet、串口和本地 Shell。用多个标签和水平、垂直分屏对照不同机器的输出。 |
| SFTP | 用双栏浏览本地和远端目录，上传、下载、编辑文件，在传输中心查看进度。关闭应用前检查未完成的传输。 |
| 监控 | 对照 CPU、内存、磁盘和网络指标，再进入对应终端排查。指标不可用时，不能把缺失值当成零。 |
| 脚本与笔记 | 将常用操作整理成脚本，把维护说明写进笔记。连接后会自动运行的脚本可在「主机详情 → 自动化」核对。 |
| 语言 | 支持简体中文、繁體中文、English、Español、Русский。 |

**分组也影响上下文。** `staging/web` 和 `staging/db` 的顶层分组都是 `staging`，而 `prod/web` 属于 `prod`。机队视图和 Agent 的环境记忆会用到这层划分。它不能代替服务器端的账户与访问控制。

</details>

<a id="agent"></a>
## 浑天 Agent：为什么服务在运行，健康检查却返回 503？

### 连接模型

打开 **设置 → AI → 提供商**，添加并启用提供商，填写所需的 Base URL、API Key 和默认模型，点击 **检测**。如果是兼容接口，先确认服务端支持的协议；OpenAI 兼容接口可选择 **Chat Completions** 或 **Responses**。

回到 `web-01` 终端，打开 **AI 助手**，选择浑天和刚配置的模型。第一次使用建议选 **观察**。要让 Agent 调用工具，模型和网关都必须支持工具调用；检测连通不代表工具调用和视觉输入都可用。

### 第一步：先看证据，不做变更

回到开头的订单服务。`systemctl status` 显示 `active (running)`，但 `web-01` 的日志里有三条值得对照的记录：

```text
14:32:06 INFO   HTTP server listening on :8080
14:32:08 WARN   Redis connection timed out after 3s
14:32:09 ERROR  GET /health → 503 (3004 ms)
```

选中这段终端输出发给助手，然后提问：

```text
只看当前终端 web-01 的输出，不运行命令，不修改文件。
请分开列出：已经证实的事实、还不能确定的原因、下一项检查。
解释为什么进程在运行，健康检查仍然会失败。
```

| 判断 | 这段日志能支持的结论 |
| --- | --- |
| 事实 | 服务已监听 `8080`；Redis 连接超时，随后健康检查耗时约 3 秒并返回 503。 |
| 假设 | 两次耗时接近，值得检查健康端点是否依赖 Redis。还不能断定 Redis 已宕机，也可能是连接地址或网络路径有误。 |
| 下一项检查 | 核对应用实际使用的 Redis 地址，从 `web-01` 测试连通性，再和另外两台机器对照。 |

**为什么观察模式下连 `ss -lnt` 都可能不能运行？** 浑天按工具能力判断权限。读取终端已有输出用的是 `terminal_read_context`，通过 SFTP 读取文件用的是 `sftp_read_file`；通用命令执行器 `terminal_execute` 能改变系统，即使本次命令只是查询，也按可写能力处理。

### 第二步：决定允许什么

在 **设置 → AI → 安全** 查看权限与已有放行规则。下表是内置 Agent 的**默认行为**，具体调用还要看工具自检、规则、计划授权和执行层限制。

| 模式 | 默认行为 | 适用场景 |
| --- | --- | --- |
| 观察 | 允许读取，阻止一般写操作 | 第一次接触一台机器、分析已有输出 |
| 确认 | 一般写操作先询问；匹配已保存的放行规则时可能不再弹卡 | 排查需要运行命令，或准备变更 |
| 自动 | 默认允许执行，明确禁止的操作仍会被拦截 | 已明确限制账户权限和目标范围的受控环境 |

在测试机上切换到 **确认**，可以继续问：

```text
只从 web-01 检查已确认的测试 Redis 地址。先展示目标和检查命令，
不要输出密码，不要重启服务。如果缺少地址或需要认证，请停下来说明。
```

审批时看清**目标、完整命令和参数**。只打算执行一次时选「允许」；「始终」可能保存可在后续会话匹配的规则。若只需要补充信息，回答问题不等于批准执行。要中止当前回合，可使用停止按钮或 `/stop`；停止不能撤销已生效的远程操作。

### 第三步：把修复建议变成可审阅的计划

如果比对后确认 `web-01` 仍在使用旧的 Redis 地址，可以要求先出计划，把变更和验收拆开：

```text
只为 web-01 提出修订计划，先不执行。列出旧地址、新地址、备份位置、
配置检查方式和失败后的处理办法，不要展示凭据。
说明服务如何加载新配置。变更后先检查 /health，再验证订单查询。
```

内置 Agent 可用 `plan_propose` 提交计划。审批卡按步骤展示目标、调用参数和依赖，你可以批准、拒绝或编辑。拒绝前置步骤时，依赖它的步骤也会被拒绝。**待办清单只是记录进度；只有计划审批会为相应的操作签发授权。**

<details>
<summary><strong>运行原理：一次回答为什么可能要等多次模型请求？</strong></summary>

```mermaid
flowchart TD
    request["用户消息、终端范围、附件"] --> context["准备上下文与本步工具声明"]
    context --> model["请求模型，接收流式响应"]
    model --> choice{"模型返回什么？"}
    choice -->|"最终文本"| reply["显示回答，结束回合"]
    choice -->|"工具调用"| check["按调用 ID 解析参数，检查工具是否可用"]
    check -->|"可用"| policy["检查计划、权限与审批"]
    policy -->|"允许"| execute["执行工具"]
    check -->|"参数错误或不可用"| result["按原调用 ID 回填结果或错误"]
    policy -->|"拒绝"| result
    execute --> result
    result --> more{"未取消且还有步数？"}
    more -->|"是"| context
    more -->|"否"| stop["停止本轮"]
```

例如第一次请求让模型决定先读终端，第二次根据报错请求配置文件，第三次才有足够信息回答。模型也能在一次响应中提出多个调用。**模型步数、工具次数和操作的主机数是三个不同的数字。** 普通本地工具按顺序处理；机队一个步骤内的多台主机则可以受限并发。

实现：[回合生命周期](infrastructure/ai/harness/agentRuntime.ts) · [内置循环](infrastructure/ai/harness/turnDrivers/policyOps/policyOpsLoop.ts) · [模型协议转换](infrastructure/ai/harness/turnDrivers/policyOps/modelAdapter.ts) · [工具执行器](infrastructure/ai/harness/turnDrivers/policyOps/toolExecutor.ts)

</details>

<details>
<summary><strong>权限详解：什么能拦住一次命令？</strong></summary>

下面是普通交互式对话的路径。计划处于活动状态时，计划中间件会先拦截模型直接提出的一般写操作。调度器重放批准步骤时会携带计划授权，仍要进入权限引擎。

```mermaid
flowchart TD
    self{"工具自检"} -->|"禁止"| block["拒绝"]
    self -->|"通过或要求询问"| deny{"命中拒绝规则？"}
    deny -->|"是"| block
    deny -->|"否"| hard{"自检要求询问？"}
    hard -->|"是"| direct["必须展示审批卡"]
    hard -->|"否"| rules["按顺序查找首个匹配项"]
    rules -->|"1. 询问规则"| gate["进入常规审批入口"]
    rules -->|"2. 允许规则或计划授权"| pass["继续执行层检查"]
    rules -->|"3. 都未命中"| mode["按模式决定拒绝、询问或放行"]
```

常规审批入口先检查已保存的放行规则，不匹配才显示审批卡。**自检要求询问时，不能用已保存的规则跳过审批。** 例如，过去允许过某类命令，今天新增了一条匹配的拒绝规则，那条命令仍会被拦下。

| 机制 | 具体效果 |
| --- | --- |
| 计划授权 | 绑定计划、步骤及冻结调用的摘要。多机操作按目标分别签发；修改命令、目标或发布策略会使原授权失效。 |
| 会话范围 | 终端工具还会校验目标会话。审批无法让不存在的连接恢复，也无法让远端账户自动获得管理员权限。 |
| 工具分组 | 控制模型能看到、请求哪些工具，不替代执行时的权限检查。 |

实现：[计划限制](infrastructure/ai/harness/middleware/planModeMiddleware.ts) · [权限引擎](infrastructure/ai/harness/policy/permissionEngine.ts) · [审批入口](infrastructure/ai/shared/approvalGate.ts) · [计划授权](infrastructure/ai/harness/policy/planApproval.ts)

</details>

<details>
<summary><strong>审批卡与计划：切换会话、拒绝、编辑、停止分别会怎样？</strong></summary>

```mermaid
flowchart TD
    proposal["提交计划"] --> pending["等待逐步审批"]
    pending -->|"有编辑或尚未决定"| pending
    pending -->|"全部拒绝"| rejected["不执行"]
    pending -->|"其余步骤已批准"| run["按依赖执行"]
    run -->|"执行结束"| done["检查步骤结果及业务证据"]
    run -->|"失败策略为暂停"| held["保留已经执行的结果"]
    held -->|"可恢复且用户选择恢复"| pending
    held -->|"结束旧计划"| closed["不再执行剩余步骤，不自动回滚"]
```

交互注册表按 `interactionId` 记录待处理请求，计划存储按步骤记录决定。卡片重新挂载时可以找回仍待处理的请求，历史消息里的 `running` 字样本身不构成授权。已处理请求上的重复点击不会再提交一次。

- `ask_user` 可提出单选、多选或表单问题。选择稍后回答时，问题可以留到下一轮；模型不能把它当成已经回答。
- 审批有空闲期限和最长等待期限。审阅操作可延长空闲窗口，但不会无限等待，也不会因超时自动批准。
- 一轮审批结束后仍有未决定的步骤，应用可再次展示审批卡。重新询问的轮数有限，不会无限弹窗。

实现：[交互注册表](infrastructure/ai/shared/interaction/gate.ts) · [超时策略](infrastructure/ai/shared/interaction/timeout.ts) · [计划存储](infrastructure/ai/harness/policy/planStore.ts) · [停止入口](infrastructure/ai/harness/agentStop.ts)

</details>

<a id="fleet"></a>
## 机队：先在一台机器上验证，再决定是否继续

打开 **机队 → 拓扑**。图上的主机、分组、跳板链和代理来自台账；同网段关系按 IPv4 `/24` 推断。**拓扑没有主动扫描网络，也不能证明两台机器之间可达。** 一台主机属于多个集群时仍只画一次。

在画布空白处移动节点只调整布局。把主机拖进分组或集群区域并确认，则会修改分组归属或成员名单。只想改变本次发布范围时，用「设为目标」「把这些设为目标」或「排除」。

[![机队编排设计图：拓扑中的主机、分组与跳板链，右侧为步骤、批次和备份还原设置](./.github/assets/readme/fleet-composer-preview.png)](./.github/assets/readme/fleet-composer-preview.png)

*机队编排设计稿，使用模拟数据。左侧核对机器关系，右侧配置发布步骤。图中是 Nginx 升级示意，下面用不改配置的健康检查演练同一套流程。*

### 示例：在三台测试机上分批检查 Web 服务

假设 `staging/web` 下有 `web-01`、`web-02`、`web-03`。三台测试机都有 `curl`，且本机 `http://127.0.0.1:8080/health` 应返回 HTTP 200。下面的演练只发起健康检查，不安装软件，也不重启服务。请先把路径换成你有权检查的测试端点。

1. 在 **机队 → 规划发布** 选择 `staging/web`。核对预览中恰好是这三台，排除不应参与的主机。
2. 添加一个「命令」步骤，标题填「检查本机健康端点」，命令填入下方内容。它适用于带 POSIX Shell 的主机，返回码不是 200 时会以非零状态结束。
3. 策略选 **分批**，将 `web-01` 设为**金丝雀**（单独先跑的首批），每批主机数填 `2`，批次之间的闸门选 **问我**，失败时选 **暂停并等我**。
4. 点击 **开始发布**，核对审批卡里的目标和命令，再提交决定。第一台通过后，你可以放行其余两台，也可以停在这里。

```sh
code=$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/health) &&
printf 'health: HTTP %s\n' "$code" && test "$code" = 200
```

```mermaid
flowchart TD
    approved["批准检查三台测试机"] --> first["首批：web-01"]
    first -->|"检查失败"| paused["暂停，查看失败证据"]
    first -->|"检查通过"| decision{"放行下一批？"}
    decision -->|"停在这里"| paused
    decision -->|"继续"| rest["第二批：web-02、web-03"]
    rest -->|"有失败"| paused
    rest -->|"均通过"| review["核对三台结果，再从用户入口验证业务"]
```

**批间检查只回答「能不能继续」。** 如果三台机器都返回 200，但用户仍然查不到订单，请用同一请求的时间戳或请求 ID 对照入口日志和应用日志。健康端点通过，不代表订单接口用到的数据库查询、缓存和鉴权都正常。

### 把检查换成发布时，要注意两层顺序

**步骤之间看依赖，步骤内部看批次。** 例如先上传文件到暂存路径，再检查内容，然后切换配置。给后两个步骤分别设置「等待哪些步骤」，每一步再单独选择全量或分批。若上传是全量、切换才设金丝雀，所有主机都会先收到文件，所以暂存路径不能直接覆盖生效配置。

| 设置 | 作用 | 容易忽略的地方 |
| --- | --- | --- |
| 分组、集群、标签、手选 | 从台账选出目标，可再排除指定机器 | 提交时把规则解析为具体名单。审批时看名单，不只看分组名。 |
| 金丝雀与批大小 | 指定主机先单独成批，剩余机器按批大小划分 | 金丝雀可以多于一台。一次全量没有批间检查。 |
| 退出码、命令、问我 | 决定是否放行下一批 | **批间闸门不会在最后一批之后运行。** 需要全量验收时，单列一个检查步骤。 |
| 暂停、继续、自动回滚 | 决定失败后如何处理剩余目标 | 「继续」可能留下失败主机；回滚需要提前写好并审阅还原命令。 |
| 备份与还原 | 在变更前备份，按配置尝试还原 | 关闭自动还原仍可保留备份。还原也会失败，必须查看逐机结果。 |

### 在对话里起草，在机队面板里批准

先将上面的健康检查命令粘贴到对话，再发送：

```text
只编辑机队发布草稿，不要执行。目标是 staging/web 的三台测试机。
用上面的 curl 命令检查每台主机的 /health。web-01 先跑，其余每批两台。
批间问我，失败暂停。先列出解析到的主机，名称有歧义就停下来问我。
```

Agent 可通过 `fleet_draft_get` 读取草稿，用 `fleet_draft_set` 修改目标、步骤或说明。对话卡和面板读的是同一份草稿。**编辑草稿不会发布**；打开「规划发布」复核后，仍需在面板提交并批准。聊天中单独发起的 `plan_propose` 是另一条审批路径。

<details>
<summary><strong>为什么手工发布不必为每台主机调用一次模型？</strong></summary>

```mermaid
flowchart TD
    chat["对话编辑草稿"] --> draft["共享发布草稿"]
    panel["面板编辑草稿"] --> draft
    draft --> freeze["提交时固定目标、步骤和策略"]
    freeze --> approval["机队面板审批"]
    model["Agent 提出独立计划"] --> chatApproval["对话审批"]
    approval -->|"批准"| scheduler["共享计划调度器"]
    chatApproval -->|"批准"| scheduler
    scheduler --> batch["按依赖选步骤，按策略选批次"]
    batch --> execute["逐机解析会话并检查授权"]
    execute --> record["记录逐机结果与批间检查"]
```

固定发布的命令和文件参数已经写在步骤里。面板可以直接调用调度器，批间「问我」也是向操作员请求放行，不是向模型询问。一个步骤中的主机可以受限并发，下一步仍须满足依赖条件。

实现：[目标选择](domain/fleetSelector.ts) · [草稿桥接](application/state/fleetDraftAccess.ts) · [步骤校验](domain/fleetPipeline.ts) · [面板控制器](application/state/fleetPlanController.ts) · [调度器](infrastructure/ai/harness/orchestration/waveScheduler.ts)

</details>

<a id="recovery"></a>
## 失败恢复：先确认哪些动作已经发生

发布停下后，先看 **发布历史** 中的主机、步骤和失败批次。最重要的问题是：**变更没有执行、变更已经执行但检查失败，还是根本没有收到回执？** 这三种情况不能用同一种重试方式。

> [!WARNING]
> **v1.7.0 用户注意**：该版本支持恢复并重新审批未完成步骤，也支持结束旧计划。失败或中断的步骤可能重新进入执行范围。尤其是多机部分成功、写入后断线、探针失败时，请先逐台核对实际状态，不要直接批准整步重跑。结束旧计划不会自动还原机器。

### 开发版：按失败类型处理

以下行为来自当前源码，**不属于 v1.7.0 安装包**。以你所用版本的发布说明为准。

| 现场 | 开发版如何处理 | 操作员要做什么 |
| --- | --- | --- |
| 等待审批或输入 | 显示等待原因、计时与「定位请求」 | 找到对应卡片，审阅后决定；定位本身不批准。 |
| 已知失败，仍可恢复 | 重新审批未完成步骤，已完成和已拒绝的步骤不供修改 | 修订失败步骤，检查依赖和剩余目标，再审批。 |
| 变更已执行，批间命令探针失败，策略为暂停 | 「仅重新验证」单独申请执行失败批次的探针 | 先核对探针本身。验证通过后，剩余批次仍需另行审批。 |
| 写入回执丢失、重启时步骤仍在运行，或无法确定哪些主机可安全重跑 | 阻止直接恢复整步；部分 SFTP 操作可选择「核对文件状态」 | 另行批准后只读取路径类型和可用的文件大小。文件存在不代表内容正确，原计划仍暂停。 |
| 同一轮中短序列的读取或错误连续重复三次，或模型再次请求相同的失败写入 | 停止本轮并解释原因，不继续派发后面的本地调用 | 核对上次结果和目标，再调整参数或补充信息。正常翻页和任务轮询不按同一规则判定。 |
| 已发出的动作需要撤销 | 停止、结束与回滚是不同操作 | 核对备份和现状，按已批准的还原方式处理，或另提补偿计划。 |

例如首台变更后探针超时，重验通过才准备其余两台。下面是**模拟执行顺序**，不是生产记录：

```text
第一次审批    web-01            变更已执行 → 探针失败 → 暂停
仅重新验证    web-01            只运行探针 → 通过
另一次审批    web-02、web-03    执行剩余变更
最终验收      全部目标           独立检查业务请求
```

「仅重新验证」只限制重跑哪条命令，不保证命令本身没有副作用。请使用真正只读的探针。旧的缓存结果和缺失的退出码都不能证明本次重验成功。

<details>
<summary><strong>设计预览 · Fleet 3.0 的任务详情会怎样呈现一次失败？</strong></summary>

这是使用模拟数据的交互原型，**不是已发布的任务中心**。图中 `web-a` 已写入新版本，但探针返回 503；`web-b` 尚未开始。把动作结果和验证结果分列，能直接看出哪台机器需要核对，哪台还没动过。

[![Fleet 3.0 任务详情原型：首台写入完成但验证失败，后续批次未开始](./.github/assets/readme/fleet-recovery-prototype.png)](./.github/assets/readme/fleet-recovery-prototype.png)

</details>

实现与回归：[重启后的计划核对](infrastructure/ai/harness/orchestration/planReconcile.ts) · [计划恢复入口](infrastructure/ai/harness/turnDrivers/policyOps/opsTools/planTools.ts) · [聊天计划测试](infrastructure/ai/harness/turnDrivers/policyOps/opsTools/planTools.test.ts) · [机队面板测试](application/state/fleetPlanController.test.ts)

<a id="architecture"></a>
## 按架构配置：当每台机器的任务都不一样

如果你知道每一步要执行的命令，用「规划发布」。如果你知道的是**目标状态**，例如 Web 服务器需要 Nginx、另一台机器需要不同服务，可以在 **机队 → 架构 → 新建** 中写 YAML，让浑天为匹配到的主机生成工单。

下面是一份可粘贴的最小示例。它假定台账里有一台名称为 `web-01`、分组为 `staging/web` 的主机。保存声明只保存文档；批准「按架构配置」则可能真正安装软件或改变服务状态。

```yaml
name: 测试环境 Web 入口
units:
  - id: web
    name: Web 服务
    environment: staging
    assets:
      - assetKey: web-01
        role: 反向代理
        requirements:
          - kind: software
            name: nginx
          - kind: service
            name: nginx
            state: running
          - kind: port
            port: 80
            protocol: tcp
```

```mermaid
flowchart TD
    yaml["架构声明"] --> parse{"字段和格式有效？"}
    parse -->|"否"| fix["按提示修正文档"]
    parse -->|"是"| resolve["对照台账解析主机与环境"]
    resolve --> review["核对待配置名单和问题列表"]
    review -->|"有可执行工单"| approve["逐台批准或拒绝"]
    approve -->|"仅批准的机器"| session["每台机器打开终端，启动独立 Agent 回合"]
    session --> reports["逐台查看报告和未完成项"]
```

- **主机匹配**：优先使用有效的 `hostId`；否则拿 `assetKey` 依次匹配台账 ID、名称、主机地址。没有唯一匹配时不会替你猜选一台。
- **环境核对**：`environment` 对应顶层分组。环境不符会报告问题，但不一定自动排除主机。提交前务必查看「将要配置」里的实际名单。
- **授权差异**：这里批准的是某台机器的要求和受限能力范围，Agent 可以在此范围内选择具体命令。若必须逐条审查命令，使用固定发布计划。
- **结果判读**：工单里的服务和端口是期望，不是实时探测结果。每台机器有独立会话和步数预算；报告不能替代跨服务的端到端验收。

实现：[YAML 解析器](domain/architectureDocument.ts) · [台账匹配](domain/architecturePlan.ts) · [能力范围](domain/architectureExecution.ts) · [每机工单](application/state/architectureExecutor.ts)

<a id="data"></a>
## 附件、记忆与隐私

**本地解析不等于内容只留在本机。** 使用内置 Agent 时，允许发送的终端片段、工具结果、文件名、提取文字和图片可能进入所选模型的请求。发送前请检查提供商、目标范围和附件内容。

| 输入 | 如何使用 | 限制 |
| --- | --- | --- |
| 截图、图片 | 粘贴或上传后，让模型解释错误区域 | 需要视觉模型；发送前遮住密钥和敏感信息。 |
| PDF | 先问摘要，再问「请看第 7 页的部署图，逐一列出服务和连接方向」 | 默认从前 60 页内提取，指定页可单独读取。扫描件需要视觉输入，受密码保护的文档需先解锁。 |
| DOCX、XLSX、PPTX | 提取正文，整理步骤或比对字段 | 不保证保留版式、图形和工作簿计算结果。 |
| 日志和文本 | 指定时间范围、关键字和希望得到的证据 | 长文件会受文本预算限制；缺失的片段应重新提供。 |

内置对话每条消息最多 12 份附件，原始总量约 24 MiB；文档文本共用 48,000 字符预算，视觉输入最多 8 份，单份 PDF 最多生成 4 张页面预览。编码大小、上下文窗口和提供商还可能施加更低的上限。同一会话、同一提供商配置下，系统会尝试恢复最近 4 个用户回合中的最多 3 份附件。追问时若原件不可用，请重新附上文件。

在 **设置 → AI** 中可以开启「AI 隐私」的文本脱敏。它默认关闭，只过滤浑天管理的数据中可识别的模式，不能保证发现全部机密。开启后无法检查的图片会受限；更改设置后请新建受管对话并重新连接外部 MCP 客户端。

<details>
<summary><strong>上下文怎么压缩？换台机器后还会记得什么？</strong></summary>

```mermaid
flowchart TD
    history["会话历史、当前目标和附件"] --> budget["检查上下文预算"]
    budget -->|"需要压缩"| compact["裁剪旧结果，必要时生成摘要"]
    budget -->|"预算充足"| step["准备当前模型步"]
    compact --> restore["补回任务状态与活动计划"] --> step
    step --> model["调用模型"]
    model -->|"请求过大，允许重试"| retry["强制压缩后重试一次"]
    retry --> step
    model -->|"请求工具"| tool["检查权限并执行获准的工具"]
    tool -->|"输出过长"| handle["保留摘要与输出句柄"]
    handle -->|"需要细节时分段读取"| step
```

一次工具调用返回很长的日志时，`tool_output_read` 可以按范围或关键字取回片段。连续几次读取如果偏移量一直增加，通常是在分页。步内裁剪不另调模型生成摘要；大范围压缩与请求过大后的重试是不同路径。压缩并不保证所有细节都会保留。

```mermaid
flowchart TD
    context["当前会话与活动主机"] --> userIndex["用户偏好索引"]
    context -->|"可确定一个环境"| envIndex["顶层分组的共享索引"]
    context -->|"可确定一台主机"| hostIndex["目标主机索引"]
    userIndex --> hints["注入相关索引，提示可能过期"]
    envIndex --> hints
    hostIndex --> hints
    hints -->|"需要正文"| recall["按需召回，操作前重新核实"]
```

例如，「回复用中文」适合用户层，「测试环境使用内部镜像源」适合 `staging`，而「这台机器的 Nginx 配置目录不同」只适合 `web-01`。主机分区优先采用目标服务器 IP，无法确定时可回退到主机 ID。多个候选主机且没有指定范围时，记忆写入会要求消歧。**记忆不会产生执行授权。**

实现：[附件处理](infrastructure/ai/multimodal.ts) · [PDF 解析](infrastructure/ai/pdfDocument.ts) · [上下文预算](infrastructure/ai/harness/contextManager.ts) · [记忆范围](infrastructure/ai/harness/memory/turnHosts.ts) · [本地存储](electron/bridges/ai/huntianAgent/memoryStore.cjs)

</details>

<a id="extensions"></a>
## 扩展：谁在调用谁？

| 需求 | 使用方式 |
| --- | --- |
| 让浑天 Agent 调用外部工具 | 配置 MCP 服务器或启用提供工具的插件。确认工具来源和它能访问的数据。 |
| 让外部客户端使用浑天的能力 | 在「对外 MCP」开启服务，按客户端复制配置，保持浑天运行。优先使用本地启动器；可选的 HTTP 服务不要暴露到公网。 |
| 在浑天内使用其他 Agent | 在 AI 设置中配置相应后端。外部 Agent 自带的文件、终端和其他 MCP 工具由它自己的安全策略管理。 |
| 开发插件 | 从 [入门示例](examples/plugins/starter-huntian/README.md)、[终端选区示例](examples/plugins/terminal-selection-draft/README.md) 或 [主机操作示例](examples/plugins/host-actions/README.md) 开始。 |

> [!NOTE]
> 不要把模型的只读提示词当作权限隔离。远程账户权限、浑天的工具策略、第三方 Agent 的原生权限和外部服务的访问控制需要分别配置。即使是只读工具，也可能把敏感日志带入模型上下文。

<details>
<summary><strong>工具装配、子 Agent 与插件边界</strong></summary>

```mermaid
flowchart TD
    catalog["能力目录"] --> builtin["按入口生成内置工具"]
    mcp["外部 MCP 工具"] --> merge["合并外部工具，处理名称冲突"]
    plugin["插件贡献的工具"] --> merge
    builtin --> enabled["按当前会话启用的组筛选"]
    merge --> enabled
    enabled --> tools["本步的声明与可调用工具"]
    meta["计划、提问、待办等运行时工具"] --> tools
    tools --> policy["调用时仍需经过相应策略检查"]
```

`list_equipped_tools` 列出当前工具组；`reset_equipped_tools` **替换**内置可切换组的选择，未列出的组会停用，不会替外部服务管理工具组。工具集随会话、入口和扩展变化，不能把某次请求里的工具数量当作固定值。

`agent_spawn` 可以把独立问题交给子 Agent，例如让它只整理指定日志中的时间线。子任务有自己的消息历史和步数限制，角色声明不能扩大父任务的能力范围；父任务收到的是子任务的结果。普通插件使用隔离环境，插件界面由宿主校验并绘制。

开发入口：[能力目录](electron/capabilities/catalog/) · [工具装配](infrastructure/ai/harness/turnDrivers/policyOps/opsTools.ts) · [子任务](infrastructure/ai/harness/subagent/subagentRuntime.ts) · [插件 SDK](packages/plugin-sdk/) · [对外 MCP](electron/mcp/)

</details>

<details>
<summary><strong>从一条工具请求追到执行记录</strong></summary>

```mermaid
flowchart TD
    tool["内置 Agent 的普通工具请求"] --> audit["审计：记录调用"]
    audit --> plan{"活动计划是否阻止直接写入？"}
    plan -->|"是"| blocked["返回拒绝原因"]
    plan -->|"否"| limit["进入结果限长与去重中间件"]
    limit --> permissions{"权限检查及必要的审批"}
    permissions -->|"拒绝"| blocked
    permissions -->|"允许"| run["校验参数，执行工具"]
    run --> fit["处理长结果和重复内容"]
    fit --> outcome["审计：记录结果摘要、耗时和错误标记"]
    blocked --> outcome
```

在审计可用时，权限决定、审批、计划步骤和逐机事件会分别记录。排查「为什么没跑」时，先找权限决定和审批结果；排查「到底跑到了哪台」时，对照步骤、批次、主机和闸门记录。可在机队发布历史中导出审计。记录会做脱敏和长度限制，分享前仍要检查主机名、路径与业务数据。

终端、SSH 和 SFTP 的实际工作由独立的终端工作进程承担。多个会话共享该进程；它不是每台机器一个进程。工作进程退出可能影响多个会话，不能根据本地窗口是否还开着推断远程动作是否完成。

实现：[中间件链](infrastructure/ai/harness/middleware/chain.ts) · [审计日志](infrastructure/ai/harness/policy/auditLog.ts) · [机队运行记录](infrastructure/ai/harness/orchestration/planExecution.ts) · [终端工作进程](electron/bridges/terminalWorkerManager.cjs)

</details>

<a id="build"></a>
## 从源码运行

使用 **Node.js 22 或更高版本** 和 npm。仓库采用 npm workspaces，建议在干净的检出目录中使用锁文件安装。安装过程会应用项目补丁并构建原生依赖；请先准备 Python 和平台所需的 C++ 构建工具。

```bash
git clone https://github.com/gaodeyang/huntian.git
cd huntian
npm ci
npm run build:plugin-runtime-deps
npm run dev
```

`npm run dev` 会准备 Mosh 和 Eternal Terminal 客户端、运行 ESLint，再启动 Vite 与 Electron。首次运行需要网络访问。请使用 Electron 窗口体验应用，单独访问 Vite 页面没有完整的桌面桥接能力。

| 命令 | 用途 |
| --- | --- |
| `npm run dev:clean` | 清理 Vite 缓存后启动开发环境 |
| `npm run lint` | 检查代码规范和分层约束 |
| `npm test` | 构建插件运行依赖、检查 SDK 契约并运行常规测试 |
| `npm run test:agent-approval:electron` | 用两个隔离的 Electron 窗口验证审批、取消和只读核对，不连接真实主机或模型 |
| `npm run test:plugin-runtime:electron` | 用真实 Electron 运行插件边界测试 |
| `npm run build` | 构建插件包和渲染层，不生成安装包 |
| `npm run pack:dir` | 生成当前平台的未安装版本 |
| `npm run pack` | 打包当前平台，不发布 |

<details>
<summary><strong>开发排错与单项测试</strong></summary>

| 现象 | 先检查 |
| --- | --- |
| Windows 安装时报 `EPERM`，文件是 Electron DLL | 退出正在使用这个目录的开发进程，再重试安装。不要在运行中的依赖目录上覆盖文件。 |
| `node-gyp` 报 `MSB8040` | 检查 Visual Studio Build Tools 中对应工具集的 Spectre 缓解库。跳过安装脚本不能替代原生构建。 |
| 找不到 `@huntian/plugin-contract` | 从仓库根目录安装工作区依赖，再运行 `npm run build:plugin-runtime-deps`。 |
| 开发窗口空白，或主窗口和设置页提供商不一致 | 检查 `5173` 端口及两个窗口的实际来源。`app://huntian` 和 `http://localhost:5173` 使用不同存储，不要手动跨源复制密钥。 |
| 模型接口返回 404 | 核对 Base URL、协议风格和请求格式。能列出模型不代表网关支持所选的对话端点。 |

```bash
# 单独验证计划审批与机队调度，不需要真实服务器
node --test --import tsx infrastructure/ai/harness/policy/planApproval.test.ts
node --test --import tsx infrastructure/ai/harness/orchestration/waveScheduler.test.ts
node --test --import tsx application/state/fleetPlanController.test.ts
```

改动能力目录后运行 `npm run generate:capability-tools`，并检查生成文件差异。常规测试使用 [package.json](package.json) 中的显式路径；新增测试要确认所在目录被覆盖。原生打包条件和平台差异以 [构建工作流](.github/workflows/build.yml) 与 [打包配置](electron-builder.config.cjs) 为准。

</details>

## 反馈与贡献

- 遇到问题或有功能建议，请使用 [Issue 模板](https://github.com/gaodeyang/huntian/issues/new/choose)。附上版本、操作系统、复现步骤和脱敏后的错误信息，不要上传私钥、令牌或完整的生产日志。
- 提交代码前请阅读 [PR 模板](.github/PULL_REQUEST_TEMPLATE.md)，说明如何验证变更。涉及执行权限或恢复逻辑时，请同时覆盖拒绝、取消和重复执行场景。

浑天采用 [GPL-3.0 许可证](LICENSE)。
