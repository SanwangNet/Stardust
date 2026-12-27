# Stardust Sandbox S2 — 持久化沙盒调度架构设计（S2.1～S2.3 与 S2-Final 收口）

本文档定义 Stardust Sandbox **S2 阶段（Sandbox Scheduler）** 的总体架构与状态模型，涵盖 **S2.1（持久化沙盒调度核心）**、**S2.2（自动冻结、休眠与内存压力回收）**、**S2.2.1（独立冻结资源回收通道）**、**S2.3（调度管理 API 与 WebUI）** 以及 **S2-Final（可靠性收口与跨平台/Linux 验收规范）**。

> [!IMPORTANT]
> S1 / S1.1 / S1.2 已完成底层 Rootless Podman 运行时、受控 Unix Socket Worker 桥接、跨账户最小 POSIX ACL 只读挂载、目录授权撤销收敛及 PVE 非特权 LXC 实机 A–H 验收。S2 将 S1 视为稳定的底层执行层：**`SandboxScheduler` 作为 Stardust Core 内唯一的沙盒调度单例，统一负责槽位控制、独立回收通道、持久化 FIFO 队列、执行租约、管理 API 编排与状态对账，绝不直接调用 `podman` CLI，不允许 HTTP 路由绕过 Scheduler 操作 Runtime 或 SQLite，也不持有任何额外宿主机权限**。整个 S2 阶段保持 `agentExposureEnabled = false`（不向 Agent 暴露 Sandbox Tool，不进入 S3，不引入 Web Terminal 或容器文件浏览器）。

---

## 一、设计目标与分层职责

Stardust 面向个人低功耗自部署环境（典型基线如 1 vCPU、2 GiB RAM 的非特权 LXC 或轻量虚拟机）。沙盒**存在数量**（持久文件系统保留在磁盘上的沙盒数）与**同时运行数量**（占用 CPU 调度与活跃内存的工作容器数）必须解耦：

```text
Stardust Core (User=stardust, Delegate=no)
  ├── SandboxScheduler (S2.1 新增：槽位分配 / SQLite 持久队列 / 执行租约 / 状态协调与重启对账)
  ├── StorageService   (已有：目录授权变更与星核停用事件 -> 最高优先级触发调度抢占隔离)
  └── SandboxRuntime   (S1 已完成：WorkerSandboxRuntimeClient / PodmanRuntime)
          │
          │ 受控本地 Unix Domain Socket (/run/stardust-sandbox/worker.sock)
          ▼
Sandbox Runtime Worker (User=stardust-sandbox) -> Rootless Podman (cgroup v2 + UserNS)
```

### 默认调度策略参数

| 参数字段 | 默认值 | 允许范围 | 语义说明 |
| :--- | :--- | :--- | :--- |
| `maxConcurrentRunning` | `1` | `1 .. 64` | 全局同时占用运行槽位的最大沙盒实例数。调低上限时采用**自然排空**，绝不强行中断在途租约。 |
| `idleFreezeSeconds` | `180` | `10 .. 86400` | 沙盒最后一个有效执行租约释放后进入空闲冻结的目标时长（S2.1 持久化存储并维护计时起点，S2.2 启用自动触发）。 |
| `freezeHibernateSeconds` | `600` | `30 .. 604800` | 沙盒处于冻结态持续无新租约后转入休眠（停止容器释放内存）的目标时长（S2.1 持久化预留，S2.2 启用自动触发）。 |
| `memoryPressureReclaimEnabled` | `true` | `boolean` | S2.2 内存压力下优先回收已冻结沙盒的策略开关（S2.1 仅预留策略接口，不设具体内存阈值）。 |

---

## 二、三维正交状态模型（严禁混用）

为避免物理容器状态、调度槽位归属与排队请求生命周期相互污染，S2 将状态严格拆分为三个正交维度：

### 2.1 容器物理状态（`SandboxPhysicalState`）

唯一权威来源为 S1 `SandboxRuntime.inspect(sandboxId)`（及 `list()`），绝不凭数据库记录或子进程退出码臆断：

- `absent`：Runtime 中尚未创建该容器（`inspect` 返回 `SANDBOX_NOT_FOUND`）。
- `created`：容器已创建但从未启动，无活跃进程，持久卷已就绪。
- `running`：容器内 Linux 进程正常运行（`running === true && paused === false`）。
- `frozen`：真实 cgroup v2 freezer 暂停态（`paused === true`），原进程树与内存驻留页完整保留，不消耗 CPU。
- `stopped`：容器进程已终止（`running === false && paused === false`），根文件系统可写层、已装依赖、`/home/agent` 与 `/output` 持久卷完整保留。
- `destroyed`：沙盒容器及专属命名卷已物理销毁。
- `error`：底层运行时错误或处于 `adminInterventionRequired` 安全隔离态。
- `unknown`：Worker 暂不可达或 `inspect` 失败，处于未知态（采取 **Fail-Closed** 保守槽位核算）。

### 2.2 沙盒调度与槽位状态（`SandboxSchedulingState`）

描述 Core 调度器视角下的实例生命周期层级与**运行槽位（`slotHeld`）**占用关系（注意：**`queued` 不是容器状态也不是实例调度状态**）：

