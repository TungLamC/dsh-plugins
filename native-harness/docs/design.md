# dsh-native-harness 设计：模块与接口

状态：0.1.0 已实现，含第二轮打磨（默认值配置、计划审批、插话语义、任务清单、原生会话入口）、第三轮（跟随 dsh 工作目录、提前路由、并排模型菜单、agent-team 开关、Codex 快速模式）和第四轮（Antigravity Adapter，经 `agy acp`）。本文按实现更新，用法见 [README](../README.md)。基线：dsh 0.2.2-rc.1、Claude Code 2.1.303（Agent SDK 0.3.303）、Codex 0.166.0；已适配 dsh 0.2.2-rc.5；Agent 层（3.7，配置开关，默认打开）和模式选择器在 dsh 0.2.3-alpha.3 上开发。Antigravity：agy 1.5.15，ACP v1，`@agentclientprotocol/sdk` 2.9.1。

术语沿用 codebase-design：Module、Interface、Implementation、Seam、Adapter、Depth、Leverage、Locality。Interface 指调用方必须知道的全部内容，包括不变式、顺序和错误模式，不只是类型签名。

## 0. 约束

- harness 由 dsh agent 预设 `claude-code-native`、`codex-native`、`antigravity-native` 承载，第一轮后不切换。
- Claude Code、Codex、Antigravity 保有自己的 agent 循环、工具、权限、技能和会话。dsh 只送用户输入和显式操作。唯一的例外是 Antigravity 的跳过权限检查模式，由 Adapter 代答审批（见 2.3）。
- 默认不给原生注入任何工具，原生进程的启动参数和没有这个插件时一样。只有配置 `hostTools` 列出的宿主工具，才经 MCP 交给原生（3.9）；这是唯一的例外，由 profile 逐个工具开启。
- 只用公开接口：不改 DOM，不打补丁，不调用 `snapshotEvents`、`eventAt`、`ownEvents`、`appendPluginRecord`，也不直接向会话日志写 `assistant/message`、`tool/call`。不用 dsh 标为 deprecated 的 `agent/request`、`sessionProjections.stateOf`。
  - 例外一处（TungLamC/dotfiles#104，2026-12-03 定）：页面上包了 dsh 的 `ctx.sessions.create`，见 4 的 keep-mode。不包的话，进工作区会把留下的空白会话原地换引擎（3.7），而公开接口里没有能拦住它的地方。找到不打补丁的做法后去掉它（TungLamC/dotfiles#105）。
- 模型、推理等级和权限都放在 composer：重绘 single slot `conversation.input.model` 和 `conversation.input.permission`。不提供 `/model`；原生预设的作用域里有 `/permission`、`/native` 和 `/compact` 三条命令，给没有这两个按钮的客户端用（3.8）。Codex 的快速模式放在 `conversation.input.right`，和 better-providers 的闪电同一位置；Claude 不做 fast，rewind、`/context`、`/status` 都不做。
- 新会话的模型、推理等级和权限来自插件配置 `defaults`，不读 harness 自己的配置文件推算；每个值都显式传给原生。
- `/` 菜单的技能和命令是插件自己注册的 harness 分组，内容只有 harness 识别出来的。Codex 技能提交时还原原生 `$` 语义。

## 1. 总览

```
client  ModelSeat        conversation.input.model：两栏的模型/等级菜单；普通会话用 modelDirectories，底部带 agent-team 开关
        PermissionSeat   conversation.input.permission：harness 原生模式；普通会话用 dsh 预设
        FastToggle       conversation.input.right：原生 Codex 会话的快速模式
        CommandSources   `/` 菜单里每个 harness 一组
        SessionMark      sidebar.session.row.leading 品牌图标（harness 会话为 Claude / Codex / Antigravity，普通会话为 dsh）
        ResumeAction     conversation.session.header.actions：原生会话 id 与恢复命令
        ActivityView     tool.call.toolview：观察工具卡片
          │ RPC view / select / commands
host    NativeHarness    组合根：隐藏 provider、RPC
        Route            把 harness 会话的 dsh 模型选择保持在隐藏 provider 上
        TurnBridge       provider stream ⇄ 原生事件，观察工具，插话、取消、续跑
        SessionRuntime   打开、恢复、分叉、关闭原生会话，持久身份与检查点
        Catalogs         按 harness+cwd 缓存目录，唯一的 slash token，模型元数据
        Settings         会话自选值叠加配置默认值，算出交给原生的设置
        Interactions     审批与提问 port 的 dsh Adapter
        SessionStore     storageDomain 记录
        ─────────────    Seam：Harness
        harness/claude   Adapter（Agent SDK streaming-input Query）
        harness/codex    Adapter（codex app-server JSON-RPC）
        harness/antigravity Adapter（agy acp，ACP v1）
        harness/fake     Adapter（测试）
```

真实 Seam 只有两个：

| Seam | Adapter | 理由 |
| --- | --- | --- |
| `Harness` | Claude、Codex、Antigravity、Fake | 三个生产 Adapter 加测试替身 |
| `Interactions` | dsh 审批与提问、测试替身 | harness Adapter 的测试需要不依赖 dsh 的替身 |

其余 Module 各只有一个实现，测试时用安装版 dsh 包在内存里组合，属于 local-substitutable 依赖。

## 2. 核心 Seam：Harness

类型的权威定义在 `src/host/harness/types.ts`，文件头注释写明了不变式。要点：

- `Harness`：`catalog(cwd)`、`open(request, ports)`、`close()`。
- `OpenRequest.origin`：`new`、`resume`（自己的原生会话）、`fork`（从检查点分叉）、`copy`（整段复制另一个原生会话，用于在副本上接管终端会话；只有 Claude 支持，Codex、Antigravity 收到会报错）。
- `NativeSession`：`send(input, mode, signal?)`、`events`（单消费者的有序事件流）、`apply(change)`、`interrupt()`、`close()`。
- `NativeEvent`：
  - `turn-start` / `turn-end`：一个原生轮次，带检查点切点；
  - `call-start` / `call-end`：一次主循环模型调用，带该次调用的最终用量；
  - `delta`：正文或推理增量；
  - `tool-start` / `tool-progress` / `tool-end`：原生工具；
  - `ref`：原生会话身份；
  - `mode`：原生自己切换了权限模式（如计划获批后离开计划模式），Adapter 已采纳；
  - `todos`：原生任务清单变化后的整份清单。只改清单的原生工具产生 `todos`，不产生 `tool-start` / `tool-end`；
  - `notice`：需要显示给用户的说明；
  - `endpoint`：原生进程在哪个端点上启动（只有 Claude），每次换端点报一次，宿主记进存储。
- 审批、提问和计划审阅不进事件流，Adapter 直接调用 `SessionPorts.interactions`。每个请求只结算一次，中断、轮次结束、进程退出或关闭会话时撤销。
  - 关闭卡片是一种回答：审批视为拒绝，提问返回 `dismissed`，计划审阅视为要求修改。只有 signal 中止才 reject。
  - `ApprovalRequest.allowOnce: false` 表示原生不提供"允许本次"，只能在 `choices` 里选。
- `contextWindow?(model)`：Adapter 在任何轮次之前学到的上下文窗口，同步查询，不启动进程。
- `tasks()` / `stopTask(id)`：原生正在跑的子代理和后台任务，以及逐个停止。`background` 为真的一项会随原生进程关闭而结束。`interrupt` 只停主轮次，不碰它们。
- `apply` 如实返回 `applied` / `next-turn` / `unsupported` / `rejected`；Adapter 在原生接受之前不修改自己的设置。
- `endpoint?()`：只有 Claude 实现。返回活进程所在的端点，以及选了别的端点、还没切过去时在等什么（`turn` 本轮结束，`tasks` 后台任务结束）。`OpenRequest.lastEndpoint` 是这个会话上一个原生进程所在的端点。

刻意不放进 Interface 的：统一权限枚举（`mode` 是原生的不透明 id，名称和说明来自 `catalog().modes`）；rewind 等 harness 专属操作；"全功能驱动"式的大接口。快速模式是 `HarnessSettings` 里的可选字段 `fast`，模型是否提供由 `ModelOption.fast` 表示，只有 Codex Adapter 处理，Claude Adapter 忽略。

### 2.1 Claude Adapter

- **传输**：Agent SDK 的 streaming-input Query。`pathToClaudeCodeExecutable` 指向本机 `claude`，打开 `includePartialMessages`，`settingSources` 用默认值。
  - Query 有 generation 编号，重启后旧 reader 不能再修改会话状态。
  - 每个活动会话一个常驻进程，空闲回收。
  - 子进程环境清掉继承来的 harness 身份变量。`CLAUDE_CODE_ENTRYPOINT` 用配置 `claudeEntrypoint`，默认 `native-harness`，配成空字符串时由 SDK 填 `sdk-ts`；目录进程和会话进程相同。
  - **端点**：配置了 `claudeEndpoints` 时，进程先删掉继承来的 `ANTHROPIC_BASE_URL`、`ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN`，再写入会话所选端点的 `env`。值恰好是 `$NAME` 时经 `ctx.credentials.resolve` 读取：先查 DSH 凭据存储，再查宿主环境和 `.env`，存储里的优先；都没有就让这次启动失败，错误说明缺哪个变量。解析是异步的，进程启动要等它：等待期间到来的消息共用这一次启动，会话被关掉就不再启动，端点被切换就按新端点重新解析。目录进程用新会话的默认端点。
  - **没配端点时**：每次启动进程（目录进程和会话进程都是）都经 `ctx.credentials.resolve` 读 `NATIVE_HARNESS_ANTHROPIC_BASE_URL`、`NATIVE_HARNESS_ANTHROPIC_AUTH_TOKEN`、`NATIVE_HARNESS_ANTHROPIC_API_KEY`，空值算没设。三个都没设，原样沿用宿主环境。设了任意一个，先删掉继承来的这三个 `ANTHROPIC_*`，再把设了的写进去掉前缀的同名变量。有 URL 但 token 和 key 都没有时，启动失败，错误指出缺的两个变量；只有 token 或 key 时 Claude Code 连默认地址。用带前缀的名字，是因为 dsh 内置的 `llm-pi-ai` 也从凭据存储读不带前缀的 `ANTHROPIC_*`。
- **调用边界**：用 `message_start` / `message_stop`。用量取 message_start 的输入和 message_delta 的输出。没有工具调用的那次 call，其 `call-end` 会推迟到下一次 call 开始或 `result` 到来，以便带上 context window。
- **上下文窗口**：SDK 只在轮次结果里报窗口，第一轮会没有上下文环。目录进程返回目录后，在后台调一次 `getContextUsage({ detail: 'summary' })`（只取窗口；`summary` 在本地估算各类 token，不调 count_tokens），按 `resolvedModel` 记到所有同模型的别名上，每个进程只成功一次。
- **目录**：`default` 别名与另一项解析到同一模型时不列出，`defaultModel` 指向那一项；只在配置没给模型时使用。
- **插话**：带 `priority: 'next'`（同 TUI 的 Enter）和 uuid 推入输入流。回复帧的 `user_message_uuids` 表示已并入；没并入的插话在轮次结束（含中断）后由 CLI 自己作为下一轮运行，那一轮的 `turn-start` 带上它们的 id。
- **计划**：ExitPlanMode 走 `interactions.reviewPlan`。计划正文取 CLI 注入到权限回调里的 `input.plan`（流式的工具输入里没有），随工具结果放进卡片的 `outcome.plan`。要求修改时以 `interrupt: true` 拒绝。CLI 在 `system/status`、`system/init` 里报的权限模式变化以 `mode` 事件上报。
- **任务清单**：TodoWrite 整表替换；TaskCreate 先按工具 id 占位，结果里拿到任务 id 后换键；TaskUpdate 按任务 id 修改或删除。
- **后台任务**：`task_*` 边沿帧加 `background_tasks_changed` 水平帧（整体替换）维护列表：子代理从开始就列出，其他任务只在后台时列出，嵌在子代理里的 shell 不列，监视类（`ambient`）不列。查询声明 `perTaskStopAffordance: true`，主停止只停主轮次；`stopTask` 逐个停止。进程重启时列表清空；需要重启的设置变更（切换端点）等后台任务结束后再重启。
- **结果**：`success` 且 `is_error` 不为 true 才算成功。失败详情合并 `result` 和 `errors[]`。
- **请求重试**：SDK 每次重试前发 `system/api_retry`（次数、上限、等待时长、HTTP 状态码或 null、错误类别）。Adapter 把它映射成 `retry` 事件：错误类别和状态码换成 dsh 的失败代码（连接错误 `TRANSPORT`、等响应头超时 `TIMEOUT`、`RATE_LIMIT`、`SERVER`、`AUTH`，其余 `HTTP_<状态码>`），原因写成中英两种说法。同一个请求的重试次数和开始时间记下来，`message_start` 到来就清掉；在这之前轮次失败，报错后面加一句一共重试了几次、多久、最后一次的原因。TurnBridge 把 `retry` 写成 dsh-llm-retry 的 `llm/retry` 会话事件（`policyKey` 为 `native-harness`，和 dsh 自己对同一 provider 的计数分开），等待时长到了，或下一次重试、响应先到时，补一条 `llm/retry-started`；一个步骤只有一串重试：共用一个 `retryId`，编号从 1 连续，响应中断后同一步骤再重试也接着这一串；下一个步骤再失败开新的一串。dsh 0.2.3 读会话日志时按 turn、step、provider、`policyKey` 校验这条规则，并要求每条 `llm/retry` 前有同一 provider 的 `request/header`，不合规的会话加载失败。turn 和 step 取这个会话最近的 `step/start`。dsh 0.2.2-rc.5 起的聊天视图把这两种事件画成重试卡片；步骤结束时还在等待的那次，dsh 显示为已取消。插件只在类型上引用 dsh-llm-retry（开发依赖），运行时不依赖它。
- **settings 覆盖上游**：Claude Code 用 settings 文件的 `env` 覆盖进程环境，插件传入的上游也会被盖掉。实测（2.1.328）生效的是 `$CLAUDE_CONFIG_DIR` 或 `~/.claude` 下的 `settings.json`，以及 cwd 下 `.claude/` 里的 `settings.json`、`settings.local.json`，不往上级目录找。插件提供了上游（端点或 `NATIVE_HARNESS_ANTHROPIC_*`）时，启动进程前读这三个文件，`env` 里有上游变量且值和传入的不同，就在启动前发一条 `notice`，只列文件和变量名。Harness 按 dsh 会话记住上次提示的内容，进程重启后情况没变就不重复。读不了或不是 JSON 的文件跳过。
- **设置**：`setModel`、`applyFlagSettings({ effortLevel })`、`setPermissionMode` 都对运行中会话生效。CLI 只让带 `--allow-dangerously-skip-permissions` 启动的进程切到 `bypassPermissions`，所以每个进程都带它启动（`allowDangerouslySkipPermissions`）：这个参数只是允许切过去，生效的模式仍是 `permissionMode`。例外是以 root 运行、环境里又没有 `IS_SANDBOX=1` 或 `CLAUDE_CODE_BUBBLEWRAP`（`bypassRefused`）：实测（2.1.328）这时带上它，任何模式下 CLI 都直接退出，所以不带，切到 `bypassPermissions` 返回 `rejected`。
- **切换端点**：换端点要换进程。`apply` 提交全部设置，等空闲再重启：没有轮次和后台任务时马上停掉进程，返回 `applied`；否则等它们结束，返回 `next-turn`，期间新开的轮次仍在旧端点上。下一次 `send` 用 resume 在新端点上启动。启动时端点和上一个进程（同一个 Adapter 会话里的，或 `OpenRequest.lastEndpoint`）不同，就先发一条 `notice`"已切换到 X"，再发 `endpoint` 事件；第一次启动只发 `endpoint`。
- **恢复与分叉**：恢复用 `resume`；分叉用 `resume` + `forkSession` + `resumeSessionAt` + 子会话 UUID。新会话的原生 session id 就用 dsh 会话 id 里的 UUID。`copy` origin（接管终端会话时在副本上继续）用 `resume` + `forkSession` + dsh 会话的 UUID，不带 `resumeSessionAt`，复制整段对话。这几种组合由 `startOptions` 算出。实测在别的目录里按 id `resume` 也能续上，续上的内容仍追加在会话原目录的文件里。

