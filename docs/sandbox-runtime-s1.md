# Stardust Sandbox S1 / S1.1 / S1.2 — Linux Sandbox Runtime、受控部署桥接与 WebUI 可视化管理

`Sandbox` 是 Stardust 的**受控、持久 Linux 开发环境基础设施**，采用 **Rootless Podman + 精简 Debian 13 OCI 基础镜像 + 受控 Unix Socket Runtime Worker + Core `SandboxRuntime` 接口 + 特权分离 WebUI 可视化部署管理** 构建。

> [!IMPORTANT]
> 本阶段（S1 + S1.1 + S1.2）交付**底层 Linux Sandbox Runtime、独立低权限 Runtime Worker 桥接、跨账户最小权限 Storage ACL 机制、授权撤销即时收敛、完整容器可写层保留重配置、四层进程回收、以及复用 root 生命周期管理服务的 WebUI 可视化部署/预检/镜像构建/实机自检/修复/卸载功能**。本轮**不实现**调度器队列（S2）、主 Agent Tool 开放（S3）或 Multi-Agent 协作。即使 A–H 实机验证全部通过，本阶段仍保持 Agent 自动执行关闭；当 Worker 未安装或不可用时，Stardust Core 的普通对话、记忆、人物、软件生命周期与 Storage 功能均完全正常可用。

---

## 一、整体架构与独立 Runtime Worker（S1.1）

### 1.1 为什么采用独立 Runtime Worker

在正式 Linux 部署中，`stardust.service`（运行身份 `stardust`）强制配置了：
- `Delegate=no`
- `CapabilityBoundingSet=CAP_NET_BIND_SERVICE`
- `KillMode=control-group`

其中 `CapabilityBoundingSet=CAP_NET_BIND_SERVICE` 剥离了 `CAP_SETUID` 与 `CAP_SETGID`，导致 `stardust.service` 直接派生的子进程无法调用 `/usr/bin/newuidmap` 与 `/usr/bin/newgidmap` 建立用户命名空间；同时 `scripts/lifecycle/manage.mjs` 在每次更新/备份停止服务前都会严格校验上述 `stardust.service` 属性。

为**不削弱 Core 的最小权限边界**，S1.1 采用受控桥接架构：

```text
Stardust Core (User=stardust, Delegate=no, CapBnd=CAP_NET_BIND_SERVICE)
    │
    │ 受控本地 Unix Domain Socket (/run/stardust-sandbox/worker.sock, 0660)
    │ 常量时间共享密钥鉴权 (/etc/stardust-sandbox/ipc.token, 0640)
    ▼
Sandbox Runtime Worker (User=stardust-sandbox, 独立非特权账户)
    │
    │ 净室环境变量 + 结构化参数校验 (禁止宿主机 Shell 与任意 Podman argv)
    ▼
Rootless Podman (独立 graphroot + tmpfs runroot + UserNS + cgroup v2)
```

### 1.2 受控通信协议与安全边界（`sandbox-worker-protocol.ts` / `sandbox-worker.ts` / `sandbox-worker-client.ts`）

- **禁止公开网络与原始容器 Socket**：仅允许绝对路径本地 Unix Domain Socket，拒绝任何 `tcp://`、`http://` 或端口监听；不向 Core、模型或星核暴露 Podman API Socket。
- **禁止任意命令穿透**：协议仅接受固定方法白名单（`probe`、`create`、`start`、`stop`、`freeze`、`resume`、`reconfigureMounts`、`destroy`、`inspect`、`list`、`execute`、`evaluatePackageBoundary`）。凡帧内携带 `podmanArgs`、`rawArgv`、`hostShell`、`hostCommand` 等越权字段均在解析层直接拒绝。
- **常量时间连接鉴权**：连接建立后的首个帧必须为 `hello`，通过 `crypto.timingSafeEqual` 校验 `/etc/stardust-sandbox/ipc.token`（权限 `0640`，属主 `root:stardust-sandbox-ipc`）。
- **零 Core 敏感数据读取**：Worker 运行在 `stardust-sandbox` 账户下，不读取且无权访问 `/opt/stardust/shared/.env`、`config.toml`、`env/` 及 `data/conversations.sqlite`；挂载源校验强制阻断任何指向 `forbiddenCoreRoot` 非 `storage/<dir>` 子目录的请求。
- **有界帧长、超时与并发**：单帧请求上限 `512 KiB`、响应上限 `10 MiB`；Worker 内置全局最大并发请求数（默认 `16`）与最大并发 `execute` 数（默认 `4`），支持流式 `stdout`/`stderr` 分块回传、显式 `cancel` 帧取消及连接断开时自动中止在途执行。
- **异常退出恢复、生命周期停机收敛与版本兼容**：
  - Core 在 `shared/data/sandbox-installation.json` 中持久化唯一 `installationId`，每次 RPC 调用显式绑定该标识；Worker 进程异常崩溃（`SIGKILL`）并自动拉起后，可根据容器标签重新发现并接管当前 `installationId` 下挂载仍然有效的已有沙盒实例。
  - **Core 停止 / 软件更新 / 回滚 / 备份 / 恢复期间的容器同步停机**：`stardust-sandbox-worker.service` 配置了 `PartOf=stardust.service`、`After=stardust.service` 与 `ExecStop=... --stop-active-containers`（Socket Activation 模式下同步额外部署 `stardust-sandbox-stop-guard.service`）。当管理员或 `manage.mjs` 执行 `systemctl stop stardust.service` 时，`systemd` 按反向顺序**先完整停止 Worker 并强制停止全部处于 `running` 或 `frozen` 的沙盒容器**（释放所有对 `/opt/stardust/shared/storage/*` 的内核 bind mount，保留容器自身持久文件系统），随后才停止 `stardust.service`，绝不会在更新或备份恢复期间遗留继续持有旧目录授权的后台容器。
  - 每次握手交换 `coreSha` 与 `workerSha`；随 Stardust 软件更新重启后自动切换至新版本 `current/`，若检测到版本不一致则生成 `WORKER_VERSION_MISMATCH` 告警。