| 调度状态 | 对应物理状态 | 占用运行槽位 (`slotHeld`) | 状态说明 |
| :--- | :--- | :--- | :--- |
| `provisioning` | `absent` -> `created` | **是（预留 1 槽位）** | 正在创建沙盒环境，防止并发创建/启动超额分配槽位。若仅创建不启动，在 `inspect` 确认为非运行态后释放槽位。 |
| `activating` | `created`/`stopped`/`frozen` -> `running` | **是（预留 1 槽位）** | 正在执行挂载重配置、`start` 或 `resume` 以进入运行态。 |
| `running` | `running` | **是（占用 1 槽位）** | 容器已确认运行，可持有 `0..N` 个并发执行租约。当 `activeLeaseCount === 0` 时开始累计 `idleSince`。 |
| `freezing` | `running` -> `frozen` | **是（保持占用）** | 正在调用 `runtime.freeze()`；**必须在 `inspect` 确认 `paused === true` 后才释放槽位**。 |
| `frozen` | `frozen` | **否（0 槽位）** | 真实 cgroup 冻结完成，释放运行槽位，记录 `frozenAt`，保留原进程与内存。 |
| `stopping` | `running`/`frozen` -> `stopped` | **运行态停机保持原业务槽位；冻结态回收使用独立回收通道（0 业务槽位）** | 正在停止容器转入休眠；冻结沙盒停机占用全局唯一的独立资源回收通道（`reclaimLaneHeld = true`，上限固定为 `1`），**必须在 `inspect` 确认物理停机后才释放对应业务槽位或回收通道**。 |
| `hibernated` | `created` 或 `stopped` | **否（0 槽位）** | **休眠态**：容器已停止，进程内存已释放，完整持久文件系统与已安装软件保留。不使用 CRIU，不承诺恢复原内存进程。 |
| `destroying` | `*` -> `absent` | **原持有则保持占用** | 正在销毁沙盒；确认物理不存在后释放槽位。 |
| `destroyed` | `absent` / `destroyed` | **否（0 槽位）** | 沙盒已销毁。 |
| `quarantined` | `error` / 隔离锁定 | **未确认停机则保守占用** | 因目录授权撤销收敛失败等进入需管理员介入状态，阻断一切普通调度请求。 |
| `degraded_unknown` | `unknown` | **原持有则保守保留** | Worker 离线无法核实真实状态，保守保留原已占槽位直至恢复对账。 |

### 2.3 调度请求执行状态（`SchedulerRequestStatus`）

描述每一次提交给 `SandboxScheduler` 的请求（执行命令、获取执行租约或受控状态操作）的自身生命周期：

- `queued`：在 SQLite 持久队列中按 `queue_seq` FIFO 等待可用运行槽位或同沙盒前置状态转换。支持等待期随时取消（`cancelRequest`）。
- `preparing`：已分配/复用目标沙盒运行槽位，正在准备容器（创建、挂载重配置、启动或恢复）并签发执行租约，**尚未向容器内下发用户命令**（`execDispatched = false`）。
- `executing`：执行租约已生效且命令/负载**已下发至 Runtime**（`execDispatched = true`）。
- `succeeded`：请求完成，关联租约已释放。
- `failed`：请求因 Runtime 错误、配额/授权拒绝或前置状态非法而失败，记录稳定 `failureCode` 与脱敏 `failureReason`，租约已释放。
- `cancelled`：在 `queued` 排队阶段被取消（零容器副作用），或在执行中被调用方 `AbortSignal` / `cancelRequest` 取消并完成收敛。
- `interrupted`：在命令尚未下发前（`execDispatched = false`）因 Core 重启停机或高优先级安全授权撤销被中断，明确未产生容器内命令执行。
- `unknown_outcome`：命令已下发至容器（`execDispatched = true`）后发生 Core 崩溃/重启，无法在不重放副作用的前提下确认最终退出状态；**永久记录为未知结果，绝不自动重放**。

---

## 三、核心调度不变量

### 3.1 运行槽位预留、归并与自然排空

1. **单实例至多一槽位**：任意沙盒实例在任意时刻 `slotHeld` 只能为 `false`（`0`）或 `true`（`1`）。同一沙盒的多个并发请求或并发租约共享该沙盒已持有的同一个运行槽位，**绝不重复占用槽位**。
2. **先预留、后操作；先核验、后释放**：
   - 任何可能使沙盒进入 `running` 的转换（`create`、`start`、`resume`、带自动激活的 `acquireLease` / `execute`）必须在内存与 SQLite 中先完成槽位预留（确保 `occupiedSlots <= maxConcurrentRunning`，仅自然排空期间已持有槽位的实例除外），随后才发起 Runtime RPC。
   - 释放槽位前必须调用 `runtime.inspect(sandboxId)` 核验真实物理状态：仅当确认容器处于 `frozen`（`paused === true && running === false`）、`stopped`/`created`（`running === false && paused === false`）或 `SANDBOX_NOT_FOUND` 时，才将 `slotHeld` 置为 `0` 并唤醒下一条 FIFO 请求。若 `freeze` 或 `stop` 失败导致容器仍在运行或状态 `unknown`，必须保持 `slotHeld = 1`。
3. **降低并发上限的自然排空（Natural Drain）**：
   - 当管理员将 `maxConcurrentRunning` 从 `M` 调低至 `N`（当前已占槽位数 `occupiedSlots > N`）时，调度器**不强制冻结、不强制停止、不中断**任何正在运行或持有租约的沙盒。
   - 只要 `occupiedSlots >= N`，调度器不再向未持有槽位的沙盒分配新槽位；随着现有运行沙盒后续正常冻结或休眠释放槽位，占用数自然回落至 `<= N`。