### 2.2 Codex Adapter

- **传输**：`codex app-server`，每个 dsh 会话一个。
  - 只用 stable 方法，例外是提问（`item/tool/requestUserInput`，其参数被标为实验能力）。
  - server request 有各自的 AbortController，收到 `serverRequest/resolved`、中断、轮次结束或进程退出时撤销。
- **权限**：每次 `turn/start` 都显式带上 sandbox、approval 和 reviewer。未设置时用 `config/read` 读到的原生配置，因为省略字段会沿用上一轮的覆盖。
- **技能**：显式选中的技能用它的准确路径；手输的 `$名称` 只有在名称唯一时才附带 skill 项；`text_elements` 按 UTF-8 字节计，同一位置不重复标记。
- **调用边界**：从 `thread/tokenUsage/updated` 的到达顺序推断，`last` 归给当前 call。轮次结束时补齐未关闭的 call 和工具。
- **插话**：插话失败时，只有错误明确表示轮次已不存在才改发新一轮，其他错误照常抛出。
  - `turn/start`、`turn/steer` 都带 `clientUserMessageId`，Codex 在 `userMessage` 条目里原样回显 `clientId`。回显过的插话已被本轮接收。
  - 轮次被中断时，Codex 服务端丢弃没接收的插话。Adapter 像 TUI 的 Esc 一样，马上把它们合成新的一轮发出。
- **子代理线程**：子线程的通知不进本会话的事件流。子线程发来的审批照常询问用户（标题带 `Subagent ·`），但不在父转录里建工具卡片；本线程的轮次结束或中断只撤回本线程的待决请求。
- **审批**：命令审批的 `availableDecisions` 含 `accept` 时走允许本次 / 拒绝；不含时把附带条件的原生决定（本会话允许、执行策略前缀、网络规则）列为选项，`allowOnce: false`。
- **设置**：模型、推理等级、权限、快速模式都来自会话设置。`config/read` 只用于 workspace-write 沙箱的可写目录与排除项，以及会话没有权限模式时的回退策略。
- **快速模式**：`model/list` 里列出 `priority` 服务档的模型才有 `ModelOption.fast`（名称和说明取 Codex 给的）。每次 `turn/start` 都显式带 `serviceTier`：开启且模型提供时为 `priority`，否则为 `null`，因为省略会沿用上一轮。实测 Codex 0.170：线程配置的 `service_tier` 是 `priority` 时，`null` 仍落到标准档 `default`，不沿用配置。改 `fast` 在轮次进行中返回 `next-turn`。`ultrafast` 档不做。
- **任务清单**：`turn/plan/updated` 是 `update_plan` 唯一的客户端可见形式，映射为 `todos`。
- **子代理任务**：子线程从父线程的 `subAgentActivity`（多代理 v2）或 spawn 的 `collabAgentToolCall`（v1）得到名字，子线程有轮次在跑就列出，带它的 token 和工具次数。停止是对子线程 `turn/interrupt`。

### 2.3 Antigravity Adapter

- **传输**：每个 dsh 会话一个未改动的 `agy acp`（自己的进程组），JSON-RPC over stdio，客户端是官方 `@agentclientprotocol/sdk`，只从主入口导入（stable v1），不用 `unstable`、`experimental`。连接层（`connection.ts`）的 `Connector` 是测试接缝，测试换成 SDK 的进程内 `agent()` app。
  - 只调用 ACP v1 稳定方法：`initialize`、`session/new`、`session/resume`、`session/load`、`session/close`、`session/prompt`、`session/cancel`、`session/set_config_option`；处理 agent 发来的 `session/update`、`session/request_permission`，其他请求回 method not found。
  - `initialize` 不声明文件系统和终端能力，工具都由 agy 自己执行。不调用 `authenticate`，不读写 `~/.gemini`，不处理凭据；未登录时 `auth_required` 换成"先在终端运行 `agy` 登录"的错误。
  - 子进程环境清掉继承来的 harness 身份变量，加 `DSH_SESSION_ID`。stderr 只留最后 4000 字，进程退出的错误里对密钥打码。
- **会话**：`new` 用 `session/new`；`resume` 在 agy 声明 `sessionCapabilities.resume` 时用 `session/resume`，否则用 `session/load`，load 回放的历史内容不进事件流。`fork` 降级为新会话加 `notice`；`copy` 报错。轮次从不报告 `cut`，所以 SessionRuntime 不会给 Antigravity 子会话选 `fork`，而是开新上下文并提示。
- **设置**：模型、推理等级、权限分别对应 ACP config option 的 `model`、`thought_level`、`mode` 类别（没有 `category` 时按同名 id）。打开会话后按模型、等级、模式的顺序显式设置；模型不提供的等级留给 agy，并记一条日志。`apply` 用 `set_config_option` 立即生效，返回 `applied`；agy 拒绝时返回 `rejected`，Adapter 的设置不变。agy 在 `config_option_update`、`current_mode_update` 里报告的模式变化以 `mode` 事件上报，正在 `apply` 的值不算。
- **目录**：开一个短命会话，从 `configOptions` 读模型系列和模式，逐个 `set_config_option` 模型读出各自的等级和默认等级，从第一条 `available_commands_update` 读命令（最多等 3 秒），然后 `session/close`。这样的空会话不出现在 agy 的会话列表里，但会留下文件，所以 Adapter 按 cwd 缓存 30 分钟，刷新失败沿用旧值。命令都是 `kind: 'command'`（ACP 不区分技能），`input.hint` 作 `argumentHint`。
- **输入**：文本块；选中的命令写成 `/名称 参数`，由 agy 按原生语义执行；图片读成 base64 的 image 块，agy 不声明 `promptCapabilities.image` 时报错。
- **调用边界**：ACP 没有调用边界。一次 call 是一段正文和它提出的工具调用，工具开始运行（`in_progress` 或已结束）或请求审批时 `call-end`，之后的正文开新 call。
- **用量**：ACP 草案里 `PromptResponse.usage` 是整轮用量。一轮里没有工具运行（只有一次模型调用）时，它就是那次调用的用量，放进最后的 `call-end`；有工具的轮次省略，不估算。上下文窗口取 `usage_update.size`，放进每个 `call-end`，并按当前模型记下，供 `contextWindow(model)` 查询。
- **工具**：`tool_call` / `tool_call_update` 按 `toolCallId` 合并字段。Activity 只用 ACP 标准字段：`kind` 决定类型和标题，`title`（或 `locations`）作摘要，`rawInput` 作通用输入，`content` 里的 diff 作 diffs；结果取 `content` 文本或 `rawOutput`，结束时报告的 diff 放进 `outcome.diffs`。不按 agy 的工具名或参数写逻辑。已结束轮次的工具 id 记在一个有上限的集合里，之后的迟到更新丢弃。ACP 的 `plan` 更新映射为 `todos`。
- **审批**：先确保工具已 `tool-start`，结束当前 call，再调 `interactions.approve`。选项按 `kind`：第一个 `allow_once`、`reject_once` 是 dsh 的允许和拒绝，其余作为 choices（标签用 agy 原文）；没有 `allow_once` 时 `allowOnce: false`。没有 `reject_once` 的拒绝回 `cancelled`。
- **提问**：agy 的原生提问也走 `request_permission`，选项就是答案，ACP 没有区分的办法。agy 用 `interaction_` 开头的 `toolCallId` 标记（T3 Code 同样这样判断），`permission.ts` 的 `isQuestion` 是 Adapter 唯一依赖 agy 约定的地方。识别出来走 `interactions.ask`，关闭卡片或选项以外的答案回 `cancelled`；识别不出来时按审批卡片列出同样的选项，照样能答。
- **跳过权限检查**：agy 只在启动时接受 `--dangerously-skip-permissions`，它的模式里没有免审批的，运行中切不了；`agy acp` 也不接受 `--settings`。靠重启切换要等空闲，重启还会结束 agy 的后台任务。所以 `skip-permissions` 是 Adapter 自己的模式（`SKIP_PERMISSIONS`），agy 不知道它：
  - 目录在 agy 的模式后面加上它（`risky`），前提是 agy 提供它所依托的 `default`。
  - 发给 agy 的模式是 `default`（`agyMode`）。agy 报回 `default` 不算它自己切换；agy 自己切到别的模式（比如 `/plan`）照常上报，会话就离开这个模式，不会自己回来。
  - 这个模式下，审批请求里恰好有一个 `allow_once` 时直接选它，不调 `interactions.approve`，工具卡片照常显示。仍交给用户的：提问（`isQuestion`）、`kind` 为 `switch_mode` 的工具、没有 `allow_once` 或有多个的请求。多个 `allow_once` 是没被认出来的提问的答案。宿主工具的审批和 agy 自己工具的一样处理（3.9）。
  - `apply` 切进切出都返回 `applied`，不重启；agy 本来就在 `default` 时不发请求。切换时已经弹出的审批卡片留给用户。
  - 这是 Adapter 唯一替 agy 自己的工具决定审批的地方，偏离了"权限归 harness"。它和启动参数不等价：agy 用审批请求来问的都放行。启动参数下 agy 仍会拦的操作（更新日志提到系统命令黑名单、管理员要求复核的操作）如果也这样来问，同样会放行；这两种没有实测。agy 提供运行时可切的免审批模式后，换成它的。
- **轮次**：每次 `session/prompt` 是一个 `origin: 'user'` 的轮次，结果的 `stopReason` 决定结局：`cancelled` 为 interrupted，`refusal` 为 failed，`max_tokens` / `max_turn_requests` 先发 `notice` 再 completed，请求出错为 failed。
  - **没有插话**：prompt 进行中 `send` 进队列，回执 `queued`；这一轮结束（包括中断）后，队列合成下一个 prompt，`turn-start.inputIds` 带上所有 id。进程丢失时丢弃队列并记日志。
  - **原生轮次**：没有 prompt 时收到正文、工具或计划更新（agy 在后台任务结束、定时唤醒后自己接着回复），开一个 `origin: 'native'` 的轮次。它在下一次用户 `send` 前结束，或者在没有待决审批、工具都已结束、8 秒没有新更新时结束；工具一直不结束（比如服务器）时，安静 60 秒后结束。
  - **中断**：撤回待决的审批和提问（回 `cancelled`），发 `session/cancel`，进程不重启。原生轮次直接以 interrupted 结束。agy 的取消会连带停掉会话的子代理和后台任务，与不变式 10 不同。