- **`systemd` Socket Activation 评估结论与按需支持**：
  - **可行性评估**：Node.js 原生支持监听 `systemd` 传递的 `LISTEN_FDS=1`（文件描述符 `fd: 3`）。通过 `/etc/tmpfiles.d/stardust-sandbox.conf` 与 `ExecStartPre` 确保父目录 `/run/stardust-sandbox` 始终为 `2750`（`stardust-sandbox:stardust-sandbox-ipc`，避免默认 `0750 root:root` 阻断 `stardust` 遍历或在 Worker 空闲退出时被未保留的 `RuntimeDirectory=` 误删），再由配置了 `Before=stardust.service` 的 `stardust-sandbox-worker.socket` 预先以 `0660`（`stardust-sandbox:stardust-sandbox-ipc`）创建 `/run/stardust-sandbox/worker.sock`，配合 Worker 的 `--idle-exit-ms 300000` 参数，可在无沙盒任务时保持 **0 常驻内存占用**，且在 Core 平滑重启或基础镜像构建失败后套接字仍稳定可连。
  - **部署模式**：`install-linux-runtime.sh` 同时支持 Socket Activation（WebUI 默认推荐，按需唤醒 + `300` 秒空闲自动退出）与 `--resident-worker` 常驻模式。
- **Rootless 镜像构建期网络后端依赖（`passt` / `pasta`）与运行期无网隔离**：
  - Debian 13 上的 Podman 5.x 默认使用 `pasta`（由 `passt` 软件包提供）作为 Rootless 网络后端，在**管理员构建官方基础镜像（`podman build`）**阶段配置构建容器网络命名空间。预检（`sandbox-preflight.ts`）、安装（`install`）、修复（`repair`）与镜像构建脚本（`build-base-image.sh`）均显式检查 `passt`、`pasta` 可执行文件以及 `/dev/net/tun` 字符设备的实际非特权读写打开能力。
  - **PVE 非特权 LXC `/dev/net/tun` 直通要求**：在 PVE 非特权 LXC 中，构建基础镜像需由管理员在外层宿主机为该 LXC 配置 `/dev/net/tun` 设备直通（例如在 `/etc/pve/lxc/<CTID>.conf` 中配置 `dev0: /dev/net/tun`，或配置 `lxc.cgroup2.devices.allow: c 10:200 rwm` 与 `lxc.mount.entry: /dev/net/tun dev/net/tun none bind,create=file`）。Stardust 预检会检测节点与读写访问权限并给出指引，绝不自动修改外层 PVE 配置。
  - **绝不放宽运行期容器网络隔离**：基础镜像构建严禁使用 `--network=host`，所有普通沙盒实例仍强制执行 `--network=none` 完全断网隔离。

---

## 二、跨账户 Storage 只读权限模型（POSIX ACL）

### 2.1 问题与约束

`/opt/stardust/shared` 及 `shared/storage` 由 `stardust:stardust` 以 `0700` 持有。若直接改为 `0755` 或 `0777`，会导致系统任意账户可读或破坏 `scripts/lifecycle/manage.mjs` 对 `(mode & 0o022) === 0` 的安全备份检查；若仅使用 Linux 附加组（Supplementary Group），Rootless Podman 在 `--userns=keep-id:uid=1000,gid=1000` 下仅映射 `stardust-sandbox` 的主 UID/GID，未映射的附加组在容器内会退化为 `nobody` 导致读取被拒。

### 2.2 命名用户最小 POSIX ACL 机制（`sandbox-acl.ts`）

`StorageService` 通过 `SandboxStorageAccessController` 使用基于宿主机内核 `kuid` 直接生效的**命名用户 POSIX ACL**（`u:<stardust-sandbox-uid>:...`）：