### 3.2 FIFO 持久队列与同沙盒归并

1. **严格单调 FIFO 序号**：每条入队请求在 SQLite 事务中分配严格递增的 `queue_seq` 与 `queued_at` 时间戳。
2. **同沙盒请求归并**：
   - 若目标沙盒已处于 `running`（且未在执行 `freezing` / `stopping` / `destroying` / 授权撤销隔离），新到达的同沙盒租约或执行请求直接复用该沙盒现有槽位，无需新槽位。
   - 若多个请求都在等待同一个尚未获得槽位的沙盒 `sbx-k`（例如 `[Req1(sbx-k), Req2(sbx-k)]`）：当按队首 `Req1(sbx-k)` 的 FIFO 顺序为 `sbx-k` 分配到 **1 个**运行槽位后，只需执行一次容器启动/恢复，同沙盒等待队列中的 `Req1`、`Req2` 共享该槽位获取各自租约，不消耗第二个槽位。
3. **等待取消**：处于 `queued` 状态的请求调用 `cancelRequest(requestId)`（或触发 `AbortSignal`）时，立即在 SQLite 中原子更新为 `cancelled`，从等待队列移除，不触发任何容器启动且不影响队列中后续请求的 FIFO 顺序。

### 3.3 执行租约与空闲计时起点

1. **租约保护**：沙盒持有至少一个有效执行租约（`activeLeaseCount > 0`）期间：
   - `idleSince` 恒为 `null`；
   - 拒绝所有因空闲策略（`policy_idle`）或普通调度/内存压力（`policy_pressure`）发起的冻结或停止请求（返回 `409 SANDBOX_LEASE_ACTIVE`）；
   - 普通非强制手动 `freeze` / `hibernate` 在存在活跃租约时同样默认拒绝，防止误断正在编译、测试或导出文件的任务。
2. **空闲计时起点**：
   - 每次租约获取与释放均更新 `lastActivityAt`；
   - **仅当最后一个活跃租约释放（`activeLeaseCount` 从 `> 0` 归零）且沙盒仍处于 `running` 状态时**，才将 `idleSince` 设为当前时钟时间戳；绝不以“最近一次命令提交时间”误判长耗时任务为空闲。
   - 一旦新的租约建立，立即将 `idleSince` 清零为 `null`。

### 3.4 同沙盒串行状态机与授权撤销最高优先级

1. **单实例状态转换互斥**：每个 `sandboxId` 拥有独立的状态转换互斥锁（Per-Sandbox Transition Mutex）。同一沙盒的 `create`、`start`、`resume`、`freeze`、`hibernate`（`stop`）、`reconfigureMounts`、`destroy` 与 `reconcile` 严格串行化执行；操作前后均通过 `runtime.inspect` 校验物理前置与后置条件。
2. **授权撤销优先于一切普通调度策略**：
   - 当收到 `StorageService` 目录授权变更/撤销通知或星核停用/卸载事件时，`handleGrantRevocation` 享有最高抢占优先级：
   - 立即向受影响沙盒的所有活跃租约与在途请求广播撤销中断信号，取消该星核下因授权失效无法继续排队的请求，调用 `runtime.convergeRevokedMounts` 强制停止运行或冻结中的旧挂载容器，并通过 `runtime.inspect` 对账：
     - 若确认物理停机，将活跃租约标记为 `revoked`，实例置为 `hibernated` 并释放运行槽位，唤醒后续健康排队请求；
     - 若停机失败（如 Worker 离线），实例进入 `quarantined`（保留保守槽位占用并拒绝后续一切启动/恢复/执行，直至管理员修复收敛）。

---

## 四、SQLite 持久化数据模型与重启对账

### 4.1 表结构设计（复用 Core 主 SQLite 数据库，保持回滚兼容）

为不引入外部数据库且与现有备份/恢复机制（`conversations.sqlite`）原子一致，S2.1 在当时的 Core Schema 20 SQLite 数据库中以幂等附加表方式安装以下 4 张表（当时保持 `stardustDataFormat = 2` 不变，确保 WebUI 回滚兼容性，同时支持测试注入独立 `DatabaseSync`）。当前 Schema 21 保留这些表并增加 Memory split 结构：

1. **`sandbox_scheduler_policy`**：单行配置表（`id = 1`），持久化 `max_concurrent_running`、`idle_freeze_seconds`、`freeze_hibernate_seconds`、`memory_pressure_reclaim_enabled`、`updated_at`。
2. **`sandbox_scheduler_instances`**：沙盒调度状态表
   - `sandbox_id TEXT PRIMARY KEY`
   - `starcore_id TEXT`, `display_name TEXT`
   - `physical_state TEXT NOT NULL`
   - `scheduling_state TEXT NOT NULL`
   - `slot_held INTEGER NOT NULL CHECK(slot_held IN (0, 1))`（仅约束普通业务运行槽位 `maxConcurrentRunning`）
   - `reclaim_lane_held INTEGER NOT NULL DEFAULT 0 CHECK(reclaim_lane_held IN (0, 1))`、`reclaim_locked INTEGER NOT NULL DEFAULT 0 CHECK(reclaim_locked IN (0, 1))`、`reclaim_reason TEXT`、`reclaim_started_at_ms INTEGER`、`reclaim_started_at TEXT`（独立冻结资源回收通道占用、原因、起始时间与未知态保守锁定标记）
   - `active_lease_count INTEGER NOT NULL DEFAULT 0 CHECK(active_lease_count >= 0)`
   - `reconfiguration_required INTEGER NOT NULL DEFAULT 0 CHECK(reconfiguration_required IN (0, 1))`
   - `admin_intervention_required INTEGER NOT NULL DEFAULT 0 CHECK(admin_intervention_required IN (0, 1))`
   - `last_error_code TEXT`, `last_error_message TEXT`
   - `last_activity_at_ms INTEGER`, `last_activity_at TEXT`
   - `idle_since_ms INTEGER`, `idle_since TEXT`
   - `frozen_at_ms INTEGER`, `frozen_at TEXT`
   - `hibernated_at_ms INTEGER`, `hibernated_at TEXT`
   - `created_at TEXT NOT NULL`, `updated_at TEXT NOT NULL`