- **子代理与后台任务**：ACP 只把它们报成普通工具调用，没有子会话身份，也没有单独停止的方法。一轮以 completed 结束时还没结束的工具（agy 1.5.15 的常驻命令 `IsDaemon` 就是这样：这一轮结束了，命令还在跑；非常驻的后台命令 agy 会等它跑完才结束这一轮），卡片照常以 `unknown` 结束，同时记进 `tasks()`（`kind` 按 ACP 的 `execute` 记为 `shell`，其余为 `other`；`background: true`；`stoppable: false`，客户端不显示停止按钮），直到 agy 对它发出 `completed` 或 `failed`。这类更新只用来移出列表，不出卡片、不开原生轮次。中断和失败的轮次不记：agy 的取消会连带结束它们。进程丢失或关闭会话时清空。`stopTask` 报错。实测：常驻的 `http.server` 在轮次结束后列出；从外部杀掉后 agy 报告结束，列表清空；中断另一轮时 agy 结束了它并报告，列表清空。
- **进程丢失**：连接关闭时结束进行中的轮次（failed，带退出原因），撤回待决请求；下一次 `send` 重连并按 ref 续接。主动关闭会话时先 `session/close`（最多等 3 秒）再结束进程。

## 3. dsh 侧 Module

### 3.1 TurnBridge

Interface：`stream(options)`（隐藏 provider 的流）、`observe(args, exec)`（观察工具）、`inboxInserted`、`sessionEvent`、`forget`。

不变式：

- 一条 dsh 用户消息至多送到原生一次。转给原生的是用户输入、到点的定时任务（来源 `schedule`，这条路径上按 dsh 写的原文转，Agent 层的处理见 3.8），以及 dsh-session-reference 紧跟在引用消息后面附上的对话快照（来源 `session-reference`）；其他 dsh 内部上下文不转。
- 没有要发送的输入、原生会话也没有打开时（如权限切换产生的提示步骤），不打开原生会话。
- 为原生自行开始的工作新开 dsh 轮次时，提示正文按原因区分：同一原生轮次还在继续、原生在处理之前发送的输入、没有输入时原生继续了。
- 一个 dsh 步骤对应一次主循环调用，步骤用量只来自它的 `call-end`。
- 一次没有工具调用的 call 之后，如果原生同一轮还有下一次 call，就开一个新的 dsh 轮次显示，用一条 notice 承载，保证每一步的用量各自准确。
- 一个原生轮次紧接着上一轮开始（或在 dsh 空闲时开始），也用新的 dsh 轮次显示。停止后原生执行未处理的插话也走这条路；dsh 停止按钮保留 inbox，这条插话会出现在显示它的那一轮里，按 id 去重不会重发。
- `todos` 变成一次 dsh 的 `todo_write` 调用（先去掉空白和重复项），由预设里挂的 dsh-tool-todo 执行并写 `todo/write`。
- 在会话准备或输入编码期间取消，不会发出任何输入。
- 停止之后的新输入，要等被中断的轮次结束后才作为新一轮发送。
- 观察工具只等待原生结果，自己不执行任何东西。工具状态在 observe 结束时删除，并按轮次清理。
- 空闲回收原生会话前先看 `tasks()`：还有后台任务就推迟，到期再查。

### 3.2 HarnessRoute（在组合根里）

- **隐藏 provider**：`listModels` 返回 `[]`；`resolveModel` 按缓存的目录给出容量和模态；带 `purpose` 的辅助请求明确失败。
- **路由**：见 3.2.1。effort 和 mode 直接送到原生会话，不经过 dsh 请求。
- **设置**：存储里只放会话自己选过的字段；生效设置 = 自选值叠加配置 `defaults`，按缓存的目录校验（推理等级不被所选模型支持时用该模型的默认等级，目录里没有的权限模式丢弃）。`fast` 只有 Codex 有配置默认值（`defaults.codex.fast`），换模型时保留。`endpoint` 只有 Claude 有：会话自选值、`defaults.claude-code.endpoint`、第一个端点，依次取第一个仍在配置里的；没配端点时没有这一项。端点 id 重复或默认端点不存在时，插件加载失败。`view`、路由、打开原生会话都用生效设置。
- **`select`**：
  - 会话级串行：先校验，再对活会话 `apply` 生效设置的差异（总是具体值，不发"恢复默认"），只有原生接受的才持久化；
  - 换了模型而这次没选推理等级时，推理等级回到配置默认（不被支持时用模型默认）；
  - 存储记录属于另一个 harness（空白会话切换过预设）时，从空设置开始；
  - 持久化后把新模型交给 Route：活会话立即选择，冷会话先记下。
- **`view`**：带上 `native`（原生 id、原生会话上次打开时的 cwd、dsh 是否还持有原生进程、`idleMinutes`），给 ResumeAction 用。Claude 会话配了端点时还带 `endpoints`（id、名称、续接命令），切换还没生效时带 `switching`（`turn` / `tasks`）。
- **会话的 harness 与 cwd**：harness 来自预设注册表的 `presetForSession`。cwd 是 dsh 工作目录服务（`workingDirectory`，可选依赖，用 `ctx.get` 取）记下的目录，forge 建了工作树就是工作树：活会话用 `workingDirectory.get(session)`（无 IO），冷会话读 `sessionController.projections` 的 `workingDirectory` 投影。服务或投影不在时退回会话头的 `cwd`。目录缓存、slash 命令解析、Route 的生效模型都按这个 cwd。

#### 3.2.1 Route

dsh 0.2.2 在准备每个 step 之前，就从会话的模型选择定死 provider、模型和推理等级，`agent/request` 不能再改。Route（`src/host/route.ts`）用公开的 `agent.model.select()` 提前选好。会话一用上原生预设就选，不等第一条输入，读 dsh 模型选择的显示（better-providers 的闪电）和第一条带图消息的图片能力检查（dsh 按 `agent.model.current()` 查 `resolveModel`）都随之按隐藏 provider 走：

- `agent/created`（新建、恢复、clear、压缩都会发）：会话是原生预设就选。新建会话的预设记在会话头里，不发别的事件，只能靠这里。监听器出错只记日志，不让会话创建失败。
- `session/event` 里的 `agent-preset/selected`（空白会话换预设时由 `agentPresets.select` 追加）：按事件里的预设判断，放进微任务（事件回调里不能再追加事件）。换到原生预设就选；换到普通预设且还在隐藏 provider 上，就恢复切换前的选择，内存里没有（宿主重启过）就用 `agent.options`（dsh 当前的全局默认模型）。
- 输入进入 inbox 时同步选择：`agent/inbox/inserted` 在输入写入之后、唤醒 driver 之前发出。
- 会话自己换模型时（`select` RPC）立即选择；冷会话先记下，等它醒来。
- 别处给会话选了别的 provider（dsh 的 `/model`、模型选择器）时改回，同样放到紧接着的微任务里。
- `agent/pre-step` 兜底：step 的路由不是本 harness 时改回并让这一步失败，绝不发给别的模型；否则按存储算出生效模型，不一致就从下一步起改用它（冷会话里改的模型、改过的配置默认）。

选择时，模型取 Route 记下的值（按 harness 记，空白会话从 Claude 预设换到 Codex 预设时不会带过去），否则保留已是本 harness 路由的模型，否则用配置默认。切换前的选择只存在内存里，只在当前选择不是任何隐藏 provider 时记下。

不变式：选择不带推理等级，因为隐藏 provider 不声明推理元数据；换模型时 dsh 自己往上下文加的切换提示（来源 `model-selection`）不转给原生。提前选择只追加 `model/selection` 事件，不算轮次，不影响 dsh 的预设锁（`agent-preset-registry` 的 `select` 看 `turnBoundaryOf`）；空白会话没有请求头，dsh 也不会插"模型已切换"的提示。

### 3.3 SessionRuntime

- **判定 origin**：
  - 存储里有同一 harness 的 `ref` → resume；
  - 否则在接管终端会话、且选了副本（`adopted.fork`）→ `copy`；
  - 否则是 dsh fork 出来的会话（会话头 `isSeeded`）：在继承的日志里从分叉边界往回找对话的最后一条事件，最多回看 512 条。它必须是一条 `assistant/message`，也就是它之后没有用户消息、助手消息或工具事件。再按这条消息的 dsh id 找检查点，找到且属于同一 harness → fork；
  - 找不到 → 新上下文，并显示一条提示。
- 检查点在原生 `turn-end` 和 dsh 提交最终 assistant 事件之后才写入，记下那条 `assistant/message` 的 seq、dsh id 和切点。分叉原样继承这条消息，id 不变，所以检查点是哪个会话记的都找得到，分叉的分叉也一样。没记 id 的旧检查点按 seq 在父会话的记录里找；父会话取会话头的 `parentSession`（子智能体和侧边会话才有），或插件的旧版本记下的 `forkedFrom`（3.7）。
- **接管终端会话**（`adopt`）：只在会话没打开、没有自己的 `ref` 和检查点时可以设或取消，在会话锁里执行。直接续接时把 `ref` 指向终端会话，副本则只记 `adopted`，等副本报出自己的 id 再写 `ref`。换一个或取消时，连同上一次接管设的 `ref` 一起去掉。有 `adopted` 时打开会话带一条提示；第一次 `committed` 清掉 `adopted`。
- **工作目录**：打开原生会话前 `await workingDirectory.ensure(agent, signal)`（`RuntimeDeps.cwd`）。它校验目录存在，工作树没了按 dsh 的规则退回原项目。forge 建工作树时第一条消息被挡在 maintenance 里，原生会话要到那之后才打开，所以这里拿到的就是工作树。实际打开的目录记进存储，ResumeAction 的 `cd` 用它。原生进程打开后 dsh 再改目录，要等下一次打开才生效。

### 3.4 Catalogs

- 按 harness+cwd 缓存 60 秒；刷新失败时继续用上一次成功的结果。
- slash token：默认就是原生名称；与 dsh 占用的名字冲突时加 `native-` 前缀；仍重复时加数字后缀；每个 token 只指向一个原生命令。
- `resolve(token)` 先按 token 精确匹配；按原生名称匹配只在名称唯一时生效。
- `/compact` 对 Codex 是合成命令，由 Adapter 映射到 `thread/compact/start`。
- `entries()` 不列 token 是 `compact` 的原生命令：预设入口注册了同名的 Host 命令（3.8），`/` 菜单里只出现那一条。`resolve('compact')` 照常解析，所以打出来的 `/compact` 仍是原生命令。同名的技能 token 带后缀，不受影响。

### 3.5 Interactions、SessionStore

- **Interactions**：
  - 普通的允许/拒绝走 dsh 审批面板；
  - 带额外选项、没有允许本次、dsh 策略不是 `ask`、或面板不可用时，改用提问卡片；
  - 计划审阅用提问接口的公开展示意图 `intent: { kind: 'plan-review', approve }`，渲染为 dsh 的"计划待审"卡片。不传 `callId`：它指向 dsh 自己的 `exit_plan_mode` 调用，侧栏会找不到；
  - 卡片被关闭（`ASK_CANCELLED`）按回答处理，见第 2 节；UI 断开不视为同意。
- **SessionStore**：storageDomain `native_harness/sessions`，每个会话一条记录（harness、设置（含 `fast`、`endpoint`）、ref、接管的终端会话 `adopted`（id、标题、是否副本）、上一个原生进程所在的端点 `lastEndpoint`、原生会话上次打开的 cwd、检查点、已转发的消息 id），同一会话的更新串行执行。新增字段都是可选的，旧记录照常读。`checkpointOf(message)` 遍历整张表找记了这条消息的检查点：表在内存里，每个会话最多留 64 个检查点。
- **终端会话**（`terminal.ts`）：`terminalSessions` 用 Agent SDK 的 `listSessions({ dir: cwd, includeWorktrees: false, includeProgrammatic: false })`，和终端 `/resume` 一样不列 SDK 会话（`sdk-*` 标签），只列在 cwd 本身开的会话，所以续接时工具在原来的目录里跑。dsh 自己的原生会话标签是 `native-harness`（以前是 `t3-code`），不算 SDK 会话，所以另外排除：它们以 dsh 会话 UUID 为 id，存储里有 `session-<id>` 的 Claude 记录就算。dsh 直接续接过的终端会话 id 不是 dsh 的 UUID，仍会列出。最多 30 个。"终端里开着"读 Claude Code 的进程登记 `<CLAUDE_CONFIG_DIR 或 ~/.claude>/sessions/<pid>.json`（`sessionId`、`pid`），进程还在就算开着；格式没有文档，读不出来的条目跳过。`adopt` 再按 id 用 `getSessionInfo` 在同一目录里确认一次，开着的会话只能选副本。

### 3.6 预设入口

三个预设都用 `dsh-native-harness/preset`，它在预设作用域注册观察工具 `native_activity`，以及 `/permission`、`/native`、`/compact` 三条命令（3.8）。预设另外只挂两个 dsh 工具插件，它们的工具定义进的是 dsh 请求，隐藏 provider 不转给原生：dsh-tool-todo（`allowParallelInProgress: true`），用来显示原生的任务清单；dsh-tool-schedule，让会话的工具作用域里有 `schedule_create`、`schedule_list`、`schedule_view`、`schedule_edit`，原生只在 profile 的 `hostTools` 列出它们时才看得到（3.9）。dsh 的其他工具、技能发现、计划、目标、压缩和子代理都不挂。