1. **零授权默认完全封闭**：当没有任何目录勾选“允许未来 Sandbox 只读挂载”时，移除 `shared/` 与 `shared/storage/` 上的 `stardust-sandbox` ACL 并恢复严格 `0700`，`stardust-sandbox` 连路径遍历权限都不具备。
2. **存在授权目录时的最小穿透（Traverse-only）**：
   - 对 `/opt/stardust/shared` 与 `/opt/stardust/shared/storage` 仅设置 `u:stardust-sandbox:--x`（仅允许按已知名称穿透子路径，**禁止 `readdir` 列目录**，且 ACL mask 更新后权限位为 `0710`，完全满足 `(0o710 & 0o022) === 0` 的 Lifecycle 校验）。
   - `/opt/stardust/shared/.env`（`0600`）、`config.toml`（`0600`）、`env/`（`0700`）、`data/`（`0700`，含 `conversations.sqlite` 与 `upload-staging/`）以及**未授权的 Storage 子目录**（`0700`）均无任何 ACL 条目，`stardust-sandbox` 与容器访问时内核直接返回 `EACCES`。
3. **已授权目录及后续文件变更动态同步**：
   - 已授权目录递归设置目录 `u:stardust-sandbox:r-x`、常规文件 `u:stardust-sandbox:r--`（绝不授予写权限，结合容器只读 bind mount 构成宿主机 DAC + 容器挂载双重只读保护）。
   - 在已授权目录内新建子目录、流式上传新文件、重命名或跨目录移动（`moveItem`）时，自动同步授予目标路径只读 ACL，并在文件移出已授权目录或撤销目录授权时立即剥离其 ACL。
   - **备份恢复（Restore）后的 POSIX ACL 重建安全规则**：`manage.mjs` 在恢复备份时会将解包后的 `shared/` 重置为 `0700` / `0600`（清空所有旧 ACL）。Core 重启完成 `extensions.restore()` 后立即执行目录身份对账与 ACL 同步：
     1. 已停用或未安装星核的历史授权**不会**被重新激活，不授予任何 ACL；
     2. 已删除目录或备份中不存在的授权会被清理，不授予任何 ACL；
     3. 自定义根目录因备份恢复导致底层 `dev` / `ino` / `birthtimeMs` 变化时，自动轮换 `directoryId` 并将原授权置为**挂起待确认状态**（`suspendedGrant`），在管理员于 WebUI 重新确认保存前**绝不无条件恢复其读取 ACL 或挂载**；
     4. 仅当前已启用星核且有效确认的目录授权会按最小权限重建只读 ACL；
     5. 恢复前遗留的任何旧容器因目录底层 `ino` 变化（或跨备份 `installationId` 变化）全部在停机与启动对账时被停止隔离，Worker 绝不会继续复用旧目录挂载。
   - 若宿主机缺少 `setfacl` 或文件系统不支持 POSIX ACL，`verifySandboxMountSources` 采取 **Fail-Closed** 策略直接拒绝挂载（`SANDBOX_MOUNT_INVALID`）。

---

## 三、目录授权撤销即时收敛与管理员介入状态

S1.1 修复了 S1 仅在下一次 `start` / `resume` / `execute` 时被动检查挂载指纹的不足：

1. **主动事件通知**：当管理员通过 `StorageService.updateStarcorePermissions` 修改/撤销沙盒只读目录授权，或在扩展管理中停用/卸载星核时，Core 立即触发跨账户 ACL 剥离并调用 `sandboxRuntime.convergeRevokedMounts({ starcoreId, reason })`。
2. **运行态与后台进程即时隔离**：运行时立即扫描该星核名下所有沙盒并核对最新挂载指纹。一旦发现某个处于 `running`（即使当前没有活跃 `execute` 请求、仅有后台守护/睡眠进程）或 `frozen` 状态的沙盒仍挂载着已撤销目录，立即中止其活跃执行并调用 `stop`（含对冻结态先解冻再停止或强制终止），将其隔离至 `stopped` 且标记 `reconfigurationRequired: true`。
3. **收敛失败阻断与恢复**：若撤销授权时 Worker 离线或容器停止失败，Core 将该沙盒持久化记录至 `shared/data/sandbox-quarantine.json`（标记 `adminInterventionRequired: true`），后续任何 `start`、`resume`、`execute` 均直接以 `423 SANDBOX_ADMIN_INTERVENTION_REQUIRED` 拒绝执行，并在管理端面板醒目告警，直至 Worker 恢复并成功完成 `stop` 或 `reconfigureMounts`。

---

## 四、完整 Linux 根文件系统持久化与 `reconfigureMounts`

### 4.1 容器可写层快照交换方案

Podman 不支持直接修改已创建容器的 bind mount 列表。若直接删除旧容器并用原始基础镜像重建，虽然 `/home/agent` 与 `/output` 命名卷得以保留，但沙盒在 `/etc`、`/usr`、`/var`、`/opt` 中安装的 APT 系统包、全局工具及合法环境配置会全部丢失。

S1.1 采用**事务性容器可写层快照提交 + 双阶段原子重命名切换**：