3. **`sandbox_scheduler_requests`**：持久化 FIFO 请求队列表（**不落盘任何敏感环境变量或原始 `stdin` 字节流**，仅保存脱敏操作摘要与调度元数据）
   - `queue_seq INTEGER PRIMARY KEY AUTOINCREMENT`
   - `request_id TEXT NOT NULL UNIQUE`
   - `sandbox_id TEXT NOT NULL`
   - `starcore_id TEXT`
   - `kind TEXT NOT NULL CHECK(kind IN ('execute', 'lease', 'slot_ticket', 'lifecycle'))`
   - `operation TEXT NOT NULL`
   - `durable_ticket INTEGER NOT NULL DEFAULT 0 CHECK(durable_ticket IN (0, 1))`
   - `scheduler_epoch TEXT NOT NULL`
   - `status TEXT NOT NULL CHECK(status IN ('queued', 'preparing', 'executing', 'succeeded', 'failed', 'cancelled', 'interrupted', 'unknown_outcome'))`
   - `exec_dispatched INTEGER NOT NULL DEFAULT 0 CHECK(exec_dispatched IN (0, 1))`
   - `lease_id TEXT`
   - `queued_at_ms INTEGER NOT NULL`, `queued_at TEXT NOT NULL`
   - `started_at_ms INTEGER`, `started_at TEXT`
   - `finished_at_ms INTEGER`, `finished_at TEXT`
   - `failure_code TEXT`, `failure_reason TEXT`
   - `updated_at TEXT NOT NULL`
4. **`sandbox_scheduler_leases`**：执行租约审计与恢复表
   - `lease_id TEXT PRIMARY KEY`
   - `sandbox_id TEXT NOT NULL`
   - `request_id TEXT`
   - `scheduler_epoch TEXT NOT NULL`
   - `purpose TEXT`
   - `status TEXT NOT NULL CHECK(status IN ('active', 'released', 'revoked', 'interrupted'))`
   - `acquired_at_ms INTEGER NOT NULL`, `acquired_at TEXT NOT NULL`
   - `released_at_ms INTEGER`, `released_at TEXT`
   - `release_reason TEXT`

> **有界终态历史保留（S2-Final）**：为避免长期运行导致 SQLite 请求与租约历史无限增长，`SandboxSchedulerStore` 对已进入终态的记录执行有界裁剪（`MAX_RETAINED_TERMINAL_REQUESTS = 1000`、`MAX_RETAINED_TERMINAL_LEASES = 1000`）。活跃记录（`queued` / `preparing` / `executing` 请求及 `active` 租约）绝不参与裁剪；请求裁剪按 `queue_seq` 淘汰最早的常规终态记录，并优先保留 `unknown_outcome` 审计记录以供故障排查。

### 4.2 Core 与 Worker 重启对账协议（`reconcile()`）

1. **Core 进程重启收敛（基于 `scheduler_epoch`）**：
   - 上一代 Core 遗留的 `active` 租约统一结算为 `interrupted`（`CORE_RESTART`），实例 `active_lease_count` 重新按当前存活 epoch 归零核算。
   - 上一代 Core 遗留的 `executing`（或 `exec_dispatched = 1`）请求统一结算为 **`unknown_outcome`**（`EXECUTION_OUTCOME_UNKNOWN_ON_RESTART`），**绝不自动重新入队或重放**。
   - 上一代 Core 遗留的 `preparing`（`exec_dispatched = 0`）及无持久化票据宿主的内存会话 `queued` 请求统一结算为 **`interrupted`**（明确标记命令未曾下发）；通过持久化排队票据接口（`enqueueSlotTicket`）登记的跨重启等待票据则按原 `queue_seq` 保留 `queued` 状态，支持重启后继续查询、取消或认领调度。
2. **Worker 重启或数据库与物理状态漂移对账**：
   - 调用 `runtime.list()` 与逐实例 `runtime.inspect(sandboxId)`：
     - 物理实际 `running`（即使数据库原记录为 `frozen`、`hibernated` 或无记录）-> 立即纳管并置为 `schedulingState = 'running'`、**`slot_held = 1`**、补齐 `idleSince`；
     - 物理实际 `frozen`（数据库原记录为 `running`）-> 更新为 `schedulingState = 'frozen'`、**`slot_held = 0`**、补齐 `frozenAt`；
     - 物理实际 `stopped` / `created`（数据库原记录为 `running` / `frozen`）-> 更新为 `schedulingState = 'hibernated'`、**`slot_held = 0`**；
     - 物理 `SANDBOX_NOT_FOUND` -> 更新为 `physicalState = 'absent'`、`schedulingState = 'destroyed'`、**`slot_held = 0`**；
     - Worker 暂不可达 -> 原 `slot_held = 1` 或 `reclaim_lane_held = 1` 的实例转入 `degraded_unknown`，分别保守保留业务槽位占用或保守锁定独立回收通道（`reclaim_locked = 1`），禁止盲目释放预留引发宿主机并发扩张。