### 3.7 Agent 层（配置开关 `agentLayer`，默认开）

原生 harness 改在 dsh 的 `Agent` 层接入（TungLamC/dotfiles#74）。`agentLayer` 打开时原生预设的会话由 NativeAgent 驱动；关掉时仍走 3.1、3.2 的隐藏 provider。基线 dsh 0.4.1-alpha.1。

- **NativeAwareLoop**（`src/host/loop.ts`，入口 `dsh-native-harness/loop`）：继承 dsh 的 `AgentLoop`，仍以 `agentLoop` 提供服务，工厂槽和 `inbox`、`admitting`、`modelSelection` 三个投影由父类注册。profile patch 停用 `agent-loop`，插入 `native-agent-loop`；没有驱动接入（开关关闭）时它就是 dsh 的循环。
  - 工厂：循环建 Agent 的方法是私有的，循环在自己的 `[Service.init]` 里把私有字段 `factory`（dsh 0.4.0 起是只有 `start(ownerCtx, request)` 的普通对象，`request.kind` 是 `create`、`data` 或 `resume`）交给 `ctx.agents.setFactory`，没有公开的入口换掉它。NativeAwareLoop 在调父类的 `[Service.init]` 之前把这个字段换成自己的工厂（`routeFactory`）：也是普通对象，按预设分流，原生预设走下面的原生一支，别的转给取出来的循环工厂，两支建好的句柄都交给预设切换的跟踪（见最后一条）。这是插件唯一碰 dsh-agent-loop 内部的地方。字段不在、或不是带 `start` 函数的对象（上游改了内部实现）时，`native-agent-loop` 启动失败，错误里写明依赖的字段和现在的形状；这时没有循环注册工厂，dsh 建不了会话，不会悄悄让所有会话都跑在 dsh 的循环上。把 profile 里的 `agent-loop` 重新打开、停用 `native-agent-loop` 可以先用 dsh 自己的循环，原生预设退回隐藏 provider。
  - 预设是原生的走原生一支，照循环的工厂生命周期写：经 `ctx.sessionData` 新建或打开会话数据（数据持有写句柄；新建时存 seed，打开时给崩溃留下的未闭合轮次补 `interrupted` 收尾）、用数据构造 Session、`data.flush()` 存下还没落盘的部分、`sessions.enter`/`announce`、恢复中断时认领的输入、`setup` 与 `commit()`、`agents.enter`/`announce`、失败回滚、按序销毁。这一支只用公开导出。
  - 取消：判断预设时的只读打开、新建或打开会话数据，都带上合并的信号（调用方取消、owner 销毁、循环卸载），数据服务据此停止等待，并关掉迟到的写句柄。启动失败时插件关掉自己拿到的数据，关闭失败只记日志，抛出的仍是启动的错误。循环卸载时等进行中的原生启动结束。
  - `data` 请求带的是别人建好的会话数据（dsh 的会话控制器和子智能体分叉、导入时走这里），所有权一进工厂就归工厂，预设从数据的会话头和第一轮之前的 `agent-preset/selected` 读。
  - `resume` 请求只有会话 id：先开只读句柄，读到第一条 `turn/start` 为止，取最后一条 `agent-preset/selected`（没有就用会话头）判断走哪一支。
  - 分叉：dsh 0.2.3 的普通分叉不在会话头写 `parentSession`，0.2.3-alpha.4 起会话控制器分叉时也不再告诉工厂父会话是谁，所以原生会话的分叉点按继承到的消息找（3.3），不靠父会话。子智能体的分叉在会话头写 `parentSession`。dsh 0.4.0 之前工厂还能拿到子智能体分叉的父会话，插件把它记进存储的 `forkedFrom`；现在不再写，只读旧记录，给没记消息 id 的旧检查点用。
  - 循环卸载时才到的预设切换不处理，Agent 由卸载流程销毁：fiber 不在 live 状态时不能再注册监听器。
  - 一个 Agent 建好后种类不变。空白会话被就地换到另一种引擎的预设时（dsh 不带预设地复用空白会话会这样做，页面上由 4 的 keep-mode 拦住；别的插件直接调 `agentPresets.select` 也会），工厂监听 `agent-preset/selected`，销毁句柄，调 `sessionController.resolveAgent(id)` 按新预设恢复，待处理的输入跟过去。页面上被销毁的会话实例一直标着已删除，只能刷新。
- **组合根**：开关打开时把驱动（`harnessOf`、NativeAgent 的依赖、当前模型、分叉）接到 loop 上。Route 不再管 NativeAgent；dsh 循环的 Agent 建好时如果停在隐藏 provider（旧路径写过的会话），恢复原来的模型选择。模型选择 RPC 成功后通知 NativeAgent 写 `model/selection`；审批和提问面板等 NativeAgent 把之前的事件写完再弹，卡片顺序和旧路径一致。

- **Transcript**（`src/host/agent/transcript.ts`）：唯一写 dsh 会话事件和 `agent/assistant-stream` 实时帧的模块，dsh 的事件词汇只出现在这里。一轮写成 `turn/start`、开场输入的认领、`step/start`、`user/message`，之后每次原生主循环调用一个 dsh 步骤：`assistant/message`（`stream` 由 `AssistantStreamAccumulator`、`BlockAssembler` 生成，带这次调用的用量）、原生工具的 `tool/call`（`native_activity`，结果的 `meta` 是 Activity 结局，旧会话和新会话的卡片同一种）、`tool/result`、`step/end`，最后 `turn/end`。
  - 开场步骤承接这一轮的第一次调用；调用没到 `call-end` 就开始下一次时，前一次记为同一步骤里失败的 `assistant/attempt`。
  - 步骤里每个工具调用在 `step/end` 之前都有结果。下一次调用开始或轮次结束时还开着的原生工具记为 `unknown`（停止时 `interrupted`），之后到的结局丢弃。
  - 任务清单是一次 dsh `todo_write` 调用，经 `ctx.tools.execute` 由 dsh-tool-todo 执行，它自己写 `tool/call`、`tool/result`、`todo/write`。
  - `request/context` 在学到上下文窗口时写；重试卡片照 3.1 的 `llm/retry`、`llm/retry-started`，位置是 Transcript 自己的步骤。
  - 调用和重试之前，provider 或模型变了就写 `request/header`（隐藏 provider 加原生模型），dsh 0.2.3 读日志时要求重试对得上它。
  - 会话的 surface 还空着时，第一个 `step/start` 之后先写一条空的 `system/message`，和 dsh 循环第一次组装时一样占住系统头。之后的 `system/message` 都要有这个头，所以开关切回旧路径时 dsh 循环能接着写这个会话。
- **NativeInbox**（`inbox.ts`）：内存里两个队列，每次变更写一条 `agent/inbox/spliced`，格式和 dsh 循环一致，所以循环注册的 `inbox`、`admitting` 投影和对话界面照常折叠。没有结局的删除是认领，`canceled` 是丢弃；认领写在被认领消息的 `user/message` 之前。
- **NativeAgent**（`index.ts`）：实现 `@deepseek-ai/dsh-agent` 的 `Agent`。一个泵按顺序读 `NativeSession.events` 交给 Transcript，写入串行执行。
  - dsh 输入开的轮次：`turn/start`、认领（next-step 里没转发过的加 next-turn 队首）、`agent/pre-step`、`step/start`、`user/message`，然后发给原生（原生轮次在跑时用 `steer`）。只有提示类消息时不碰原生，直接收尾。发给原生之前，宿主先处理自己负责的部分（`ownInput`）：`/native` 消息由宿主回答，定时任务先执行开头的 `/native` 行、只发任务内容，见 3.8。
  - 原生自己开始的轮次（后台任务结束、停止后续跑的插话）直接写 `turn/start`，认领 `turn-start.inputIds` 里还在 inbox 的消息，没有就不写用户消息，也没有触发卡片。
  - 插话：`steer()` 马上 `send(…, 'steer')`，消息留在 next-step；原生下一次调用开始时认领并写 `user/message`。回执是 `queued` / `turn` 的留到原生开始那一轮时认领。一条 dsh 消息至多送到原生一次。
  - 停止：`cancel()` 中断原生并立即收尾 dsh 轮次（已输出的部分写成 `interrupted: true` 的 `assistant/message`，开着的工具记 `interrupted`，`turn/end` 为 `aborted`）。被停的原生轮次剩下的输出丢弃，新输入等它结束再发；输入已送达而原生轮次还没开始时，等它开始再中断一次，不挡新输入。`keepInbox` 的停止让排队的消息留着，停止之后的唤醒输入才会继续跑。
  - 原生轮次的结局：`completed` 先分发 `agent/turn-stopping` 再收尾，带切点时把切点和最后一条 `assistant/message` 的 seq 交给 SessionRuntime 记检查点；`failed` 是 `turn/end` 的 `error`；原生自己中断是 `aborted`（`hook`）。
  - `model.current()` 是 `{ provider: <隐藏 provider>, model: 原生模型 }`；`model.select()` 写 `model/selection` 并交给宿主去 `apply`，别的 provider 的选择忽略。
  - 前台工作包在 `ctx.agents.withInitiator()` 里；`runMaintenance`、`whenIdle` 照循环的语义。`wake()`（dsh 0.4.0 起是 `Agent` 的公开成员，会话控制器恢复队列时调）让已经在 inbox 里的输入跑起来，不插入新消息：inbox 空着时什么都不做，维护任务或被停的轮次还没结束时等它结束再跑。空闲回收与 TurnBridge 相同；原生会话自己结束时让 SessionRuntime 丢掉它，下一条消息重新打开。

### 3.8 给通用客户端的命令（`permissions.ts`、`native-command.ts`、`offers.ts`）

手机端、IM 机器人这类客户端只调 dsh 的标准接口，看不到本插件重绘的按钮。背景和取舍见 TungLamC/dotfiles#107。三条命令和选择卡片都只用 dsh 的公开接口，插件不知道是哪个客户端在用。

**权限**：原生模式是唯一的事实，存储里只记它；会话的 dsh 档位是它的镜像。

- **`/permission`**：预设入口在预设作用域里注册（`ctx.commands` 可用时），遮住 `dsh-permission-presets` 的全局命令，只对原生预设的会话生效。不带 `definitionId`，客户端把它当普通命令，不弹 dsh 的档位菜单。
  - 参数先按 dsh 档位名换成原生模式，对不上的当作原生模式 id，再走 `select`，不做风险确认。

    | dsh 档位 | Claude Code | Codex | Antigravity |
    | --- | --- | --- | --- |
    | `danger-full-access` | `bypassPermissions` | `full-access` | `skip-permissions`（Adapter 自己的模式，见 2.3） |
    | `auto` | `auto` | `auto-review` | `auto`（同名的原生 id） |
    | `workspace-write` | `default` | `auto` | `default` |

  - 档位名和原生 id 同名时档位名优先，因为通用客户端发的是档位名：Codex 会话里 `/permission auto` 是 dsh 的 Auto（`auto-review`），Codex 自己的 `auto` 用 `workspace-write` 到达。
  - 没有参数时返回当前模式和目录里的模式，同时发出模式的选择卡片（见下）；`select` 报 `next-turn` 时照实说明，`unsupported` / `rejected` 是错误并列出可选的模式。
- **镜像**：`mirrorPreset` 把会话的 dsh 档位写成 `presetOfMode` 的结果，和当前档位相同时不写。harness 的免审批模式（Claude `bypassPermissions`、Codex `full-access`、Antigravity `skip-permissions`）是 `danger-full-access`，其余都是 `workspace-write`。
  - 触发点：打开原生会话前（`prepare`）、`select` 成功后、harness 自己切换模式（`saveMode`）。冷会话等到下次打开。
  - 从不写 `auto`：dsh 的 Auto 会让模型审每次审批，而原生会话自己决定审批。原来 `prepare` 里把 `auto` 改回 `workspace-write` 的处理并入这里。
  - 部署没配目标档位时（`set` 抛错）保持原样，记一条日志。
- 档位是 `danger-full-access` 时 dsh 的审批策略是 `never`，这个策略下 `approval.request()` 直接返回 `rejected`，所以 Interactions 改用提问卡片（3.5）。

**`/native`**：模型、推理等级这些 dsh 没有对应物的设置，以及按原生 id 选的权限模式。

- 语法：`/native`（或 `status`）显示设置和可选项；`model [<id> [<等级>]]`、`effort [<id>]`、`mode [<id>]` 不带值时列出，带值时走 `select`。不带值的写法同时发出选择卡片（见下），`status` 除外，它只回复。值按 id 精确匹配，否则按 id 或名称忽略大小写匹配且只有一个命中时采用。目录读不到时不校验，原样交给 `select`。
- 不走 dsh 的模型目录。让隐藏 provider 的 `listModels()` 报出原生模型，通用客户端的模型选择器就能直接用，原生会话也已经接受标准的 `agent.model.select()`；但 `session/selectModel` 之后无条件 `agentDefaultModel.saveSelection()`，会把宿主的默认模型改成隐藏 provider 的模型并写回 profile，而且目录是整台主机一份，普通会话也会列出这些模型。
- 两个入口，同一个处理函数（`NativeHarness.native`）：
  - 命令注册表：预设入口在预设作用域里注册 `native`，读命令表的客户端经 `commands/execute` 执行。两条路径（`agentLayer` 开或关）都有。
  - 消息：有的客户端把不认识的斜杠命令当普通 prompt 发出。NativeAgent 在一轮的输入写进日志之后、打开原生会话之前，把其中是 `/native` 的消息（`nativeArgument`：人打的、纯文字、只有一行）交给 `control`，回复作为 notice 写进这一轮；其余输入照常发给原生，都是命令时这一轮只有回复，不打开原生会话（读目录仍可能起一次目录进程）。插话进来的 `/native` 不转发，留在 next-step，等当前轮结束后由下一轮认领。只有 Agent 层这样做，隐藏 provider 路径上它是普通文字。
  - 处理函数抛错时回复里写错误，轮次照常以 `completed` 结束。