1. **确保静止态**：若沙盒处于 `running` 或 `frozen` 状态，先安全停止容器。
2. **仅提交容器自身可写层（`upperdir`）**：执行 `podman container commit` 生成带归属标签的本地快照镜像 `localhost/stardust-sbx-rootfs:<id>-<seq>`。Podman/Buildah 在 `commit` 时**自动排除所有外部 Volume（`/home/agent`、`/output`）与外部只读 Bind Mount（`/mnt/*`）**，且环境变量保持净室隔离，绝不会将 Storage 敏感资源或宿主机凭据打包进镜像。
3. **先建后换，失败零损回滚**：
   - 基于快照镜像与最新验证通过的挂载列表，先创建临时容器 `stardust-sbx-<id>-next-<token>`；若此步失败，直接清理临时产物，**原容器及其完整文件系统毫发无损**。
   - 执行双阶段 `podman container rename`：先将原容器重命名为备份名 `-prev-<token>`，再将新容器重命名为正式名 `stardust-sbx-<id>`（若第二段重命名异常则立即自动重命名回原容器）。
   - 切换成功后才删除 `-prev` 旧容器壳及上一代已被取代的受控快照镜像（`destroy` 销毁沙盒时亦同步清理其专属快照镜像）。

### 4.2 保留与不保留状态说明

| 状态类别 | `reconfigureMounts` 后是否保留 | 说明 |
| :--- | :--- | :--- |
| `/home/agent` 与 `/output` | **完整保留** | 独立命名持久卷直接重新挂载至新容器。 |
| 已安装的 APT 系统包与全局语言工具（`/usr`、`/lib`、`/opt`） | **完整保留** | 保存在容器可写层快照镜像中。 |
| `/etc` 中的合法环境配置与 `/var`、`/tmp` 持久文件 | **完整保留** | 保存在容器可写层快照镜像中（OCI 管理的 `/etc/hosts`、`/etc/resolv.conf`、`/etc/hostname` 由容器引擎按标准重新挂载）。 |
| 正在运行的内存进程、打开的 Socket 与后台任务 | **不保留** | 挂载重配置前必须停止容器进程。 |
| `/dev/shm` 共享内存与 `/proc`、`/sys` 内核态 | **不保留** | `/dev/shm` 为内存 `tmpfs`（`64 MiB`），容器重启后重新初始化。 |

---

## 五、受控软件包安装策略边界（S1.1 接口与边界定义）

默认沙盒运行在 `1000:1000`（`agent`）、`--cap-drop=ALL`、`--security-opt=no-new-privileges` 与 `--network=none` 下。为避免赋予 Agent 无限制 `sudo` 或全局放开安全限制，`sandbox-runtime.ts`（`evaluateSandboxPackageBoundary`）明确建立四类软件安装边界：

| 作用域 (`SandboxPackageScope`) | 执行身份与权限模型 | 当前默认策略与持久化范围 |
| :--- | :--- | :--- |
| **`sandbox_user_package`**（沙盒用户级依赖，如 `pip`/`venv`/`npm`） | 容器内普通用户 `1000:1000`（`--cap-drop=ALL`，零特权） | 允许离线/本地缓存或挂载包安装，写入 `/home/agent`（跨重启与重配置持久保留）；若需联网下载受下述网络策略约束。 |
| **`sandbox_system_package`**（沙盒系统级软件，如 `apt`/`dpkg`） | **严禁在容器内开放 `sudo` 或 setuid 提权**；仅能由 Worker 从外部发起受控管理维护会话：以容器内 `UID 0`（映射至宿主机非特权从属 `subuid`）配合最小文件能力集 `CAP_CHOWN`、`CAP_DAC_OVERRIDE`、`CAP_FOWNER`、`CAP_FSETID`、`CAP_SETUID`、`CAP_SETGID` 执行白名单包名校验后的 `apt-get` / `dpkg`（仍禁 `CAP_SYS_ADMIN`、`CAP_NET_RAW` 等危险能力） | S1.1 完成安全参数校验与策略评估接口，默认阻断未授权调用（实际审批工作流留待 S3 接入）；安装结果随容器可写层保留。 |
| **`package_download_network`**（软件包下载网络权限） | 受控出站网络策略 | 默认 `--network=none` 完全关闭，需显式网络授权策略放行后方可拉取远程软件源。 |
| **`host_system_package`**（宿主机软件安装，如 `podman`/`uidmap`/`acl`） | **仅限宿主机人类管理员**通过 SSH 执行 `install-linux-runtime.sh` 或 `apt-get` | Core、Worker、星核与主 Agent 均物理隔离，永久禁止触发宿主机包管理。 |

---

## 六、磁盘保护与独立 Runtime 数据卷（区分物理预分配与稀疏文件）

`PodmanRuntime.probe()` 通过比对 Podman `graphRoot` 与 Core `durableRuntimeRoot` 的文件系统设备号（`st_dev`）、解析 `/proc/self/mountinfo` 挂载源及核查 `/sys/block/loopN/loop/backing_file` 的实际分配块数（`st_blocks * 512` vs `st_size`），严格区分以下指标，**绝不将目录统计、未经验证的挂载点或稀疏回环文件伪装成宿主机磁盘保护**：