---

## 五、S2.2 自动资源回收与唤醒

### 5.1 协调器与时间

Core 在已配置 Runtime 的启动对账返回后启用单一回收协调器。Worker 暂不可达时，协调器按 5–60 秒指数退避重新对账。普通聊天部署仅做 SQLite epoch 恢复。协调器通过现有 Scheduler 选择候选、申请转换和核验状态。每次只运行一个周期，使用一个可取消定时器安排最近的空闲、冻结、认领、观测或重试截止时间。策略变更、队列变更、最后一次租约释放与状态同步会重新计算截止时间。无回收对象时停止内存采样。关闭时撤销定时器和回收信号，异步操作越过等待点后须经关闭检查方可继续访问 SQLite。

默认空闲 180 秒、冻结后 600 秒。生产进程以启动时的墙钟加单调经过时间计算持久时间戳，避免运行中系统校时拉长或提前触发回收。重启以实际 Runtime 状态对账，同态保留有效的 idleSince / frozenAt，异常未来时间戳重置为对账时刻。启动时已到期的候选在对账后重新评估。系统服务停机及维护时仍走 S1 的物理停机流程，由重启对账识别停机结果。

### 5.2 状态转换与公平性

候选查询只给出快照。Scheduler 在原有同沙盒串行转换链内，在 Runtime 前置检查前后核验当前策略、计时起点、活跃租约、待激活请求及授权状态。新的请求排队也能使尚未下发的回收放弃。Runtime 检查确认真实冻结之后立即释放运行槽位并调度 FIFO。冻结保留进程现场；休眠经物理停机确认后释放进程，保留容器可写层、依赖与数据卷。唤醒先申请槽位，再依据实际状态 resume 或 start。

Podman（cgroup v2 freezer）停止冻结容器前需经受控临时 `unpause` 再投递终止信号并核验退出。S2.2.1 建立与业务运行槽位（`maxConcurrentRunning`）严格解耦的**独立资源回收通道**（全局最大同时回收数固定为 `1`）：

- **职责与安全边界**：独立回收通道仅用于 `frozen` 沙盒的受控物理停机（默认有界过渡超时与短停机宽限，不放宽原有 CPU、内存与 PIDs cgroup 限制）；**严禁**用于创建沙盒、普通 `start` / `resume`、签发执行租约或执行任何用户/Agent 命令。
- **消除运行槽位饥饿**：当 `maxConcurrentRunning = 1` 且其他沙盒长期持有有效执行租约或业务 FIFO 队列连续交接时，到期或处于内存压力下的冻结沙盒无需等待普通业务运行槽位空档，即可通过独立回收通道串行完成物理停机（至多额外允许 1 个处于受控停机转换中的容器，并非新增业务运行容量），且绝不中断其他沙盒的有效执行租约。
- **并发互斥与失败保守锁定**：在临时解除冻结前，必须在同沙盒转换锁内重新核验真实容器物理状态、零有效租约、最新 `frozenAt`、无待激活请求、当前回收策略与授权隔离状态，并在 SQLite 事务中原子取得唯一回收通道。同沙盒停机期间禁止签发租约或执行新命令，并发到达的新请求安全进入 FIFO 队列等待物理停机完成后再按业务槽位启动。若停机失败且物理状态未知（或异常解冻后超出业务槽位上限），不得盲目释放回收通道继续扩大并发，而是将回收通道置为保守锁定（`reclaimLocked = true`）、记录诊断、指数退避并通过 `reconcile()` 对账恢复。
- **授权撤销最高抢占优先级**：Storage 目录授权撤销不依赖也不等待独立回收通道；若目标沙盒自身正在回收或排队等待回收，立即中止在途回收信号并执行 S1 安全停机隔离收敛。

未认领持久槽位票据自原始 queuedAt 起保留 FIFO 顺序最多 10 分钟。过期按 cancelled 审计，取消代码保持可查询。认领指活跃调用者成功绑定等待器，之后按普通 FIFO 等待；期限不作用于已认领等待者或执行租约。重启后无活跃认领者，沿用原票据时间。未来异常票据时间视为过期。未知命令结果按 S2.1 审计规则处理。

### 5.3 cgroup v2 内存压力

只读观测使用 /proc/self/cgroup 与 mountinfo 定位 cgroup v2。对现有 systemd 部署，Worker 位于 system.slice，Rootless 容器可能位于 Worker 子层级或其账户的 user.slice。观察覆盖这些分支的共同祖先及其可见上层。Core 叶级、单个容器配额和宿主机 MemAvailable 不参与共同预算计算。未知部署布局、视图上层缺失、控制文件无法读取、数据格式错误或采样过期时，压力观测不可用。正常定时回收继续运行。