- 定时任务：dsh 的 Schedule 到点时把任务用 `followup` 投进目标会话，消息来源是 `schedule`，正文是 dsh 的包装（首行 `[SCHEDULE REMINDER]`，末行 `reminder_prompt_json: <任务内容的 JSON 字符串>`）。任务没有"开工前先发一条命令"的机会，所以 `/native` 行写在任务内容的开头。
  - `scheduledPrompt`（`bridge/input.ts`）从包装里取出任务内容；`leadingNative`（`native-command.ts`）把开头的 `/native` 行（跳过空行）和后面的正文分开。
  - NativeAgent 在打开原生会话之前依次把这些行交给 `control`，成功的回复作为 notice 写进这一轮，然后只把正文发给原生，消息 id 不变。正文为空时这一轮只有回复，不打开原生会话。
  - 一行失败就让这一轮失败：`control` 返回 `error`、抛错、或这一行没写取值（`namesValue` 为假，卡片没人点）时抛错，`turn/end` 是 `error`，写明哪一行和原因，什么都不发给原生。无人值守时退回默认设置跑下去比不跑更糟。排在前面的行已经改掉的设置不回滚。为此 `control` 返回 `CommandOutcome` 而不是文字。
  - 不是单个提醒的定时消息原样转发：几个到点的重复任务合成的一条（`[SCHEDULE REMINDER BATCH]`）、末尾带 `source_input_json` 的投递，以及以后 dsh 改了包装的情况。正文里出现 `/native` 时写一条 notice 说明这些行没有执行。
  - 定时消息不当插话转发（`send` 里和 `/native` 消息一样留在 next-step，等一轮自己的），否则它开头的行来不及执行。dsh 自己只用 `followup`。
  - 隐藏 provider 路径不认消息里的 `/native`，定时消息整条按原文转发。
- `catalog.ts` 把 `native` 记为保留名：原生目录里同名的命令或技能拿到带后缀的 token。

**选择卡片**（`offers.ts`）：不带值的命令只能列出 id，在手机上还得再打一遍。这些写法在回复文字的同时，把同样的选项用 dsh 的提问卡片（`userQuestions.ask`）再发一次，有按钮的客户端点选，IM 里回复序号。

- 哪些写法发、发什么，由 `nativeCommand` 决定（`Choices`）：
  - `/native`：问要改哪一项（模型、推理等级、权限模式），当前值写在说明里。当前模型没有等级、目录里没有模式时不列那一项；目录读不到时不发卡片。
  - `/native model`、`effort`、`mode`：列出各自的值。选项的标签是 id，说明里是名称，当前值标出。
  - `/permission` 不带参数：发 `/native mode` 的那张卡片，由 `NativeHarness.permission` 转过去，卡片只在一处生成。
- 一次选择就是一行 `/native <参数>`（`Choices.argument`）：
  - 选的是哪一项（`model`、`effort`、`mode`，`namesValue` 为假）：在宿主里直接执行这一行，它发出下一张卡片。
  - 选的是一个值（`model fable`）：NativeAgent 的会话里，把这一行当作用户打出的消息 `followup` 进去，由上面的消息入口执行并回复，所以会话里看得到换成了什么，忙的时候排在当前轮之后。隐藏 provider 路径上消息入口不认 `/native`，直接执行，没有回显。
  - 不是选项的答案（自由文字、跳过）什么都不做。
- 卡片在后台问，命令的回复不等它：手机端执行命令走普通的请求超时。
- 一个会话同时只有一张：新卡片撤回前一张；5 分钟没人答撤回；插件卸载时全部撤回。卡片被关掉（`ASK_CANCELLED`）、被撤回、没有客户端能显示（`NO_PROVIDER`）都不算错，回复里已经列过选项。
- 回答到达时 agent 已经不是会话的活 agent（会话被重建）就丢弃。

**`/compact`**：dsh 自己的 `/compact`（`dsh-command-compact`）依赖压缩服务，原生预设不挂，所以原生会话的命令表里原来没有这个名字，只把三条固定命令交给命令表的 IM 机器人得到「未注册」。

- 预设入口在预设作用域里注册 `compact`，不带 `definitionId` 和输入提示：客户端把它当普通命令，选中即执行。
- 处理函数（`NativeHarness.compact`）先在目录里解析 `compact`，是原生命令时把 `/compact`（连同后面的文字）当作用户消息 `followup` 给会话，之后和打出来的 `/compact` 走同一条路：Claude 是内置命令，Codex 映射到 `thread/compact/start`。目录里没有时返回错误。
- 命令立刻返回，压缩在随后的一轮里进行；会话正忙时排在当前轮之后。
- 只有 `/native` 的一轮没有检查点，和只有提示的轮次一样：在它之后、下一个原生轮次之前分叉，分叉出来的是新的原生上下文。
- dsh 升级时核对：`userQuestions.ask()` 仍可在轮次之外、不带 `wait` 地向会话提问，错误码仍是 `ASK_CANCELLED`、`ASK_ABORTED`、`NO_PROVIDER`；`ctx.commands.register()` 仍按调用方的作用域分层、作用域里的定义遮住全局同名定义；`dsh-permission-presets` 的命令名仍是 `permission`，预设名仍是 `workspace-write`、`danger-full-access`、`auto`；`permissionPresets.current()` / `set()` 的签名；定时消息的来源仍是 `schedule`、仍用 `followup` 投递（只有接口验收覆盖），单个提醒的包装仍是 `scheduledPrompt` 认的形状（`tests/input.test.ts` 用安装版 dsh 的 `renderReminderFraming` 核对，包装变了测试会失败）。

### 3.9 宿主工具（`host-tools.ts`、`harness/mcp.ts`）

原生会话里的模型调用 dsh 这边注册的工具。它是通用功能：只认 dsh 的工具注册表和 `hostTools` 配置，不认识任何具体的工具或插件。

- **配置**：`hostTools` 按 harness id，再按 MCP 服务名，列出确切的工具名。服务名由配置决定，不写死；工具名原样交给原生，不去掉和服务名重复的前缀。harness id 不认识、服务名或工具名不合 MCP 的命名时，插件加载失败（`checkHostTools`）。
- **选哪些**：一个工具要同时满足两条才交出去：在这个 harness 的名单里；这个会话的工具作用域里有它（`ctx.tools.get(name, agent)`）。提供工具的插件仍然决定哪些会话有它。名单里有、作用域里没有的，跳过并记一行日志。
- **什么时候定**：`SessionRuntime` 打开原生会话时组合根建一次 `SessionPorts.tools`，之后不变；Claude 换端点重启进程时用的是同一份。没有可交的工具时不建这个端口，三个 Adapter 的行为和以前逐字节相同（`types.ts` 不变量 12）。
- **怎么执行**：`ctx.tools.execute({ calls, signal, agent })`，调用经过 dsh 的整条工具流水线（`tools/pre-execute`、守卫、审批），和 dsh 自己的模型调用同一个工具一样。
  - 必须带 `agent`：不带时不受「按会话开放工具」的限制。
  - 不传 `log`：在真实的模型步骤之外传它，会往会话日志里写没有对应调用的工具结果，会话重启后恢复不了。调用因此不进会话日志，卡片来自原生自己报告的工具调用。
  - 审批只能在这个会话有一轮开着时发起；原生调工具时 dsh 这边总有一轮开着，原生自己开的轮次也是。
- **审批**：对原生来说宿主工具就是普通的 MCP 工具，和用户自己在 CLI 里接入一个 MCP 服务一样，没有预先放行。要不要问用户由原生的权限模式决定；问的时候和原生的其他审批一样走 `interactions.approve`，原生给出的"以后不再问"之类的选项照原样作为 choices 列出。调用到了 dsh 之后照常经过 dsh 的工具流水线（上一条），这一层不变。
- **各 harness 怎么接**：
  - Claude Code：每个服务一个进程内的 MCP 服务（Agent SDK 的 `sdk` 类型），每次启动原生进程新建一份，不写 `allowedTools`。模型看到的名字是 `mcp__<服务>__<工具>`。CLI 要问时调 `canUseTool`，`mcpServer.source` 是 `sdk`。
    - 实测（Claude Code 2.1.328，Agent SDK 0.3.303）：`default`、`acceptEdits` 问，带 `suggestions`：一条 `addRules`，规则是这个工具名，`behavior: allow`，`destination: localSettings`；`plan` 问，不带 `suggestions`；`auto` 由分类器放行，不问；`bypassPermissions` 不问；`dontAsk`（插件不提供）直接拒绝。
    - "以后不再问"（`rememberChoice`）：`mcp__` 开头的工具带了 `suggestions`、又没有 `suppressAlwaysAllowRule` 时，卡片多一个选项，标签写明规则和存放位置。选它时把 `suggestions` 原样作为 `updatedPermissions` 交回，`decisionClassification` 为 `user_permanent`，由 CLI 自己写进工作目录的 `.claude/settings.local.json`（实测写入后同一轮的第二次调用不再问），和终端里那个选项一样。其他工具不加这个选项：多一个选项会让审批从 dsh 审批面板换成提问卡片。
  - Codex：`thread/start`、`thread/resume`、`thread/fork` 的 `config` 里加 `mcp_servers.<服务>`（`url`、`http_headers`），只对这个线程生效，不动用户自己的 `mcp_servers`，不设 `default_tools_approval_mode`。
    - Codex 0.170 要问时发 `mcpServer/elicitation/request`：`mode: form`、空的 `requestedSchema`、`message`（"Allow the <服务> MCP server to run tool "<工具>"?"），`_meta` 里有 `codex_approval_kind: mcp_tool_call`、`tool_name`、`tool_description`、`tool_params`，以及 `persist`（`["session", "always"]`，只有一种时是字符串）。请求里没有条目 id；Codex 先发这个调用的 `item/started`（`mcpToolCall`）再问，`CodexEvents.claimMcpCall` 按服务和工具名取最早一个还开着、没被别的审批认领的调用，审批挂在它的卡片上。子代理线程的请求没有卡片，标题带 `Subagent ·`。
    - 回答（`mcpApprovalOf`，照 Codex 源码 `core/src/mcp_tool_call.rs` 和实测）：允许回 `{ action: accept }`；"本会话内都允许"回 `{ action: accept, _meta: { persist: session } }`，线程记住，之后不再问；拒绝和关掉卡片回 `{ action: decline }`，工具以 "user rejected MCP tool call" 失败。`always` 让 Codex 把 `approval_mode = "approve"` 写进定义这个服务的 config.toml，宿主服务只在线程配置里，Codex 写不进去（之后按 `session` 处理），用户的 config.toml 里恰好有同名服务时还会写到那个服务上，所以宿主服务不列这个选项；用户自己配的服务照常列出。不是 `mcp_tool_call` 的 elicitation（MCP 服务自己的表单或链接）仍回 `decline`。
    - 各模式实测（Codex 0.170，不设审批方式即 `auto`，工具不带 annotations）：只读、请求批准（`on-request` + 审批人 `user`）和 `untrusted` 都问；自动审核（审批人 `auto_review`）由审核子代理决定，不发给客户端；完全访问（`never` + `danger-full-access`）不问。`never` 加受限沙箱时 Codex 直接拒绝（插件的模式里没有这种组合）。Codex 关掉 `tool_call_mcp_elicitation` 功能时改用 `item/tool/requestUserInput` 提问，走已有的提问卡片。
  - Antigravity：`session/new`、`session/resume`、`session/load` 的 `mcpServers` 里按 HTTP 服务给出。agy 1.5.25 不声明 `mcpCapabilities`，但会去连按 URL 给的服务，所以不看这个能力。agy 调用 MCP 工具前发权限请求（工具名 `mcp_<服务>_<工具>`，选项只有 `allow_once` 的 Allow 和 `reject_once` 的 Deny），和它的其他审批一样处理：跳过权限检查模式下直接允许，其余模式弹卡片。实测 agy 1.5.25 的 `default`、`accept-edits`、`auto`、`plan` 都问（`accept-edits`、`auto` 的审核结果是 `escalated`）；ACP 上没有"以后都允许"的选项。
