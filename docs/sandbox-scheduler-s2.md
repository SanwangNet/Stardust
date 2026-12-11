# Stardust Sandbox S2 — 持久化沙盒调度架构设计（S2.1 调度核心与 S2.2 资源回收预留）

本文档定义 Stardust Sandbox **S2 阶段（Sandbox Scheduler）** 的总体架构与状态模型，并明确 **S2.1（持久化沙盒调度核心）** 的实现契约以及为 **S2.2（自动冻结、休眠与内存压力回收）** 预留的扩展边界。

> [!IMPORTANT]
> S1 / S1.1 / S1.2 已完成底层 Rootless Podman 运行时、受控 Unix Socket Worker 桥接、跨账户最小 POSIX ACL 只读挂载、目录授权撤销收敛及 PVE 非特权 LXC 实机 A–H 验收。S2 将 S1 视为稳定的底层执行层：**`SandboxScheduler` 运行在 Stardust Core 内，仅负责调度决策、槽位控制、持久化排队、执行租约与状态对账，绝不直接调用 `podman` CLI，也不持有任何额外宿主机权限**。S2.1 不开放 Agent Sandbox Tool，不引入 Workspace，不新增外部数据库或消息队列，不修改 WebUI，也不启动后台自动回收定时器。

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
| `stopping` | `running`/`frozen` -> `stopped` | **原持有则保持占用** | 正在停止容器转入休眠；**必须在 `inspect` 确认 `running === false && paused === false` 后才释放槽位**。 |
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

为不引入外部数据库且与现有备份/恢复机制（`conversations.sqlite`）原子一致，S2.1 在 Core SQLite 数据库中以幂等附加表方式安装以下 4 张表（保持 `CONTEXT_LIBRARY_SCHEMA = 20` 与 `stardustDataFormat = 2` 不变，确保 WebUI 回滚兼容性，同时支持测试注入独立 `DatabaseSync`）：

1. **`sandbox_scheduler_policy`**：单行配置表（`id = 1`），持久化 `max_concurrent_running`、`idle_freeze_seconds`、`freeze_hibernate_seconds`、`memory_pressure_reclaim_enabled`、`updated_at`。
2. **`sandbox_scheduler_instances`**：沙盒调度状态表
   - `sandbox_id TEXT PRIMARY KEY`
   - `starcore_id TEXT`, `display_name TEXT`
   - `physical_state TEXT NOT NULL`
   - `scheduling_state TEXT NOT NULL`
   - `slot_held INTEGER NOT NULL CHECK(slot_held IN (0, 1))`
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
     - Worker 暂不可达 -> 原 `slot_held = 1` 的实例转入 `degraded_unknown` 并保守保留槽位占用，禁止盲目释放槽位引发宿主机过载。

---

## 五、S2.2 预留扩展接口（本阶段不启动后台回收定时器）

S2.1 在 `SandboxScheduler` 与 SQLite 存储层中完整提供并维护以下 S2.2 接口契约：

1. **实例活跃度与冻结时间戳观测**：`SandboxScheduledInstanceView` 实时暴露由可注入单调/受控时钟维护的 `lastActivityAt`、`idleSince`、`frozenAt`、`hibernatedAt` 与 `activeLeaseCount`。
2. **S2.2 候选评估只读快照接口（`collectLifecycleCandidates(nowMs?)`）**：
   - 纯函数式筛选出当前 `running && activeLeaseCount === 0 && idleSince !== null` 且空闲时长达到 `policy.idleFreezeSeconds` 的待冻结候选列表，以及 `frozen && frozenAt !== null` 且冻结时长达到 `policy.freezeHibernateSeconds` 的待休眠候选列表。
   - S2.1 **不注册也不启动**任何自动周期定时器触发该回收动作。
3. **内存压力回收策略扩展点（`SandboxMemoryPressureStrategy`）**：
   - 预留可插拔策略接口 `selectFrozenReclaimTargets(context: SandboxMemoryPressureContext): readonly string[]`（遵循优先回收 `frozen` 态且 `frozenAt` 最早的沙盒、绝不回收持有有效租约沙盒的原则）；S2.1 不设定具体宿主机内存压力阈值，也不执行后台压力轮询。