逐层读取 memory.max、memory.current、memory.stat、memory.high 与 memory.events。有限且有效的 memory.high 可先于 memory.max 限制预算。估算可回收缓存在 inactive_file 与扣除共享、脏页和正在回写页后的 file 余量中取较小值。按各层临界余量判定压力，同时保留最紧的上限与剩余预算供诊断。memory.events 计数用于观测内核回收与 OOM 信号。预留取 256 MiB 和上限 15% 的较大值，封顶为上限的 25%。默认每 15 秒采样，连续两次低于预留进入压力，连续两次达到预留加上限 5% 的恢复线后退出压力。当前样本达到安全水位即暂停进一步回收。压力期间只考虑最早冻结且没有有效租约或待激活请求的沙盒，通过全局上限为 1 的独立回收通道串行提前休眠，不受业务运行槽位满载或连续 FIFO 交接阻塞。每次确认一台物理停机后立即重新观测，达到恢复安全水位即刻停止进一步回收。失败目标按指数退避（上限 60 秒）抑制无限重试；回收通道处于异常未知态保守锁定时暂停后续回收直至完成对账。没有合格目标时记录压力未缓解，保留运行中的任务。

### 5.4 S2.2.1 快照与调度收口

Core 通过 `SandboxScheduler.getSchedulingSnapshot()` 提供进程内只读快照，包含有效策略、普通业务运行槽位使用情况（`slots`）、独立回收通道快照（`reclaim`：通道占用与可用容量、正在回收的沙盒、回收原因、回收开始时间、最近回收结果、异常保守锁定及重试/对账退避状态）、实例保留时钟与预计截止时间、内存观测与压力状态以及协调器诊断。快照仅供 Core 内只读调用，内存观测结果不含宿主机路径。

---

## 六、S2.3 调度管理 API、WebUI 与 S2-Final 验收规范

### 6.1 导航定位与职责边界

在管理界面「沙盒」导航组下拆分为两个职责独立的子页面：

- **沙盒运行时（`#/model/sandbox`）**：负责 S1.2 宿主机环境预检、安装、修复、卸载、基础镜像构建与 A–H 实机自检。
- **调度管理（`#/model/sandbox/scheduler`）**：负责运行槽位与独立回收通道概览、cgroup v2 环境内存压力观测、沙盒实例列表与受控生命周期操作、调度策略配置、FIFO 请求队列与最近回收诊断。不提供任意容器创建、Web Terminal、文件管理或宿主机命令执行；`agentExposureEnabled` 动态反映 `sandbox` 星核是否已安装并启用（默认未安装时为 `false`，启用后通过 Core Service Broker 受控接入并实时同步实例、槽位、租约与请求状态）。

### 6.2 调度管理 HTTP API（8 个受控端点）

所有管理接口严格复用 Core 唯一的 `SandboxScheduler` 单例（初始化并发调用经 `activeInitPromise` 与 `reconcileChain` 串行化去重；服务关闭竞态由 `serverClosing` 与 `shutdownSync()` 同步收敛）：

| 方法与路径 | 状态码 | 行为与安全语义 |
| :--- | :--- | :--- |
| `GET /api/v1/sandbox/scheduler` | `200` | 只读返回调度器顶层状态（区分 `runtime_uninstalled`、`scheduler_initializing`、`worker_unreachable`、`degraded_or_quarantined`、`healthy_empty`、`healthy`）、策略与校验范围、业务槽位与自然排空、独立回收通道、cgroup v2 内存压力视图及实例计数。 |
| `GET /api/v1/sandbox/scheduler/instances` | `200` | 只读分页查询实例列表（支持 `status=all\|running\|frozen\|hibernated\|abnormal`、`limit=1..100`、`offset=0..10000`）。 |
| `GET /api/v1/sandbox/scheduler/instances/:id` | `200` / `404` | 只读查询单实例详情：严格区分配置资源配额上限与已缓存的实际观测用量（绝不伪造实时 CPU/RAM/磁盘数值）、持久卷与授权隔离状态、有效执行租约、脱敏诊断及最近关联请求。 |
| `GET /api/v1/sandbox/scheduler/requests` | `200` | 只读分页查询调度请求队列与历史记录（支持显式 `status`、`sandboxId`、`limit`、`offset` 白名单过滤）。 |
| `GET /api/v1/sandbox/scheduler/requests/:id` | `200` / `404` | 只读查询单条调度请求详情（对 `unknown_outcome` 明确标注禁止自动重放）。 |
| `PUT /api/v1/sandbox/scheduler/policy` | `200` | 更新调度策略并立即生效；调低 `maxConcurrentRunning` 采用自然排空；Runtime 未安装时允许安全读写策略且不拉起 Worker 或调用 Podman。 |
| `POST /api/v1/sandbox/scheduler/instances/:id/actions` | `200` / `202` | 受控实例动作（仅允许 `{"action": "freeze"\|"hibernate"\|"wake"\|"start"\|"destroy"}`，拒绝 `force` 等任何绕过参数）。活跃租约存在时拒绝冻结、休眠与销毁；销毁仅移除目标容器与专属命名卷，不影响 `Storage` 共享目录。 |
| `POST /api/v1/sandbox/scheduler/requests/:id/cancel` | `200` / `409` | 仅允许取消 `queued` 状态请求；若请求在取消竞争中已进入 `preparing` / `executing` / 终态，返回真实 `409` 状态，绝不伪造取消成功或打断正在执行的租约。 |