- **HTTP 端点**（`McpEndpoint`）：给不能在自己进程里放服务的 harness 用，第一次有会话需要时才开始监听，只听 `127.0.0.1` 的随机端口。每个原生会话一条不可猜的路径加一个 Bearer 密钥，两者不对就在解析请求之前拒绝；会话关闭时注销。无状态，每个请求单独应答，不提供服务端推送。
- **定时任务工具**：dsh-tool-schedule 按挂载的作用域注册工具，所以由预设挂（3.6），插件自己不注册任何定时任务工具，交不交给原生仍由 `hostTools` 决定。工具以调用它的 agent 的身份执行：`new`、`new_once` 目标记下会话所属工作区的 id（不属于任何工作区时记 `agent.session.header.cwd`）和 `agentPresets.composedPreset(agent.ctx)`，NativeAgent 的会话里就是当前工作区和原生预设，到点开出来的对话也跑在原生上（定时消息怎么到原生见 3.8）。dsh 给自己模型的指引（系统提示里的 `tool:schedule` 一节）和时钟上下文到不了原生，原生只有工具说明，开始时间的时区要它自己写明。
- dsh 升级时核对：`ctx.tools.get(name, agent)` 和 `ctx.tools.execute` 的批量签名（0.2.2-rc.5 和 0.2.3-alpha.3 相同）；结果的 `content` 里文本块的形状；dsh-tool-schedule 仍在挂载的作用域里注册这四个工具，新对话的目标仍取调用方的目录和预设。
- 原生升级时核对：Codex `mcp_servers.<名字>` 的两个字段名，MCP 工具审批的 elicitation 形状（`codex_approval_kind`、`tool_name`、`persist`）和回答方式，`item/started` 是否仍先于这个请求；Agent SDK `sdk` 类型服务的 `instance`，`canUseTool` 对 MCP 工具给的 `suggestions`；agy 的审批请求是否还是一个 `allow_once` 加拒绝项，agy 是否有了自己的免审批模式（有了就去掉 `skip-permissions`）。

## 4. Client

- **ModeSeat**（`ModeSeat.tsx`、`modes.ts`、`mode.css`）：用 priority −10 替换新会话页的预设选择器（single slot `conversation.hero.agentPreset`）。按钮显示运行这个模式的引擎：dsh 自己的模式用 dsh 标志，原生模式用品牌图标。菜单分「DeepSeek Harness」和「本地 harness」两组，每项是图标块、名称和说明（最多两行）；内置预设的名称和说明用 dsh 自己的文案；原生预设的说明用插件自己的一行文案（`modeDescription*`），不用预设配置里只有英文的长说明。上下键移动，Enter 选择，Esc 关闭。
  - 列哪些模式和 dsh 自己的选择器一致（dsh 0.4.1 起）：`agentPresets/list` 的 `presets` 已经去掉隐藏的预设和开关关着的传统模式，插件只再去掉加载失败的。聊天模式例外，Host 总是列出它，页面在它是默认模式，或 `ui-agent-preset` 设置的 `chatEnabled` 为 `true` 时才显示；`configForms` 是可选服务，用 `ctx.inject` 等它。Host 没有标出默认模式时按钮显示「选择模式」，不拿第一项冒充。暂存的选择在它的模式被关掉时作废。
  - 按钮上的名字经 `Modes.display` 查，不只查菜单：会话记着的模式可能不在菜单里，这时用 roster 的 `unavailable`（按记录的 id 查，`cordis` 查到的是传统模式），再查不到就按 id 显示。文案键用 dsh 公开的 `BuiltInPresetCopyKey` 类型，dsh 删了键时类型检查会报错。
  - dsh 升级时核对：roster 的形状（`AgentPresetRoster`），`ui-agent-preset` 的 `visibleModes`（聊天模式的显示条件）和设置项名字。
  - 滚动的是菜单里的列表，不是 MenuSurface 本身：MenuSurface 的底色和模糊画在一个只盖住外壳首屏的层上，外壳自己滚动时这层会跟着滚走，底部露出没有底色的一截。分组标题吸顶，靠 `observeStickyMenuGroups` 画底色。
  - 同一种引擎的模式（dsh 的几个模式之间）调 `agentPresets.select` 原地切。选另一种引擎的模式调 `uiWorkspace.startSession(undefined, { agentPreset })`，开出的会话一创建就是那个模式（dsh 前端只复用同预设的空会话）；菜单里不另加标记，只在这一项的悬停提示里说明会开新会话。还没有会话时先暂存，会话出现后再应用。
  - 空白会话仍被原地换了引擎时（keep-mode 拦不到的途径），工厂只能销毁重建（3.7）。按钮下面这时浮出提示和刷新按钮，刷新后会话可用。
- **keep-mode**（`keep-mode.ts`）：进工作区时 dsh 复用那里的空白会话（`ui-workspace` 的 `createInWorkspace`），工作区选择器、侧栏的新建会话、「新会话」按钮和快捷键都不带预设；服务端于是把它改成默认预设（`api-session-controller` 的 `claim`、`reuseLive`、`reuseSetup`），跨引擎时就是 3.7 的销毁重建。keep-mode 把页面根上的 `ctx.sessions.create` 包一层：点名了要复用的会话、又没带预设的调用，带上这个会话在列表里记着的预设（`projectionValues.agentPreset`），和 dsh 启动时恢复空白会话的做法（`restoreBlank`）一样；那个预设已经不存在时（`agent-preset/not-found`、`agent-preset/invalid`）按原样再调一次。带了预设的调用、新建会话的调用不动。
  - 这是 0 里记的那处例外。被包的服务不是本插件的：没装 multi-host 时是 dsh 的会话控制器（类实例，包上去的是实例自己的属性），装了时是 multi-host 的门面。插件卸载时还原。
  - dsh 升级时核对：`ctx.sessions.create` 的参数仍是 `{ workspaceId, cwd, sessionId, agentPreset }`；会话列表的行仍带 `projectionValues.agentPreset`；失败时抛出的错误仍带 `rpcError.code`；复用空白会话仍只经过这个调用。
  - 草稿不跟着走：跨引擎换模式是换到另一个空白会话，dsh 搬草稿的函数（`ui-conversation` 的 `moveDraft`）不公开。
- **ModelSeat / PermissionSeat**：用 priority −10 替换 single slot。
  - harness 会话读写插件 RPC，显示生效设置，没有"默认"行或"默认"推理等级。
  - 模型菜单（`ModelMenu`）是一个两栏面板：左栏是搜索框和按 provider 分组的模型，每行前面是 provider 图标；右栏是当前模型的推理等级。点模型立即生效、菜单不关（模型没有等级时关闭），点等级生效并关闭。上下键在栏内移动，左右键切换栏，搜索只过滤左栏。窄窗口时等级栏换到模型下方。可选的 `footer` 放在两栏下面，拿到 `dismiss` 以便先关菜单再开别的浮层。
  - provider 图标：dsh 的 DeepSeek provider 和 pi-ai 内置 provider 按 route id 精确对应插件自带的图标（`shared/icons.ts` 的 `BUILTIN_ICONS`），用户自定义的 provider 没有图标。配置 `providerIcons` 按 provider id 指定自带图标名、图片地址或空值（不显示），优先于内置对应；浏览器经 `icons` RPC 读取，每个连接读一次。自带图标由 `scripts/provider-marks.ts` 从 Lobe Icons 的 svg 生成，以 markup 渲染，渐变 id 每个实例唯一。菜单里只要有一个 provider 带图标，所有行都留出图标位以便对齐。原生会话的分组用 BrandIcon。普通会话的等级规则照 dsh 的 ModelSelect：模型有默认等级时不列"默认"行，没选过时勾在默认等级上。
  - 普通会话的菜单底部是 agent-team 开关（`TeamToggle`）。dsh rc.5 把它放在自己模型按钮的子槽位 `conversation.input.model.options` 里，组件不公开，这里用公开接口照着重画：读 `agentTeam`、`modelSelection` 投影（只做运行时类型收窄，不依赖 `@deepseek-ai/dsh-agent-team`），写 `remote.agentTeams.setEnabled`（`ctx.inject(['remote:agentTeams'])` 拿到时才显示）。子代理会话不显示；锁定、保存中、`modelSelection` 未就绪时禁用；会话用过模型后关闭先弹确认框（primitives 的 `Modal`，文案照 dsh），确认框挂在菜单外，失败留在框里；开关失败显示在开关上方。不做乐观更新。原生会话不显示。dsh 0.4.0 起 dsh 自己的开关还把选择存成新会话的默认值（`agent-team` 的 `defaultEnabled`），这里只改当前会话。
  - Claude 会话配了端点时，模型菜单每个端点一组，组里是同一份模型。每组都用 BrandIcon，端点靠分组标题区分。点别组的模型同时换端点和模型；同一个模型换到别组只换端点，推理等级不变。按钮标题带端点名。`switching` 存在时按钮上有一个提示色圆点，菜单状态行写"本轮结束后切到 X"或"后台任务结束后切到 X"，每 2 秒重读直到切换生效。模型按钮每步结束也重读。
  - harness 会话的设置读写经过按会话缓存的 `views`，模型按钮、权限按钮、快速模式开关共用：同一 tick 的读取合并成一次，`select` 返回的设置立即写回，所以换模型后开关马上知道新模型是否提供 fast。只采用 `harness` 与本控件一致的 view，空白会话换预设时不会显示另一个 harness 的目录。
  - 权限名称按 harness 取文案（`mode_<harness>_<id>`），因为两个 harness 都有 `auto`。权限按钮在每个步骤结束后重读一次，跟上原生自己切换的模式。
  - 普通会话用公开的 `modelDirectories`、`remote.permissionPresets` 和 `/permission` 命令。
  - 权限目录失败会重试，`connection/reset` 后重新读取。
  - 锁定或选项消失时，撤回已打开的菜单和确认框。
- **CommandSources**：每个 harness 注册一个 `/` source，候选带"Harness · 技能 / 命令"小标题，选中后插入 `/token `；提供 lexicon 让 chip 正确渲染。
- **SessionMark**、**ActivityView**：品牌图标用 Lobe Icons 的 `claude-color`、`codex`，Antigravity 用 provider 图标里的 `antigravity`（Lobe Icons 的 antigravity-color）；工具卡片按 Activity 的类型选择终端、diff、计划正文（markdown）或通用卡片，结果里带 `diffs` 时显示结果里的 diff。
- **FastToggle**：注册在 `conversation.input.right`（id `native-harness-fast`，order 100，同 better-providers），只在原生 Codex 会话、当前模型有 `fast` 时显示。外观照搬 better-providers 的闪电（无底色，开启时用强调色，`aria-pressed`），提示附 Codex 对这一档的说明；返回 `next-turn` 时在闪电上方短暂提示"下一轮生效"。
- **BackgroundTasks**：`conversation.composer.dock` 里，排在 dsh 的活动、用量两个 pill 之后。有任务时显示运行指示和数量，点开是列表，每项带停止按钮。会话运行中或有任务时每 2 秒重读 `tasks`，每步结束也重读。
- **弹出面板定位**：模型菜单、任务列表、原生会话面板都挂到 body，用 CSS anchor positioning（`anchor-name` / `position-anchor`）跟随触发按钮，摆放方式分别照搬 dsh 的 ModelSelect、ContextMeter、JobListAction，含窗口边缘的 `@position-try` 回退。dsh 0.2.2-rc.5 删掉了 `useAnchoredPosition`，改用同样的做法。
- **ResumeAction**：harness 会话有原生 id 后，在标题旁（预设标签之后）显示品牌图标和短 id；点开是面板：完整 id、带复制按钮的 `cd '<cwd>' && claude --resume <id>` / `codex resume <id>` / `agy --conversation <id>`（cwd 是原生会话上次打开时的目录；Claude 会话所选端点配了 `command` 时用它代替 `claude`），以及 dsh 是否还持有原生进程的提醒。
- **TerminalResume**：注册在 `conversation.hero.options`（id `native-harness-terminal`，和 forge 的"新建工作树"开关同一行），只在 Claude Code 会话里显示；这个位置只在空白会话的首页渲染，第一条消息之后自然消失。按钮点开是面板（定位同 ResumeAction），列出 `terminalSessions`，单选一项，"在副本上继续"复选框（会话开着时勾上并禁用），确认后调 `adopt` 并重读 view。已选时按钮显示"续接：标题"，旁边的 × 调 `adopt(null)`。

## 5. 测试