1. **`runtimeTotalLimitBytes` 与底层承载分类（`volumeBackingType`）**：
   - **独立块设备/LVM 分区（`dedicated_block_device`）** 或 **已完整物理预分配的回环卷（`preallocated_loopback`）**：`install-linux-runtime.sh --disk-limit-gb <N>` 在创建回环卷前会先校验宿主机剩余物理空间（至少保留 `2 GiB` 系统余量），使用 `fallocate`（或 `dd conv=fsync`）完整预分配物理磁盘块并校验 `st_blocks * 512 >= st_size`，同时以 `nodiscard` 挂载防止运行期打孔退化为稀疏文件。此时即使沙盒写满整个 Runtime 卷，也**不会新占用或耗尽 Core SQLite 数据库与 Storage 所在的宿主机分区空间**。
   - **稀疏回环文件（`sparse_loopback`，未受保护）**：若管理员手工用 `truncate -s` 创建稀疏镜像并挂载在与 Core 相同的底层分区上，虽然标称存在卷大小上限，但在宿主机剩余物理空间小于卷上限时写满沙盒仍会导致宿主机分区 `ENOSPC` 并波及 Core 数据库。`probe()` 会自动识别 `st_blocks * 512 < st_size` 并发出 `SPARSE_LOOPBACK_NOT_PROTECTED` 告警，将保护等级判定为 `none`（状态保持 `degraded`）。
   - **未验证挂载（`unverified_mount`）**：若无法读取挂载映射或核实回环底层文件的物理预分配块数，同样不宣称具备完整宿主机磁盘保护（保持 `degraded`）。
2. **`perSandboxHardQuotaAvailable`（单沙盒磁盘硬配额）**：仅当底层使用启用 `pquota` 的 XFS + `overlay.size` 时为 `true`；标准 Debian 13 `ext4` 上如实报告 `false`。
3. **`directoryUsageBytes`（目录占用统计）**：有界遍历统计的当前字节数，仅用于管理端观测。
4. **`filesystemFreeBytes` / `filesystemAvailableBytes`（文件系统剩余空间）**：底层挂载点实时剩余空间。

**准入约束**：当 `effectiveProtectionLevel === "none"`（共用分区、稀疏回环文件或底层预分配状态未验证，且无单沙盒硬配额）时，即使完成了实机自检，`probe()` 状态仍保持 `degraded`（`DISK_PROTECTION_INSUFFICIENT`），仅允许显式传入 `allowDegradedForAdminVerify: true` 的管理员技术验证运行。

---

## 七、执行取消与四层子进程回收机制

针对进程通过 `setsid`/`nohup` 脱离终端、通过 `env -i` 或 `env={}` 主动清除 `__STARDUST_EXEC_ID` 环境变量、甚至同时调用 `close_fds=True` 关闭继承文件描述符的逃逸场景，`podman-runtime.ts` 实现了四层追踪与兜底收敛：

1. **第 1 层（环境变量标记）**：每次执行注入唯一 `__STARDUST_EXEC_ID`，匹配 `/proc/<pid>/environ`。
2. **第 2 层（匿名已删除文件描述符哨兵 FD 9）**：包装器在 `/dev/shm` 创建 `.stardust-exec-<execId>` 打开至 FD 9 后立即 `rm -f`；即使子进程调用 `env -i` 清空环境变量，只要未关闭全部高号 FD，仍可通过 `/proc/<pid>/fd` 符号链接精准识别并回收。
3. **第 3 层（会话与进程组拓扑）**：记录包装器主进程 `PID`、`PGID`、`SID`，递归追踪其子进程与同进程组/会话成员。
4. **第 4 层（执行前 `(pid:starttime)` 基线审计与整沙盒停机兜底）**：
   - 执行启动前记录容器内现有进程的 `/proc/<pid>/stat` `(pid:starttime)` 快照（排除并发活跃的其他 `execId`）。
   - 超时或取消回收后，再次扫描 `/proc`：**绝不因为环境变量未匹配到进程就盲目判定已收敛**！一旦发现任何既不在执行前基线中、又不属于其他活跃 `execId` 的残留进程（例如 Python `subprocess.Popen(..., start_new_session=True, env={}, close_fds=True)` 派生的脱钩无环境进程），回收脚本立即返回退出码 `42`。
   - 运行时收到非零回收码后，立即执行 `podman container kill` + `stop` **停止整个沙盒容器**以保证 100% 进程收敛，并在返回结果中明确设置 `stoppedSandboxToConverge: true` 与受影响的并发任务列表 `interruptedConcurrentExecIds`。

---

## 八、Storage 上传暂存与跨挂载点（`EXDEV`）回归保障

1. **双文件系统剩余空间核查**：当 `data/upload-staging/` 与 `storage/` 位于不同挂载点时，`uploadStream` 同时对两个挂载点执行 `statfs` 预留空间检查。
2. **精确配额与同名覆盖**：流式写入过程实时强制校验单文件上限与全局 Storage 配额；覆盖同名文件时精确按 `新文件字节数 - 原文件字节数` 原子更新容量统计。
3. **跨文件系统 `EXDEV` 安全两阶段提交**：若 `rename(stagingPath, targetPath)` 返回 `EXDEV`（`data/` 与 `storage/` 分属不同分区），绝不直接向 `targetPath` 流式覆盖（否则中途断电或磁盘写满会破坏原目标文件或向沙盒泄露半成品），而是先在目标分区受保护的隐藏暂存目录 `storage/.stardust-staging/`（权限 `0700`，已列入保留名且禁止任何挂载或直接访问）内完整写入并 `fsync` 落盘，再在 `storage/` 同一文件系统内执行原子 `rename` 替换 `targetPath` 并 `fsync` 父目录。写入失败时自动清理 `.stardust-staging` 临时文件，原目标文件保持完好。
4. **崩溃恢复向后兼容**：启动恢复逻辑同时兼容旧版目录内临时文件、`data/upload-staging/` 临时文件及 `EXDEV` 阶段的 `.stardust-staging/` 临时文件清理，绝不误删已提交的正式用户文件。