**统一安全与零副作用约束**：
- 强制校验系统初始化状态（未初始化返回 `403 SETUP_REQUIRED`）、可信访问来源、`X-Stardust-Control-Token`、写接口 Same-Origin `Origin`、`Cache-Control: no-store`、`4096` 字节请求体上限、JSON 字段白名单、查询参数白名单与重复键拒绝（`400 INVALID_QUERY_PARAMS`）、非法 URL 百分号编码拒绝（`400 INVALID_INPUT`）。
- 全部 `GET` 接口保持**零业务副作用**：不拉起 Worker、不执行 `podman`、不触发 `reconcile()` 或 `probe()`、不触发模型调用、不创建调度请求、不改变容器物理状态。
- 所有错误消息、宿主机绝对路径（如 `/var/lib/stardust-sandbox/...`、`/run/stardust-sandbox/worker.sock`）与 64 位十六进制 IPC 凭据均经 `sanitizeSchedulerDiagnosticText` 严格脱敏。

### 6.3 异步生命周期激活与内存压力滞回展示

1. **受控异步激活（`submitLifecycleActivation()`）**：
   - `wake`（冻结 -> 运行）与 `start`（休眠 -> 运行）可能因业务运行槽位满载而在 FIFO 队列中等待，HTTP 接口绝不挂起等待槽位，而是在持久化写入 `sandbox_scheduler_requests`（`kind = 'lifecycle'`）后立即返回 `202 Accepted` 与真实 `requestId`。
   - 同实例存在排队或准备中的激活等待者时拒绝重复提交（`409 SANDBOX_REQUEST_INVALID_STATE`）；与后续同沙盒 `acquireLease` / `execute` 共享同一槽位时自动归并物理恢复操作，避免重复 `start` / `resume`。
   - 物理容器确认为 `running` 后，在同一沙盒串行事务内调用 `completeLifecycleActivation()` 原子结算请求为 `succeeded` 并更新 `lastActivityAt` 与 `idleSince`，**不写入瞬态 `sandbox_scheduler_leases` 记录，也不产生阻塞后续手动冻结/销毁的幽灵租约窗口**。
2. **内存压力二次采样滞回状态**：
   - API 与 WebUI 严格对齐 `SandboxRetentionCoordinator` 的连续两次采样滞回语义：单次采样低于安全预留时展示 `low_headroom`（「低于安全预留 · 待二次确认」），连续两次低于安全预留确认进入压力后展示 `pressure_active`（「内存压力触发回收」）或 `pressure_unrelieved`（「内存压力未缓解」），连续两次达到恢复水位后恢复为 `normal`。
3. **WebUI 轮询与草稿保护生命周期**：
   - 仅当路由处于 `/model/sandbox/scheduler` 且页面可见时启用 `3000ms` 单飞轻量轮询，请求失败按指数退避（上限 `30s`）；离开路由、页面隐藏或实例销毁时立即 `abort()` 全部在途轮询及实例/请求详情请求并清理全部定时器。
   - 策略表单存在未保存修改或「恢复默认」草稿期间，后台轮询绝不覆盖用户输入草稿；倒计时基于服务端截止时间做非负递减，归零后保持等待服务端真实状态确认。

### 6.4 Debian 13 Linux 独立测试环境实机验收方案

在具备以下前置条件的独立 Debian 13（或同级支持环境）测试机 / PVE 非特权 LXC 中执行最终实机验收（**严禁在生产宿主机上通过耗尽内存或停止生产服务进行破坏性测试**）：

- **前置条件**：Linux 内核启用 cgroup v2 Unified Hierarchy（含 `cpu`、`memory`、`pids` 控制器及 `cgroup.freeze`）、`systemd`、Rootless Podman（`podman`、`crun`、`uidmap`、`fuse-overlayfs`、`passt`/`pasta`、`acl`）、Node.js 24（支持 `--experimental-sqlite`）、Python 3.9+，且已按 S1.2 为非特权账户（如 `stardust-sandbox`）完成 subuid/subgid 映射与 `localhost/stardust-sandbox-base:debian13-s1` 基础镜像构建。

1. **构建与正式发布包冒烟验收**（可在仓库根目录以普通非特权用户执行，调用约定与 `.github/workflows/release.yml` 完全一致）：

```sh
npm run check
npm run build
work_tmp=$(mktemp -d /tmp/stardust-s2-final-pkg.XXXXXX)
stage="$work_tmp/stage"
publish="$work_tmp/publish"
unpacked="$work_tmp/unpacked"
mkdir -p "$stage/apps/server" "$stage/apps/web" "$unpacked"
cp -a apps/server/dist "$stage/apps/server/"
cp -a apps/web/dist "$stage/apps/web/"
cp package.json package-lock.json "$stage/"
npm ci --prefix "$stage" --omit=dev
GITHUB_SHA="$(git rev-parse HEAD)" GITHUB_RUN_NUMBER=1 \
  node scripts/package-release.mjs "$stage" "$publish"
python3 -I scripts/lifecycle/archive.py extract "$publish/stardust-linux-x64.tar.gz" "$unpacked" package
node --experimental-sqlite scripts/smoke-release.mjs "$unpacked"
rm -rf "$work_tmp"
```

2. **S1 A–H 真实 Rootless Podman 运行时自检**（仅操作隔离临时目录与当轮创建的测试容器）：

```sh
node --experimental-sqlite scripts/sandbox/verify-linux-runtime.mjs --confirm-linux-self-check
```

3. **S2 / S2.2.1 / S3.2 / S3.2.1 真实容器调度、cgroup v2 观测、压力回收、FIFO 排队、取消竞争、重启恢复与真实 Worker IPC + Python 3 Agent 自主执行验收**：