- `tests/host-tools.test.ts`：名单和会话作用域取交集、没有可交的工具时不建端口、只执行交出去的工具且失败以错误结果返回、配置校验；HTTP 端点用真实的 MCP 协议走一遍 `initialize`、`tools/list`、`tools/call`，并核对缺密钥、错密钥、错路径、会话关闭后的拒绝；三个 Adapter 各自把端口变成什么（Claude 只有 `mcpServers`、没有 `allowedTools`，Codex 的线程配置不带审批方式）；Claude 的"以后不再问"：只对带 `suggestions` 的 MCP 工具出现，`plan` 的无建议请求、`suppressAlwaysAllowRule`、内置工具不出现，选中时 `suggestions` 原样作为 `updatedPermissions` 交回；Codex 的 MCP 工具审批：按录下的真实请求映射标题、原因和选项，宿主服务不列 `always`、用户自己的服务列出，允许、本会话、拒绝各自的回答，`persist` 是字符串或缺省时的选项，不是审批的 elicitation 不认；会话里审批挂到按服务和工具名认领的调用上（两个同名调用依次认领），子代理的请求不挂卡片、标题带前缀，链接类 elicitation 仍回 `decline` 且不弹卡片；跳过权限检查只自动允许恰好一个 `allow_once` 的请求。`tests/antigravity.test.ts` 里另有一条：带宿主工具端口时 `session/new` 收到 HTTP 服务，宿主工具的审批在 `default` 下弹卡片，在跳过权限检查下直接允许。
- `tests/bridge.test.ts`、`tests/review.test.ts`、`tests/steer.test.ts`：Fake harness 加安装版 agent-loop / token-meter / tool-todo / native 工具注册表的内存组合，会话从全局默认模型起步、由 Route 选回隐藏 provider，只通过 Interface 断言。覆盖排序、每步用量、notice 步骤、插话、取消、续跑、连续无工具调用、停止后发送、停止后原生执行插话、准备期间取消、token 唯一、分叉校验、模式同步、任务清单。
- `tests/route.test.ts`：创建即路由且不带推理等级、空白会话切入原生预设立即路由、切出恢复原选择、再切入、换到另一个 harness 预设不带走模型、切出后发消息走普通模型、内存没有原选择时退回创建时的模型、`/model`（含轮次中途）被改回、活会话与冷会话换模型、存储模型从下一步生效、兜底失败不发给别的模型。测试组合的 `harnessOf` 跟随可切换的预设。
- `tests/runtime.test.ts`：原生会话在 `cwd` 依赖给出的目录打开（而不是会话头的项目目录），存储记下最近一次打开的目录；分叉按继承到的回答的消息 id 找检查点（记它的会话和分叉无关也找得到）、没有会话记过这条回答时是新上下文并带提示、回答之后还有对话事件时不分叉、别的 harness 的回答不分叉；旧检查点没有消息 id 时按旧记录里的 `forkedFrom` 分叉；提交轮次时检查点带上消息 id。
- `tests/store.test.ts`：存储域上的会话存储按消息 id 跨会话找检查点，没记 id 的旧检查点不参与。
- `tests/loop.test.ts`：工厂（NativeAwareLoop）接安装版 dsh 和 dsh 的 JSONL 持久化后端，会话真的落盘再读回。原生预设的会话新建、跑一轮、销毁、恢复后接着跑，读回的日志通过 dsh 的校验且没有重复事件；照 dsh 分叉会话的做法（数据分叉后交给 `createFromData`）得到的子会话跑在 NativeAgent 上，原生会话从父会话那一轮的切点分叉；分叉的分叉从真正跑过那一轮的会话分叉；继承的轮次没有切点时是新上下文并带提示；别的预设的数据仍交给 dsh 的循环；等写句柄时调用方取消或循环卸载，启动马上以取消的原因失败，迟到的写句柄被关掉，同一个会话之后还能恢复；dsh-agent-loop 的 `factory` 字段不在或没有 `start`（比如 dsh 0.4.0 之前的形状）时，循环启动失败并写明原因，也没有工厂顶上；启动途中 owner 卸载时以 `NOT_LIVE` 失败，并关掉交来的数据；循环卸载时才到的预设切换不留下未处理的错误。组合里先挂 `sessionData` 的提供方再挂 dsh-session-projection（0.3.0 起它注入 `sessionData`，挂反了它和后面依赖它的服务会晚一拍才起来）。
- `tests/endpoints.test.ts`：端点配置的默认值与校验（id 格式、重复 id、默认端点不存在）、生效端点的回退顺序、端点环境替换宿主的上游变量，`$NAME` 只在凭据存储、只在环境变量、两处都有（存储优先）、两处都没有（报错指出变量）时各自的结果（解析函数用替身）；用记录启动环境的假 `claude` 验证：解析期间的两条消息只启动一个进程，用的是存储里的值，期间切换端点就在新端点上启动，缺变量或会话已关闭时不启动进程；没配端点时：三个 `NATIVE_HARNESS_ANTHROPIC_*` 都没有就保留宿主的 `ANTHROPIC_*`，有 URL 和 token 时替换宿主的上游（宿主的 key 不留），只有 key 时只写 key，只有 URL 时报错指出缺的变量，有端点时不读这三个变量；假 `claude` 验证每个进程按启动时存储里的值启动，只有 URL 时不启动进程，目录进程也用这三个变量；切换提示显示在对话里且端点写进存储。
- 真实 CLI 烟测（端点）：在网关 A 上跑一轮（宿主的 `ANTHROPIC_*` 已清掉），空闲时切到网关 B 返回 `applied` 并释放进程，下一条消息在网关 B 上启动，先出"已切换到网关 B"再出 `endpoint` 事件，请求到达 网关 B（当时额度用完，返回 429）。
- `tests/terminal.test.ts`：终端会话列表排除 dsh 自己的会话、标题回退顺序、上限 30、开着的标记；按 id 查找；进程登记只认进程还在的条目，坏文件和非 json 文件跳过；`startOptions` 的四种组合；直接续接与副本的 origin 和提示、副本报出 id 后改为 resume、第一次 committed 清掉接管；换一个、取消、已有自己会话时拒绝、会话已打开时拒绝。
- 真实 CLI 烟测（接管）：一个会话里记一个词，再用构建后的 Adapter 以 `copy` 和 `resume` 各问一次，都答对；副本的 id 是 dsh 会话的 UUID，原会话文件不变；直接续接时原会话文件变长。在别的目录按 id resume 也能续上，内容追加在原目录的文件里。一个常用目录的真实终端会话列出 30 个、约 0.7 秒，正开着的 3 个都标为开着；按真实存储排除后，带 `native-harness` 标签的 dsh 会话不再出现。Claude CLI 在 SDK 模式下不接受 `cli` 标签（改记 `sdk-cli` / `sdk-ts`），没法用 SDK 造一个"终端会话"，所以列表本身只用真实终端会话验证过。浏览器里的界面还没验收。
- `tests/antigravity.test.ts`：用 ACP SDK 的 `agent()` app 搭脚本化的假 agy，经进程内连接驱动 Adapter，只通过 Harness Interface 断言。覆盖目录（模型系列与各自等级、模式、命令、用完关闭、缓存）、轮次结束时仍在跑的工具进后台任务列表并在结束时移出（中断和进程丢失不留）、新会话显式设置与 ref、等级不支持时的处理、resume 与 load（回放不进事件流）、fork 降级与 copy 报错、文本图片和命令输入、调用边界与工具配对（含轮次结束时仍开着的工具）、只在单次调用的轮次带用量、审批选项映射与先出工具卡片、提问识别与取消、`apply` 的 applied / rejected、模式同步、中断撤回审批后能继续、运行中发送排队、原生轮次的开始与结束、原生轮次让位给新输入、进程丢失后重连续接、上下文窗口、未登录提示、关闭。跳过权限检查：目录多出这个模式；agy 留在 `default`、没收到这个模式名；主会话和子代理的审批不弹卡片直接允许，工具卡片照常；提问、`switch_mode`、多个 `allow_once`、没有 `allow_once` 的请求仍交给用户；切进切出立即生效且不向 agy 发请求，从 `plan` 切入时把 agy 设回 `default`；agy 报回 `default` 不算切换，自己切到 `plan` 则离开这个模式。
- 真实 CLI 烟测（Antigravity，agy 1.5.15，个人账号，临时工作区）：用构建前的 Adapter 直接连 `agy acp`：目录约 20 秒，11 个模型系列各带等级、4 个模式、13 条命令；默认模式下运行 shell 命令先弹审批，允许后执行并拿到输出，调用边界正确；运行 `sleep 40` 时中断，轮次以 interrupted 结束，同一进程接着答下一轮，那一轮带用量；能拿到上下文窗口。后台任务另测了一次：常驻 `http.server` 在轮次结束后进 `tasks()`；从外部杀掉后 agy 报告结束，列表清空；另一轮被中断时 agy 结束了它（端口关闭）并报告，列表清空。浏览器里的界面还没验收。
- 真实 CLI 烟测（Antigravity 跳过权限检查，agy 1.5.25，个人账号，临时工作区）：直接走 ACP：`agy acp` 带不带 `--dangerously-skip-permissions`，报的模式都是 `default`、`accept-edits`、`auto`、`plan`；带上后 shell 命令和写 `.env` 都不发审批请求；不带时每个命令和写文件各发一个 `allow_once` 加 `reject_once` 的请求，答哪个就按哪个办；子代理的请求在同一个会话里，`toolCallId` 带子代理的前缀；`plan` 模式把计划写成文件后结束轮次，用正文请用户回复批准，`ask_question` 也是输出正文后结束轮次，这两种都没有发审批请求。用构建后的 Adapter：目录是 agy 的四个模式加 `skip-permissions`；`default` 模式下 `touch` 弹审批，拒绝后文件没建；`apply` 切到 `skip-permissions` 返回 `applied`，同样的命令和交给子代理的命令都不弹审批，文件建出来了，工具卡片照常；切回 `default` 返回 `applied`，又弹审批；全程没有 `mode` 事件。没验收的：`switch_mode` 类请求和带 Ask 规则、管理员策略的账号在真实 agy 上的表现，浏览器里的按钮和确认框。
- `tests/agent.test.ts`（组合在 `tests/agent-support.ts`）：NativeAgent 接 Fake harness 和安装版 dsh 的真实 Session（挂上 dsh 循环只为它注册的 `inbox`、`modelSelection` 投影），对会话事件序列断言。覆盖一轮多步骤和每步用量、检查点、实时帧、inbox 与循环投影一致、只有提示的输入不碰原生、插话立即转发并在下一次调用时显示、停止时中断并丢弃迟到输出、调用中途停止保留已输出部分、原生自发的轮次、模式同步、任务清单走 dsh 的 todo 工具、pre-step 附加的会话引用随消息转发、pre-step 拒绝、initiator 和 turn-stopping 的顺序、停止后原生续跑的插话只显示一次、准备期间停止、停止后发送、`keepInbox` 停止后排队消息不自动跑、`wake()` 让它们跑起来（停止还没收尾时也算数，inbox 空着时什么都不做）、准备中的插话在停止时撤回、dsh 落后原生几轮时工具结果不丢、跨调用仍开着的工具记 `unknown`、原生失败、打不开原生、原生会话中途结束后重开、`/model`、空闲回收和后台任务推迟回收、原生轮次晚于停止才开始、pre-step 失败不反复重试、轮次之间的提示、第一步占住系统头（之后由 dsh 循环接着写系统指令也能读回），以及 `retry.test.ts` 的五个重试场景。每个测试结束时用 dsh 的 `assertReleasedV4Relationships` 检查写出的日志，和持久化层每次加载时做的检查相同。
- `tests/retry.test.ts`：`api_retry` 到失败代码和原因的映射（连接错误、529、429、5xx、其他状态码、等响应头超时）和失败时追加的重试说明；经 TurnBridge 和真实 dsh 会话：几次重试后有响应，是同一 `retryId` 的 `llm/retry` 加各自的 `llm/retry-started`，turn 和 step 与 `step/start` 一致，正文里没有重试文字；停止时还在等待的重试不补 `llm/retry-started`，步骤结束后计时器也不补；下一次重试先于计时器到来时先补上一次的 `started`；同一步里响应中断后再重试接着这一步的那一串，后面的步骤再失败开新的一串；Claude Adapter 直接喂 SDK 帧：重试中失败的轮次报错带重试说明，`message_start` 之后的失败不带。
- `tests/overrides.test.ts`：三个 settings 文件的路径（含 `CLAUDE_CONFIG_DIR`）；只报值和传入不同、非空的上游变量，按文件顺序；缺失、损坏、没有 `env`、`env` 不是对象的文件跳过；提示只有文件和变量名，家目录写成 `~`；用等待 stdin 的假 `claude`：插件提供上游时提示一次，同一 dsh 会话再启动进程不重复，别的会话照样提示，插件没提供上游时不提示（测试把 `CLAUDE_CONFIG_DIR` 指到临时目录，不读开发者自己的 `~/.claude`）。
- 真实 CLI 烟测（请求重试、settings 覆盖）：Claude Code 2.1.328，`CLAUDE_CODE_MAX_RETRIES=3`，`NATIVE_HARNESS_*` 指向一个上游，会话目录的 `.claude/settings.local.json` 把 `ANTHROPIC_BASE_URL` 盖成拒绝连接的地址。经 TurnBridge 和 dsh 会话跑一轮：回复开头是覆盖提示；3 条同一 `retryId` 的 `llm/retry`（`TRANSPORT`，等待 0.5、1.1、2.3 秒）各跟一条 `llm/retry-started`；最后的报错是 ECONNREFUSED 加"重试了 3 次，历时 4 秒"。
- `tests/settings.test.ts`、`tests/interactions.test.ts`、`tests/todos.test.ts`、`tests/catalog.test.ts`：生效设置与配置默认（含 `fast`）、设置变更的合并、Codex 目录的 fast 档与每轮的 `serviceTier`、Claude 目录、关闭卡片、计划审阅、Codex 审批选项、任务清单映射、提前学到的上下文窗口、原生的 `compact` 不进 `/` 菜单但仍能解析、同名技能保留自己的行。
- `tests/native-command.test.ts`：哪些消息算 `/native`（一行纯文字、人打的；带附件、多行、别的来源都不算）；显示、列出、换模型（带或不带等级）、换等级、换模式；大小写；未知模型、模型没有的等级、未知子命令的报错；没有目录时原样交给 `select`；`next-turn` 与被拒；不带值的写法各自发出的卡片（标签、说明、当前值、选中后对应的那一行），`status`、带值的写法和读不到目录时不发。`tests/offers.test.ts`：卡片问一个问题，选中后执行对应的那一行；不是选项的答案不执行；同一会话的新卡片撤回前一张，别的会话不受影响；超时和插件卸载时撤回；agent 已被换掉时丢弃；关掉、没有客户端时不记日志，其他失败记日志。`tests/agent.test.ts` 里四个场景：单独一条 `/native` 不打开原生会话，回复是这一轮的正文；和普通输入一起到达时回复排在原生回答前面；插话进来的等当前轮结束后单独一轮，从不发给原生；处理函数抛错时仍然回复。
- 临时 `DSH_HOME` 的接口验收（`/native`，`agentLayer` 打开，dsh 0.2.3-alpha.3，Claude Code 2.1.332，直接调 HTTP 上的 Remote 接口，TungLamC/dotfiles#107）：Claude Code 预设的会话里 `commands/list` 有 `native`，普通会话没有。经 `commands/execute`：显示、列出模型、换模型带等级、换等级、换模式、未知模型、模型没有的等级、未知子命令，结果和 `nativeHarness/view` 的设置对得上，原生会话没有被打开。经 `session/prompt` 当消息发：约 1 秒回复，回复是这一轮的正文，原生会话没有被打开；切到 fable 后发真实问题，回答正常，`modelSelection` 记的是 fable；原生会话开着时换等级，下一轮正常；`/native` 后紧跟一条真实问题，各自成一轮；长任务运行中先后以 steer 和 queue 发两条 `/native`，都等任务结束，在同一轮里回复，没有发给原生；重启宿主后会话读得回，`/native` 可用，原生会话续接上之前的上下文。没验收的：Codex 和 Antigravity 会话、dsh 0.2.2-rc.5，以及 IM 机器人和手机端这些客户端本身。
- 定时任务：`tests/input.test.ts` 用安装版 dsh-schedule 的 `renderReminderFraming` 和 `renderRecurringReminderBatchFraming` 生成消息：来源 `schedule` 算用户输入；任务内容能原样取回（多行、引号和反斜杠、正文里出现 `reminder_prompt_json:`、空内容）；合并的提醒、带 `source_input_json` 的投递、不是 JSON 字符串或被截断的内容、带附件的消息都不拆。`tests/native-command.test.ts`：开头的 `/native` 行和正文分开，空行跳过，后面出现的 `/native` 行属于正文。`tests/agent.test.ts` 六个场景：任务内容原样到达原生（含开头的斜杠命令）而 dsh 的对话里保留原文；开头的行在打开原生会话之前依次执行，回复排在原生回答前面；只有 `/native` 行的任务不打开原生会话；被拒绝、处理函数抛错、没写取值的行各自让这一轮以 `error` 结束且什么都不发，之后会话照常接下一条消息；合并的提醒原样转发，其中有 `/native` 时多一条提示；当插话进来的定时任务不转发，等当前轮结束后单独一轮。`tests/bridge.test.ts`：隐藏 provider 路径按原文转发。
- 临时 `DSH_HOME` 的接口验收（定时任务，`agentLayer` 打开，dsh 0.2.3-alpha.4，Claude Code，直接调 HTTP 上的 Remote 接口）：`schedule/create` 建一次性任务，目标是每次新建对话、`agentPreset: claude-code-native`、工作目录是临时目录。任务内容以 `/native model <不存在的模型>` 开头时：dsh 按预设新开了会话，`user/message` 的来源是 `schedule`、正文是 dsh 的包装，`turn/end` 是 `error`，写着这一行、可选的模型和"定时任务没有开始"，没有 `assistant/message`，Claude Code 没有留下会话记录。以 `/native model haiku` 开头、后面一句指令时：会话里先有 `model/selection`（haiku），回复是 `/native` 的结果加 Claude 的回答，轮次 `completed`；Claude Code 自己的记录里用户消息只有那句指令，模型是 haiku。没验收的：投到已有对话的任务、合并的提醒和带观察数据的投递（只有单元测试）、Codex 和 Antigravity 会话、隐藏 provider 路径、自动化任务页面和对话里的显示。
- 临时 `DSH_HOME` 的接口验收（原生会话里的定时任务工具，`agentLayer` 打开，dsh 0.2.3-alpha.4，Claude Code，直接调 HTTP 上的 Remote 接口；profile 的 `hostTools.claude-code` 列出四个 schedule 工具，默认模式 `bypassPermissions`）：`session/create` 按 `claude-code-native` 建会话，`session/prompt` 让它建一个一次性任务。Claude 看到了这组工具并调用 `schedule_create`，对话里是一张 `schedule · schedule_create` 的工具卡片；返回的任务目标是 `new`，`create` 里是这个会话的工作目录和 `claude-code-native`。到点后 dsh 新开的对话跑在 Claude Code 上，回答了任务内容，轮次 `completed`。没验收的：`schedule_list`、`schedule_view`、`schedule_edit`，`this_session` 和 `new_once` 目标，需要审批的权限模式，Codex 和 Antigravity 会话，隐藏 provider 路径；预设里挂这个插件没有单元测试。
- `tests/permissions.test.ts`、`tests/preset.test.ts`：档位与原生模式的两个方向（只有免审批模式对应 `danger-full-access`，同名时档位名优先，Antigravity 的免审批模式是 Adapter 自己的 `skip-permissions`）；镜像只在档位不同时写，`auto` 和 `custom` 让位，部署没有目标档位时保持原样；命令不带参数、档位名、原生 id、`next-turn`、未知模式各自的结果，只有不带参数时发卡片。预设入口接安装版 `dsh-commands`：它的 `/permission` 只对作用域内的 agent 遮住全局命令，`/native`、`/compact` 只在作用域内存在，处理函数拿到 agent、harness 和原始参数，作用域销毁后全局命令恢复。组合根里的接线（`prepare`、`select`、`saveMode` 三个触发点）没有单元测试，见下一条。
- 临时 `DSH_HOME` 的接口验收（选择卡片和 `/compact`，dsh 0.2.3-alpha.4，Claude Code，直接调 HTTP 上的 Remote 接口；profile 里另挂一个测试插件监听 `user-questions/request`，代替客户端记下问题并作答，TungLamC/dotfiles#107）：原生会话的 `commands/list` 有不带 `definitionId` 的 `compact`，普通会话仍是 dsh 自己的。`/native status` 不发卡片；`/native` 约 0.4 秒返回文字，同时会话被问到要改哪一项，答 `model` 后发出模型卡片（当前模型有标注），答 `fable` 后会话里多出一轮：用户消息 `/native model fable`、`model/selection`、回复 `model fable · …`，原生会话没有被打开，`nativeHarness/view` 的模型是 fable。`/native model` 之后紧接 `/permission`：前一张卡片被撤回，后一张列出模式，答 `plan` 后模式是 plan。`/native effort` 的卡片答 `high` 后等级是 high。跑过一轮真实对话后执行 `/compact`：约 1 秒返回，会话里多出一轮（用户消息 `/compact`，回复「上下文已压缩」），Claude 的原生记录里出现压缩边界；`nativeHarness/commands` 不再列 `compact`。没验收的：卡片在各客户端上的显示和作答（网页、手机端、IM 机器人）、Codex 和 Antigravity 会话、隐藏 provider 路径、卡片超时和被关掉（只有单元测试）。
- 临时 `DSH_HOME` 的接口验收（权限命令，`agentLayer` 打开，dsh 0.2.3-alpha.3，直接调 HTTP 上的 Remote 接口，TungLamC/dotfiles#107）：Claude Code 预设的会话里 `commands/list` 给出本插件的 `/permission`（提示 `<mode>`，没有 `definitionId`），普通会话仍是 dsh 自己的。经 `commands/execute`：不带参数、`danger-full-access`、`plan`、`workspace-write`、`auto`、未知模式，返回的文字、`nativeHarness/view` 的模式和 `permissions` 投影的 `currentValue` 都对得上。`nativeHarness/select` 切到 `bypassPermissions`、`acceptEdits` 时档位跟着变。先用 `permissionPresets/set` 把档位改成 `danger-full-access` 再发一条消息：打开原生会话时改回 `workspace-write`，这一轮正常回复。没验收的：harness 自己切换模式这个触发点、Codex 和 Antigravity 会话、dsh 0.2.2-rc.5、隐藏 provider 路径，以及手机端和 IM 机器人这些客户端本身。
- `tests/bypass.test.ts`：`bypassRefused` 只在 root 且环境里没有沙箱标记时为真；用一个记录启动参数、应答 `set_permission_mode` 的假 `claude`，确认 `default` 模式的进程带 `--allow-dangerously-skip-permissions` 和 `--permission-mode=default` 启动，轮次还开着时切到 `bypassPermissions` 返回 `applied`，请求发给了同一个进程。
- 真实 CLI 烟测（不重启切到跳过权限检查，Claude Code 2.1.328，Agent SDK 0.3.303）：直接调 SDK，带 `allowDangerouslySkipPermissions`、`default` 模式下 Bash 仍走 `canUseTool`，拒绝后命令没有执行，随后 `setPermissionMode('bypassPermissions')` 成功；不带时同一个调用报 `session was not launched with --dangerously-skip-permissions`；`plan` 模式带不带表现一样。用 `unshare -r` 以 root 启动 CLI：`default` 模式不带参数正常回复，带上就报 `cannot be used with root/sudo privileges` 退出，再加 `IS_SANDBOX=1` 正常。用构建后的 Adapter：`default` 模式下一轮 `touch` 被审批拒绝、文件没建；`apply` 切到 `bypassPermissions` 返回 `applied`；下一轮同样的命令不再审批，文件建出来了。
- 真实 CLI 烟测（临时工作区）：两个 harness 各跑过读文件、审批写文件 + 关闭进程后 resume、运行中取消再发送、插话后停止（Codex 重发被丢弃的插话，Claude 由 CLI 自己续跑）；Claude 开启任务工具后的任务清单；`claude --resume`、`codex resume` 在 TUI 里打开 dsh 的会话。
- 临时 `DSH_HOME` 的浏览器验收（Agent 层，`agentLayer` 打开，dsh 0.2.3-alpha.3，TungLamC/dotfiles#76）：Claude Code 跑过新会话、一轮多步骤、终端和 diff 卡片、工作区变更卡片、原生自发的轮次、审批允许与拒绝、提问卡片、计划审阅、插话、排队、停止后再发、带图消息、分叉继承上下文、重启后恢复；Codex 跑过一步两个工具、审批、拒绝、插话、停止后再发。旧路径写的会话在新路径上继续，轮次编号连贯；新路径写的会话切回旧路径继续再切回来，上下文都在，每次都用 `assertReleasedV4Relationships` 校验落盘的日志。模式选择器：同引擎原地切，跨引擎开新会话后马上发消息，dsh「新会话」复用另一种引擎的空会话时出现刷新提示，刷新后可以对话。
- `tests/modes.test.ts`：模式菜单对各种 roster 的反应：名称和说明与 dsh 的 `presetDisplayText` 一致；智能体模式列出，隐藏的和关着的传统模式不列，加载失败的不列；聊天模式的显示条件，设置服务晚到也生效；不在菜单里的模式（含 `cordis`）的名字；没有默认模式；模式被关掉时暂存的选择作废；切换被拒（`agent-preset/locked`）时给出原因。
- `tests/keep-mode.test.ts`：复用空白会话又没带预设时带上它记着的预设；带了预设的不动；记着的预设已经不存在时按原样再调一次；别的失败原样抛出、不重试；还原后服务拿回自己的 `create`，类实例上不留下自己的属性。
- 临时 `DSH_HOME` 的浏览器验收（keep-mode，`agentLayer` 打开，没有发过消息，TungLamC/dotfiles#104）：在一个工作区里用模式按钮开出 Claude Code 空白会话，离开，再分别经工作区选择器、「新会话」按钮、侧栏的新建会话回来。不带 keep-mode 时（单机 0.2.3-alpha.3）第一步就被标成已删除、输入框禁用；带上之后三个入口拿到的都仍是 Claude Code 空白会话，输入框可编辑。跑过单机 0.2.3-alpha.3（不装 multi-host），以及经 multi-host 的远端工作区（远端 0.2.3-alpha.3，页面所在的一端分别是 0.2.3-alpha.3、0.2.3-alpha.2、0.2.2-rc.5）。
- 临时 `DSH_HOME` 的浏览器验收：预设、composer 两个按钮（默认值、无"默认"项、权限名称）、`/` 分组、工具卡片、用量控件、第一轮即有上下文环、原生会话按钮与面板、计划待审卡片与获批后的模式同步、普通会话不受影响。

## 6. 待办

- Codex 的调用边界和用量归属需要录制回放的契约测试。协议目前没有单次调用的标识。
- Antigravity 的调用级用量、插话、单独停止子代理和后台任务，要等 ACP（或 agy）提供对应的稳定能力。
- 原生的子代理用量、限额只作为后续的 dock 展示，不进入 dsh 的步骤用量。子代理进 dsh 子代理面板可以用 `ctx.subagents` 的公开接口做（为每个原生子代理建真实子会话），工作量较大，未做。
- 子代理目前只在任务列表里显示状态、用量和停止，不能看完整对话或单独插话。
- 等 dsh 修好冷会话取服务的顺序和客户端目录失效后，再评估技能是否改走隔离的技能注册表。