---

## 九、管理员实际部署、自检、卸载与故障恢复手册

> [!WARNING]
> **当前开发环境验证状态声明**：本次 S1.1 代码在 Windows 开发环境中完成了全部 TypeScript 类型检查、构建、Worker Unix Socket 通信协议测试、POSIX ACL 控制逻辑测试、授权撤销收敛测试、可写层保留事务测试、四层回收兜底测试与 `EXDEV` 暂存回归测试；但**当前 Windows 环境无法运行真实 Linux 内核与 Rootless Podman，因此尚未通过真实 Linux 实机验收**。在管理员于目标 Linux 主机完成下述 A–H 实机自检前，Sandbox 仍默认不可用于 Agent 自动执行。

### 9.1 可选 Runtime 与 Worker 部署步骤（Debian 13 x86_64，直接基于正式发布包）

前提：宿主机已完成 Stardust Core 标准安装（`/opt/stardust`）并通过 WebUI 更新至包含 S1.1 的版本，内核启用 cgroup v2。正式发布包已在 `/opt/stardust/current/apps/server/dist/sandbox/` 内置全部沙盒部署脚本、基础镜像构建上下文（`Containerfile` 与 `stardust-sandbox-hold`）及本文档，**管理员无需额外克隆 Git 仓库**（若在源码仓库中调试，可将下方脚本前缀替换为 `scripts/sandbox/`）。切勿在特权 LXC 中部署，切勿关闭宿主机 AppArmor 或 seccomp。

> **关于 Node.js 24 可执行文件位置**：`install.sh` 在系统已存在 Node 24 时使用系统路径（如 `/usr/bin/node`），否则安装在 `/usr/local/lib/stardust-node24/bin/node`。`install-linux-runtime.sh` 会自动从 `stardust.service`、`/usr/local/lib/stardust-node24/bin/node` 及系统路径解析匹配的 Node 24 二进制文件。

```bash
# 1. 以管理员身份直接执行发布包内的独立部署脚本（自动创建 stardust-sandbox 账户、subuid/subgid、
#    物理预分配 20 GiB 独立 ext4 Runtime 数据卷、IPC 密钥、cgroup v2 委派与 stardust-sandbox-worker 服务）
sudo bash /opt/stardust/current/apps/server/dist/sandbox/scripts/install-linux-runtime.sh install \
  --stardust-root /opt/stardust \
  --runtime-root /var/lib/stardust-sandbox \
  --disk-limit-gb 20 \
  --install-packages

# （可选）若希望启用 systemd Socket Activation 空闲零内存占用模式，可附加 --socket-activation：
# sudo bash /opt/stardust/current/apps/server/dist/sandbox/scripts/install-linux-runtime.sh install \
#   --disk-limit-gb 20 --install-packages --socket-activation
```

### 9.2 Worker 服务管理与连接检测

```bash
# 查看账户、subuid、Node 24 路径、独立卷物理预分配状态、Unix Socket 权限与 Core/Worker 服务状态
sudo bash /opt/stardust/current/apps/server/dist/sandbox/scripts/install-linux-runtime.sh status

# 查看 Worker 运行日志
sudo journalctl -u stardust-sandbox-worker.service -n 50 --no-pager

# 核实 stardust.service 安全边界未被放宽（应输出 Delegate=no 与 CapabilityBoundingSet=cap_net_bind_service）
systemctl show stardust.service -p User -p Delegate -p CapabilityBoundingSet -p EnvironmentFiles
```

随后可在 Stardust Web 管理端打开 **「存储」->「沙盒运行时状态」** 点击探测，确认「Runtime Worker 桥接」显示为 `已连接 (/run/stardust-sandbox/worker.sock) · 版本匹配`，「磁盘隔离与配额保护」显示为 `独立 Runtime 数据卷（已预分配物理空间）`。

### 9.3 官方基础镜像构建命令

```bash
# 直接通过管理脚本切换至 stardust-sandbox 环境并基于内置 Containerfile 构建官方基础镜像：
sudo bash /opt/stardust/current/apps/server/dist/sandbox/scripts/install-linux-runtime.sh build-image
```

### 9.4 Linux A–H 完整实机自检（经由受控 Worker 桥接）

```bash
# 在隔离临时目录中启动自检专用 Worker Unix Socket 并完整验证场景 A–H（绝不触碰真实用户数据）；
# 附加 --install-report 可在 8/8 全部通过后自动以 0600 (stardust:stardust) 写入 Core 数据目录：
sudo bash /opt/stardust/current/apps/server/dist/sandbox/scripts/install-linux-runtime.sh self-check \
  --install-report
```