```sh
node --experimental-sqlite scripts/sandbox/verify-linux-scheduler.mjs --confirm-linux-scheduler-check
```

> 说明：自 S3.2 起，`SandboxSchedulerStore` 新增 `sandbox_agent_ownership` 持久化归属表，记录并核验主 Agent 沙盒归属（区分 `owner_agent_id`、`provider_starcore_id`、`storage_starcore_id` 与创建来源），且 `destroySandbox` 支持 `rejectIfPendingRequests: true` 与 `"destroying"` 独占状态屏障以消除销毁与新执行请求间的竞态。自 S3.2.1 起，`verify-linux-scheduler.mjs`（以及 GitHub Actions `release.yml` 预分配独立 `ext4` 回环卷实机流程）移除 `ciVerifiedRuntime` 代理，完整启动真实 `sandbox-worker.js` 子进程并通过 Unix Domain Socket IPC 执行 `ToolRuns → SandboxAgentService → SandboxScheduler → WorkerSandboxRuntimeClient → Worker IPC → PodmanRuntime → Rootless Podman` 全链路：覆盖报告缺失/损坏/`0644`/环境身份漂移、Core/Runtime 目录嵌套重叠（`INVALID_SANDBOX_RUNTIME_ROOT` → `unavailable`）、同文件系统非嵌套共享磁盘（`shared_filesystem` → `degraded`）等闭锁拒绝，以及有效 `0600` 报告下的自主沙盒创建、文件写入、Python 3 实际执行、状态与详情查询、空闲自动冻结与内核 `cgroup.events` 校验、自动唤醒再执行、Worker 进程重启后免重探测恢复、沙盒销毁及报告删除即时降级。

4. **已部署独立测试节点（使用 `stardust-sandbox` 服务账户与打包产物）执行方式**：

```sh
sandbox_uid=$(id -u stardust-sandbox)
sandbox_xdg_dir="/run/user/$sandbox_uid"
node_bin=/usr/local/lib/stardust-node24/bin/node
[ -x "$node_bin" ] || node_bin="$(command -v node)"

sudo runuser -u stardust-sandbox -- env \
  TMPDIR=/tmp XDG_RUNTIME_DIR="$sandbox_xdg_dir" \
  DBUS_SESSION_BUS_ADDRESS="unix:path=$sandbox_xdg_dir/bus" \
  STARDUST_SANDBOX_RUNTIME_ROOT=/var/lib/stardust-sandbox \
  STARDUST_SANDBOX_RUNROOT="$sandbox_xdg_dir/stardust-podman-runroot" \
  "$node_bin" --experimental-sqlite \
  /opt/stardust/current/apps/server/dist/sandbox/scripts/verify-linux-runtime.mjs --confirm-linux-self-check

sudo runuser -u stardust-sandbox -- env \
  TMPDIR=/tmp XDG_RUNTIME_DIR="$sandbox_xdg_dir" \
  DBUS_SESSION_BUS_ADDRESS="unix:path=$sandbox_xdg_dir/bus" \
  STARDUST_SANDBOX_RUNTIME_ROOT=/var/lib/stardust-sandbox \
  STARDUST_SANDBOX_RUNROOT="$sandbox_xdg_dir/stardust-podman-runroot" \
  "$node_bin" --experimental-sqlite \
  /opt/stardust/current/apps/server/dist/verify-linux-scheduler.mjs --confirm-linux-scheduler-check
```

全部命令退出码须为 `0`，其中 `verify-linux-runtime.mjs` 须通过 A–H 全部 8 个实机场景，`verify-linux-scheduler.mjs` 须确认在 `maxConcurrentRunning = 1` 且另一沙盒持有活跃执行租约期间，到期冻结沙盒通过独立回收通道完成物理停机且持久卷文件与离线依赖完整保留。

---

## 十、S3 星核架构衔接与演进状态

S3.0 已完成无渠道星核生命周期、统一 Capability Registry 与 Core Service Broker；S3.1–S3.2.1 已在 `bundledExtensions` 中正式接入并完善无渠道能力型星核 `sandbox`（`apps/server/src/extensions/sandbox.ts`），详见 [星核统一架构规范](starcore-architecture-s3.md)：

- **职责分离**：Rootless Podman Runtime 与唯一 `SandboxScheduler` 单例继续由 Core 独占持有，管理端 `#/model/sandbox`（「沙盒运行时」）与 `#/model/sandbox/scheduler`（「调度管理」）继续作为 Core 基础设施管理页面运行。
- **默认未装载与四维状态可观测性**：`sandbox` 星核默认未安装（`installed: false`，`agentExposureEnabled = false`）；`#/model/sandbox` 概览接口与页面明确区分运行时可用性、实机自检状态、沙盒星核工具注册启用状态以及 Web 主 Agent 调用授权状态，绝不为修复展示而自动扩大 Agent 权限。
- **Core ↔ Worker 统一安全准入（S3.2.1）**：管理员装载并启用 `sandbox` 星核后，仅当 Core 持有受信任的 A–H 8/8 实机验证报告且 Worker 经受认证 IPC 信封独立核验当前环境身份、cgroup v2 / Freezer 与独立磁盘保护全部通过时，才对受授权的 Web 主 Agent 放行 `sandbox_create` / `sandbox_execute` / `sandbox_destroy` 等自主沙盒操作。