*(若需手工调用底层自检 CLI，可先解析 Node 24 路径 `NODE_BIN=/usr/local/lib/stardust-node24/bin/node; [ -x "$NODE_BIN" ] || NODE_BIN="$(command -v node)"`，再以 `runuser -u stardust-sandbox` 执行 `/opt/stardust/current/apps/server/dist/sandbox/scripts/verify-linux-runtime.mjs --confirm-linux-self-check --via-worker`。)*

### 9.5 故障恢复与卸载说明

1. **Worker 异常停止、`start-limit-hit` 限流或版本不匹配恢复**：
   管理员可直接在 WebUI 点击 **「修复 Runtime」**（或在宿主机执行 `sudo bash /opt/stardust/current/apps/server/dist/sandbox/scripts/install-linux-runtime.sh repair --install-packages`）。修复流程会在确认旧 Worker 实例已安全停止后，仅对固定的 Sandbox 单元（`stardust-sandbox-worker.service`、`stardust-sandbox-worker.socket`、`stardust-sandbox-stop-guard.service`）执行受控 `systemctl reset-failed`（不关闭 `systemd` 启动频率保护），重新启用套接字并执行端到端握手校验；若握手失败，会自动将上述固定单元的 `ActiveState`、`Result`、`ExecMainCode`、`ExecMainStatus` 及最近 25 条脱敏 `journal` 摘要追加至有界任务日志。重启或修复 Worker 不会清空现有沙盒持久数据，也不影响 Stardust Core 对话服务。
2. **解除 `SANDBOX_ADMIN_INTERVENTION_REQUIRED` 隔离锁**：
   当某沙盒在撤销 Storage 授权时因 Worker 离线未能完成停机收敛而被锁定时，先确认 `stardust-sandbox-worker.service` 已恢复运行，随后重新保存一次对应星核的沙盒目录授权（或对目标沙盒执行 `stop` / `reconfigureMounts`），系统在确认旧容器停止后将自动清除 `shared/data/sandbox-quarantine.json` 中的锁定记录。
3. **卸载 Sandbox Runtime（不影响 Stardust Core 与用户 Storage 文件）**：
   ```bash
   # 先停止活跃沙盒容器，卸载 Worker 服务、Unix Socket 配置并剥离 Storage 跨账户 ACL（保留持久沙盒数据卷）
   sudo bash /opt/stardust/current/apps/server/dist/sandbox/scripts/install-linux-runtime.sh uninstall

   # 如需连同独立数据卷与 stardust-sandbox 账户一并彻底清理（仅限宿主机人工执行，WebUI 不开放 --purge-data）：
   sudo bash /opt/stardust/current/apps/server/dist/sandbox/scripts/install-linux-runtime.sh uninstall --purge-data
   ```

---

## 十、WebUI 可视化部署与运行时管理（S1.2）

### 10.1 特权分离架构与信任边界

管理员无需通过 SSH 手工运行部署命令，可直接在 Web 管理端独立页面 **「沙盒」**（`#/model/sandbox`）完成预检、配置、一键安装、基础镜像构建、A–H 实机自检、修复与卸载。底层完整复用现有软件管理特权分离链路：

```text
WebUI (#/model/sandbox)
  → Stardust Core (本地可信访问 + X-Stardust-Control-Token + Origin 校验 + 严格 Schema 校验)
  → management/inbox/request.json (固定有限操作，共享 flock 与管理任务互斥锁)
  → stardust-lifecycle.path → stardust-lifecycle.service (独立 root oneshot 单元)
  → manage.mjs 独立核验 /opt/stardust/releases/<active-sha>/apps/server/dist/sandbox/ 下所有目录与脚本归属 root、无写权限(0o022=0)、无符号链接
  → 固定 argv 调用 install-linux-runtime.sh (禁止 Shell 字符串拼接、自定义路径、自定义包名或任意命令)
```

- **Core 权限零扩张**：Stardust Core 仍运行于低权限 `stardust` 用户，不获得 `root` 或 `sudo`，不修改 `Delegate=no` 与 `CapabilityBoundingSet=CAP_NET_BIND_SERVICE`。
- **信任边界如实声明**：WebUI 弹窗与勾选确认用于防止管理员误操作，不是独立于 Core 进程之外的安全隔离机制（若 Core 自身被完全攻陷，攻击者同样可向 `inbox/request.json` 投递预定义固定操作集合内的请求，但无法注入任意命令、路径或执行非 root 正式发布包脚本）。当软件管理禁用（`STARDUST_MANAGEMENT_ENABLED=0`）时，沙盒页面仅提供只读状态展示，绝不自行启用特权服务。
- **有界脱敏任务日志**：部署日志由 root 管理服务过滤 IPC Token、API Key、Bearer 凭据与敏感变量后写入 `management/sandbox-job.log`（`0640 root:stardust`，严格限制在 `64 KiB` 以内），独立于浏览器请求与 Core 重启生命周期，且**绝不写入模型上下文、记忆或聊天历史**。

### 10.2 三种 Runtime 存储模式与非特权 LXC 预检

V1 固定使用宿主机路径 `/var/lib/stardust-sandbox`：

1. **模式 A（`existing_mount`，推荐）**：使用管理员预先挂载在 `/var/lib/stardust-sandbox` 的独立磁盘、LVM 卷或 PVE LXC 独立挂载卷（`mpX`）。安装前强制核验其确实为独立挂载点，绝不静默回退至系统根磁盘；当外层可能为 LVM-thin 或 ZFS 共享存储池时，界面明确区分“单文件系统容量边界”与“外层共享存储池物理耗尽保护（容器内未核实）”。
2. **模式 B（`loopback_image`）**：物理预分配指定整数 GiB（默认建议 `8 GiB`，须管理员显式勾选确认且保留至少 `2 GiB` 宿主机余量）的非稀疏 `ext4` 回环镜像并挂载。在非特权用户命名空间（如 PVE 非特权 LXC）或缺少 `/dev/loop-control` 的环境中自动禁用并说明内核限制原因。
3. **模式 C（`system_disk`，仅供技术验证）**：使用系统磁盘目录，明确标记无独立磁盘保护（`status = "degraded"`），绝不启用 Agent 自动执行（S3.2 `SandboxAgentService` 对 `degraded` 状态严格闭锁拒绝 `RUNTIME_CAPABILITY_DEGRADED`，且永不向 Runtime 传递仅限管理员自检使用的 `allowDegradedForAdminVerify: true`），亦绝不覆盖或格式化已有挂载点。

针对 **PVE 非特权 LXC**，预检与安装阶段均解析实际 `/proc/self/uid_map` 与 `/proc/self/gid_map`，确保分配给 `stardust-sandbox` 的 `65536` 个从属 UID/GID（例如 `100000-165535`）100% 落在当前命名空间有效映射内；不满足时直接阻止安装并给出外层 `lxc.idmap` 建议，绝不自动修改 PVE 宿主机或要求特权 LXC / 关闭 AppArmor / seccomp。

### 10.3 正式版本升级兼容与报告失效绑定

- **S1.1 → S1.2 平滑更新**：保持 `stardustManagerContract = 1` 与 `archive.py` 严格白名单不变，现有 S1.1 实例通过 WebUI「软件更新」即可由 `prepareManager` / `exchangeManager` 原子升级 root 管理服务至 `SANDBOX_MANAGEMENT_PROTOCOL = 1`。Core 显式核验运行中 root 管理器的协议支持标识后才允许提交 `sandbox-*` 任务。
- **实机验证报告防伪与变更自动失效**：报告须具备受信任文件权限与所有权（`0600`、`stardust`/`root` 持有、完整 A–H 场景），并绑定 `environmentIdentity`（`installationId`、`baseImageId`、`podmanVersion`、`runtimeUid`、`subuidRange`、`storageDriver`、`cgroupVersion`、`storageMode`、`graphRootDev`）。一旦 Runtime 重装、基础镜像更新重建或隔离/存储配置变更，旧报告自动标记为 **「已失效」**，直至重新通过实机自检。
- **Core 与 Worker 准入一致性及零重装平滑升级（S3.2.1）**：
  - **单一可信源与账户隔离保持不变**：实机自检报告继续仅存储于 Core 私有数据目录 `/opt/stardust/shared/data/sandbox-verification-report.json`（`0600 stardust:stardust`）；`stardust-sandbox` Worker 服务账户不获得 `/opt/stardust/shared/data` 访问权限，且在 `workerDelegatedAuthMode` 下绝不信任 `/var/lib/stardust-sandbox/worker-state` 中的本地文件作为准入依据。
  - **受认证 IPC 报告信封与双向闭锁校验**：Core 在执行 `probe`、`create`、`start`、`resume`、`execute`、`reconfigureMounts` 时核验本地报告文件来源（`0600`、非符号链接、`nlink=1`、Format v1 结构），并通过 `0660` Unix Socket + 256-bit IPC 共享令牌向 Worker 传递 `AttestedVerificationReportEnvelope`（协议层严禁传入 `verified`、`forceVerified`、`forceAvailable` 等裸布尔覆盖字段）。Worker 收到信封或 `installationId` 变更后自动失效旧缓存，结合自身实时探测的宿主 cgroup v2 / Freezer 能力、独立数据卷保护（`effectiveProtectionLevel !== "none"`）、基础镜像摘要及 `graphRootDev`（`st_dev`）独立判定准入；Core 绝不单方面将处于 `degraded` 的 Worker 提升为 `available`。
  - **既有部署平滑升级**：已通过 A–H 8/8 实机自检的现有实例仅需执行常规版本更新（重启 `stardust.service` 及关联 `stardust-sandbox-worker`），即可直接复用既有可信 Format v1 报告达成 Core/Worker 一致准入，无需重装 Podman、重建数据卷或重复执行全部自检。
  - **WebUI 四维状态区分**：`#/model/sandbox` 页面不再使用固定占位文案「Agent 工具：未开放」，而是如实区分运行时可用性、实机自检结果、`sandbox` 星核工具注册启用状态（默认仍不自动装载）以及当前调用主体（Web 主 Agent）操作授权状态。
