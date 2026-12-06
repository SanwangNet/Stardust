# Stardust Sandbox S1 — Linux Sandbox Runtime

`Sandbox` 是 Stardust 的**受控、持久 Linux 开发环境基础设施**，采用 **Rootless Podman + 精简 Debian 13 OCI 基础镜像 + Core `SandboxRuntime` 受控接口** 构建。

> [!IMPORTANT]
> 本阶段（S1）仅交付**底层 Linux Sandbox Runtime、安全边界校验、能力探测、基础 OCI 镜像定义与管理员独立实机验证工具**，**尚未实现**调度队列（S2）或主 Agent / 星核沙盒工具接入（S3）。当前版本不向模型、星核或外部群员开放任意代码执行能力；当宿主机未安装或不支持 Rootless Podman 时，Stardust 的对话、上下文、记忆、人物、生命周期与存储（Storage）功能均完全正常运行。

---

## 一、产品定位

Stardust Sandbox 既不是每次调用即销毁的简单 Shell 执行器，也不是面向多租户托管的通用 Linux 服务器平台（不引入 Kubernetes、K3s、Incus 集群或系统级 systemd 容器）：

- **持久开发环境**：每个沙盒拥有独立可写根文件系统及专属 `/home/agent`、`/output` 持久卷；编写的代码、Python 虚拟环境、项目依赖与工作产物在停止重启后完整保留。
- **按需冻结与恢复**：支持通过 Linux cgroup v2 freezer（`podman pause` / `unpause`）在保留进程内存态的前提下暂停 CPU 执行，为未来 S2 的单运行槽位与 180 秒空闲冻结奠定真实内核能力基础。
- **低资源开销导向**：面向个人自部署（小型物理机、轻量云主机或受控 VM），容器内仅运行 `tini`（PID 1）与零负载信号等待进程，无任何多余常驻后台服务。

---

## 二、`SandboxRuntime` 接口契约

Core 在 `apps/server/src/sandbox-runtime.ts` 中定义统一运行时接口，并在 `apps/server/src/podman-runtime.ts` 中提供唯一真实实现 `PodmanRuntime`（未实现虚假的 Docker/K8s 适配器）：

- `getCachedCapabilities(): RuntimeCapabilities`：无副作用读取最近一次探测快照（初始为 `status: "unknown"`, `probeMode: "unprobed"`）。
- `probe(options?): Promise<RuntimeCapabilities>`：执行宿主机平台、用户命名空间、`CapabilityBoundingSet`、`/etc/subuid`、cgroup v2 控制器委派、Freezer、存储驱动、基础镜像与验证报告核查（轻量模式绝不在正式服务器上创建测试容器）。
- `create(request): Promise<SandboxRuntimeInstance>`：校验 Core 生成的 `sbx-*` 标识、星核 Storage 挂载源与资源配额，创建带实例归属标签的持久沙盒容器与 `/home/agent`、`/output` 专属卷。
- `start(id)` / `stop(id)`：启动或停止沙盒进程（停止仅终止进程，保留持久文件系统）。
- `freeze(id)` / `resume(id)`：调用真实 `podman pause` / `unpause` 并二次执行 `inspect` 核验内核 `Paused` 状态；`resume` 前强制重验 Storage 目录授权指纹。
- `inspect(id, options?)`：读取经过所有权标签验证的真实状态、冻结态/运行态 `memory.current` 内存占用、生效的 cgroup 配额及可选磁盘分层占用。
- `execute(id, request)`：在已验证 `running` 沙盒内部以 `1000:1000` 执行有界命令（支持 `argv` 或沙盒内部 `/bin/bash -lc`、自定义 `cwd`、`stdin`、白名单 `env`、超时、流式截断及取消后的子进程树强制回收）。
- `reconfigureMounts(id, options?)`：当管理员变更或撤销 Storage 沙盒目录授权后，在不丢失 `/home/agent` 与 `/output` 持久卷的前提下安全重建容器挂载壳。
- `list()` / `destroy(id)`：仅枚举或销毁携带当前 Stardust `installationId` 标签的受控沙盒及其专属卷，绝不执行 `podman system prune` 或触碰外部容器。

---

## 三、Rootless Podman 技术选择与安全调用边界

1. **无常驻特权守护进程**：Rootless Podman 采用无 root 守护进程架构，无需在宿主机运行具有全盘 root 权限的 `dockerd`，不暴露任何容器管理 Socket 给模型、星核或沙盒内部。
2. **结构化 CLI 调用（`apps/server/src/podman-runtime.ts`）**：
   - 仅从可信绝对路径（`/usr/bin/podman`、`/usr/local/bin/podman` 或显式校验非全局可写的可执行文件）通过 `spawn(..., { shell: false })` 启动，杜绝宿主机 Shell 注入。
   - 所有可变参数后置 `--` 终止选项解析；沙盒 ID 强制匹配 `/^sbx-[a-z0-9](?:[a-z0-9-]{4,44}[a-z0-9])$/`，容器名称固定为 `stardust-sbx-<id>`，与展示名称完全解耦。
   - **环境变量净室隔离**：调用 Podman 时仅注入最小必要环境（`PATH`、`HOME`、`XDG_RUNTIME_DIR`、`LANG`），**严禁继承** `process.env` 中的模型 API Key、QQ 机器人凭据、控制令牌等宿主机秘密。
   - 即使 Runtime 不可用，也只会返回明确错误码（`SANDBOX_RUNTIME_UNAVAILABLE`），**绝不回退到宿主机命令执行**。

---

## 四、基础 OCI 镜像组成与构建方式

### 4.1 基础镜像组成（`containers/sandbox-base/Containerfile`）

- **上游基础镜像**：官方 `docker.io/library/debian:trixie-slim`（Debian 13 slim）。
- **保留的核心开发工具**：
  - Shell 与基础工具：`bash`、`coreutils`、`findutils`、`grep`、`sed`、`gawk`、`procps`、`psmisc`、`tar`、`gzip`、`xz-utils`、`unzip`、`zip`
  - 语言与包管理：`python3`、`python3-pip`、`python3-venv`、`nodejs`、`npm`、`apt`
  - 版本控制与网络客户端（供未来按需授权时使用）：`git`、`openssh-client`、`curl`、`wget`、`ca-certificates`
  - 轻量 Init：`/usr/bin/tini`（作为 PID 1 负责信号转发与孤儿僵尸进程回收）+ `/usr/local/bin/stardust-sandbox-hold`
- **明确排除且在构建期断言禁止存在的组件**：
  - 禁止 `systemd` / `systemctl`、`openssh-server` (`sshd`)、`cron`、`rsyslogd`、`dbus-daemon`、桌面环境；
  - 默认不预装 `gcc`、`g++`、`clang`/`llvm`、`rustc`、`ffmpeg`、`chromium` 等重型工具链；
  - 禁止预装 `podman`、`docker` 等嵌套容器工具。

### 4.2 镜像构建方式

在已配置好 Rootless Podman 的 Linux 非特权运行时账户下执行：

```bash
bash scripts/sandbox/build-base-image.sh
```

默认生成本地受控镜像标签：`localhost/stardust-sandbox-base:debian13-s1`。

---

## 五、Linux 部署要求、`install.sh` 与 `systemd` 兼容性结论

### 5.1 对现有 `install.sh` 与 `stardust.service` 的实证审查结论

经审查 `scripts/install.sh` 与 `scripts/lifecycle/manage.mjs`，现有正式部署环境具备以下硬性安全约束：

1. `install.sh` 使用 `useradd --system --user-group --no-create-home --shell /usr/sbin/nologin stardust` 创建系统账户：
   - 默认无 `$HOME` 目录，且系统账户（UID < 1000）默认**不会自动分配** `/etc/subuid` 与 `/etc/subgid` 映射段；
   - 无 PAM 登录会话与 `/run/user/<uid>`（`XDG_RUNTIME_DIR`）。
2. `stardust.service` 显式配置了 `CapabilityBoundingSet=CAP_NET_BIND_SERVICE`、`KillMode=control-group` 与 `Delegate=no`：
   - **关键内核限制**：`CapabilityBoundingSet` 剥离了 `CAP_SETUID`（bit 7）与 `CAP_SETGID`（bit 6）。在 Linux 内核中，即使 `/usr/bin/newuidmap` 与 `/usr/bin/newgidmap` 带有 setuid-root 或文件 capability，受限于父进程的 `CapBnd` 掩码，从 `stardust.service` 直接派生的子进程调用 `newuidmap` **必定返回 `EPERM`**。
   - 同时，`scripts/lifecycle/manage.mjs` 在停止服务前强制断言 `stardust.service` 的 `Delegate=no`，直接篡改 `stardust.service` 会导致软件更新与备份因 `SERVICE_CONFIGURATION_INVALID` 中止。

### 5.2 推荐的 Linux 运行时用户与隔离方案

为同时保障 Core 最小权限、`stardust-lifecycle` 更新兼容性与 Sandbox 数据隔离，采用**独立低权限沙盒运行账户（`stardust-sandbox`）**方案：

| 层级 | 运行身份与 UID | 权限与目录边界 |
| :--- | :--- | :--- |
| **Stardust Core** | `stardust`（系统服务账户） | 独占持有 `/opt/stardust/shared`（`.env`、`config.toml`、`env/`、`data/conversations.sqlite`）；保留 `CapabilityBoundingSet=CAP_NET_BIND_SERVICE` 与 `Delegate=no` 不变。 |
| **Podman Runtime** | `stardust-sandbox`（独立非特权账户，如 UID `997` 或普通专用账户） | 拥有独立主目录 `/var/lib/stardust-sandbox`（位于 `/opt/stardust/shared` 之外）、独立的 `/etc/subuid` 与 `/etc/subgid`（如 `165536:65536`），运行在启用 `Delegate=cpu memory pids`（及 `loginctl enable-linger`）的独立 systemd 用户实例或专用受限服务单元中。 |
| **沙盒内部默认进程** | 容器内 `agent`（`1000:1000`） | 通过 `--userns=keep-id:uid=1000,gid=1000` 映射为宿主机的 `stardust-sandbox` 非特权 UID/GID；容器内 `UID 0` 映射至从属 `subuid` 范围（如 `165536`），均无宿主机特权；默认附加 `--cap-drop=ALL` 与 `--security-opt=no-new-privileges`。 |

> [!NOTE]
> `PodmanRuntime.probe()` 会直接读取 `/proc/self/status` 的 `CapBnd` 位掩码、`/etc/subuid`、`/etc/subgid` 与 `/sys/fs/cgroup` 委派状态。若直接在未配置的 `stardust.service` 进程内探测，将准确报告 `CAPABILITY_BOUNDING_SET_RESTRICTED` 与 `SUBUID_SUBGID_MISSING`，绝不误报可用。

---

## 六、用户命名空间与 systemd cgroup v2 Delegation

宿主机须满足：
1. Debian 13（Linux Kernel >= 6.1），启用统一 **cgroup v2**（`/sys/fs/cgroup/cgroup.controllers` 存在）。
2. 安装 `podman`、`uidmap`（提供 `newuidmap` / `newgidmap`）、`slirp4netns` 或 `pasta`、`fuse-overlayfs`（内核原生支持 rootless overlayfs 时优先使用原生 `overlay`）。
3. 为沙盒运行账户分配不少于 `65536` 个从属 ID，并开启 systemd 用户级 cgroup 控制器委派（`cpu`、`memory`、`pids`）：
   ```bash
   # 由管理员在测试/部署机按需准备（Stardust 安装器不会擅自强制安装 Podman 或修改系统配置）
   sudo apt-get install -y podman uidmap fuse-overlayfs
   sudo useradd --create-home --home-dir /var/lib/stardust-sandbox --shell /usr/sbin/nologin stardust-sandbox
   sudo usermod --add-subuids 165536-231071 --add-subgids 165536-231071 stardust-sandbox
   sudo loginctl enable-linger stardust-sandbox
   ```
   若系统尚未向非 root 用户委派 `cpu` / `memory` / `pids`，需配置 `/etc/systemd/system/user@.service.d/delegate.conf`：
   ```ini
   [Service]
   Delegate=cpu cpuset io memory pids
   ```

---

## 七、文件系统持久化、`/tmp` 语义与备份边界

每个沙盒容器具备标准 Linux 目录树：
- `/`（含 `/bin`、`/etc`、`/usr`、`/var`、`/opt`）：基于共享只读基础镜像层之上的**每沙盒独立可写 Overlay 层**；停止（`stop`）后再启动（`start`）不会重置该可写层（区别于每次执行使用 `--rm` 的临时容器）。
- `/home/agent`：绑定沙盒专属持久卷 `stardust-sbx-<id>-home`（默认工作目录）。
- `/output`：绑定沙盒专属持久卷 `stardust-sbx-<id>-output`（预留给 S3 受控导出产物）。
- `/mnt`：镜像内为 `0555` 只读空目录，仅挂载经验证的 Storage 只读授权子目录。
- **`/tmp` 持久性说明**：`/tmp` 位于沙盒容器自身的可写根层（不挂载为内存 `tmpfs`，避免大体积编译临时文件挤占 `512 MiB` 内存配额）；因此在 `freeze`/`resume` 与 `stop`/`start` 之间 `/tmp` 内容**保持存在**，仅在调用 `reconfigureMounts` 重建容器壳或 `destroy` 销毁沙盒时清空。

**与整机备份的关系（重要边界）**：
- `PodmanRuntime` **强制禁止**将 Podman `graphroot` 或 `runroot` 放置在 `STARDUST_STORAGE_ROOT`（`/opt/stardust/shared`）内部，避免数百 MB 镜像层、硬链接及 Overlay whiteout 特殊字符设备进入 `scripts/lifecycle/archive.py` 导致整机更新备份因 `UNSAFE_STORAGE` 或超出 `2 GiB` 上限而失败。
- 因此，S1 阶段沙盒内部工作区**不纳入** Stardust 现有 `shared` 整机备份，也不随 Stardust 软件版本回滚而回滚；长期重要产物在未来 S3 中应导出至 `Storage`（`shared/storage/outputs/`）以纳入持久资源管理。

---

## 八、`Freeze`（冻结）与 `Stop`（停止）的严格区别

| 维度 | `freeze`（冻结） | `stop`（停止） |
| :--- | :--- | :--- |
| **底层机制** | `podman container pause`（内核 cgroup v2 `cgroup.freeze = 1`） | `podman container stop`（向容器进程发送 `SIGTERM` -> `SIGKILL`） |
| **进程与内存状态** | 进程保留原 PID 与全部内存页，仅挂起内核 CPU 调度；`resume` 后从断点原样继续执行 | 容器内全部进程终止，进程内存态释放归零 |
| **内存占用** | **不会释放常驻内存**（`inspect().memoryUsageBytes` 单独报告冻结态实际占用） | 内存占用降为 `0` |
| **持久文件系统** | 完整保留 | 完整保留（下次 `start` 继续使用同一环境） |
| **宿主机重启后** | **不承诺保留冻结进程内存态**（未引入 CRIU/VM 快照；宿主机重启后退化为 `stopped`） | 保持 `stopped`，持久文件仍在 |

---

## 九、Storage 只读挂载、授权撤销与临时文件隔离

1. **复用 `StorageService` 授权与前置安全扫描**：
   - `PodmanRuntime` 调用 `StorageService.verifySandboxMountSources(starcoreId)`，仅将管理员明确勾选的根级目录逐一以 `type=bind,src=<realDir>,dst=/mnt/<dir>,ro=true,nosuid=true,nodev=true` 挂载，**绝不挂载整个 `storage/` 或 `STARDUST_STORAGE_ROOT`**。
   - 若任一授权目录处于备份恢复后的挂起状态（`suspendedGrant`），或目录树内包含符号链接、多硬链接（`nlink > 1`）、FIFO/设备节点，挂载前即直接阻断（`SANDBOX_MOUNT_INVALID` / `SANDBOX_MOUNT_UNSAFE_CONTENT`）。
2. **上传临时文件外置隔离（`data/upload-staging/`）**：
   - `StorageService.uploadStream` 已将同卷在途上传临时文件（`.stardust-upload-<uuid>.tmp`）外置到受保护的 `data/upload-staging/` 目录，流式写完并校验通过后才原子 `rename` 进入 `storage/<dir>/`。因此沙盒即使只读挂载了 `/mnt/<dir>`，也无法窥探上传到一半的未发布临时文件；若目录内残留任何 `.stardust-upload-*` 异常文件，挂载前扫描同样拒绝挂载。
3. **撤销授权后的动态阻断与安全重配**：
   - Podman 不支持对运行中容器直接热卸载 bind mount。因此创建容器时会将挂载源集合与节点指纹写入受控标签 `io.stardust.mount_fingerprint`。
   - 每次 `start`、`resume`、`execute` 前都会重新计算实时授权指纹：一旦管理员撤销了目录授权或目录底层 `dev`/`ino` 发生变化，`PodmanRuntime` **立即停止（含先解冻再停止）持有旧挂载的容器**，拒绝执行并返回 `SANDBOX_MOUNT_RECONFIG_REQUIRED`。
   - 调用 `reconfigureMounts(id)` 可在保留 `/home/agent` 与 `/output` 持久卷的前提下重建新挂载容器壳。
   - **客观限制说明**：撤销 Storage 目录读取权限只能阻止后续继续访问 `/mnt/<dir>`，**无法追回沙盒在撤销前已自行复制到 `/home/agent` 内部的数据**。

---

## 十、网络隔离、资源硬限制与磁盘配额真实情况

- **默认网络完全关闭（`--network=none`）**：沙盒拥有独立网络命名空间，仅存在回环网卡 `lo`（`127.0.0.1` / `::1`）。容器内可正常启动并测试本地 HTTP 服务（如 Node.js、Flask、Vite 监听 `127.0.0.1`），但内核层无外部网卡与路由，无法访问宿主机管理端口、局域网服务、互联网或云元数据地址 `169.254.169.254`，且不暴露任何宿主机端口。
- **单沙盒默认资源硬限制**：
  - CPU：`--cpus 1`（`1 vCPU`）
  - 内存与 Swap：`--memory 536870912b --memory-swap 536870912b`（`512 MiB` 硬上限，禁用额外 Swap 膨胀）
  - 最大进程数：`--pids-limit 128`（防御 fork 炸弹）
  - 共享内存：`--shm-size 67108864b`（`64 MiB`）
  - 若宿主机 cgroup v2 未能使 CPU、内存或 PIDs 硬限制全部生效，环境仅标记为 `degraded`，绝不标记为 `available`。
- **磁盘硬配额真实支持情况（诚实声明）**：
  - 在标准 Debian 13 `ext4` + Rootless `overlay` / `fuse-overlayfs` 文件系统上，Linux 内核与存储驱动**不支持**非特权用户为单个容器设置强制内核级磁盘硬配额（仅在宿主机使用启用 `pquota` 的 XFS 分区并专门配置 `overlay.size` 时才可能支持）。
  - `PodmanRuntime` 明确将 `diskHardQuotaAvailable` 报告为 `false`（不将事后目录统计伪装成硬配额）。在后续引入强制磁盘配额/独立受限块设备卷之前，严禁向陌生或不可信用户开放无人值守代码执行。

---

## 十一、PVE LXC 嵌套容器兼容性说明

在 Proxmox VE（PVE）LXC 容器中运行 Rootless Podman 存在明显的宿主机虚拟化限制：
- **非特权 LXC 容器**：外层 LXC 已做过一层 UID/GID 命名空间映射，嵌套创建内层 User Namespace、挂载内核级 `overlayfs`、`proc`/`sysfs` 以及委派 cgroup v2 子树常常因嵌套权限与 AppArmor 策略失败（`EPERM`）。
- **安全原则**：**严禁为了跑通沙盒而将承载 Stardust 的 LXC 改为特权容器（Privileged LXC）或全局关闭宿主机 AppArmor / seccomp**。若部署在受限 LXC 内，`PodmanRuntime.probe()` 会如实报告 `unavailable` 或 `degraded`；建议需要启用 Sandbox 的生产节点采用独立 KVM 虚拟机（Debian 13 VM）或物理机部署。

---

## 十二、命令执行、超时取消与子进程收敛

- 每次 `execute(id, req)` 生成唯一 `__STARDUST_EXEC_ID` 注入沙盒执行进程环境。
- 当触发 `timeoutMs` 超时或调用方 `AbortSignal` 取消时：
  1. 先终止宿主机侧 `podman exec` 进程；
  2. 立即在容器内部执行受控回收脚本，按 `/proc/[0-9]*/environ` 精确匹配 `__STARDUST_EXEC_ID`，对整个派生进程树发送 `SIGTERM` -> `SIGKILL` 并核实清零（`convergenceAction = "reaped_exec_tree"`）；
  3. 若容器因进程表耗尽等极端原因无法执行单点回收，立即自动执行 `podman container kill` + `stop` 停止整个容器以强制收敛宿主机负载（`convergenceAction = "container_stopped"`）。

---

## 十三、独立 Linux 自检步骤与 Windows 开发环境说明

### 13.1 当前 Windows 开发环境限制

在 Windows 开发机上：
- 已完整编译并验证 TypeScript `SandboxRuntime` 接口、`PodmanRuntime` 参数构造与安全过滤、Storage 上传暂存区外置与挂载源校验、管理端 `/api/v1/sandbox/runtime` 只读状态接口及异常隔离。
- `PodmanRuntime.probe()` 在 Windows 上真实返回 `status: "unavailable"`（`UNSUPPORTED_PLATFORM`），不会创建虚假可用状态。
- 单元测试中的模拟执行器仅用于验证状态机与命令边界，**不等同于真实 Linux 内核与 Rootless Podman 实机验收**。

### 13.2 管理员可执行的 Linux 实机自检命令

在已安装 `podman`、`uidmap` 并启用 cgroup v2 用户委派的 Debian 13 非特权账户下，依次执行：

```bash
# 1. 编译前后端产物并运行基础单元测试
npm ci
npm run check
npm run build
npm test

# 2. 构建官方 Debian 13 精简沙盒基础镜像
bash scripts/sandbox/build-base-image.sh

# 3. 在受委派的用户 systemd scope 中运行完整 A–H 实机自检（使用隔离临时目录，不触碰真实数据）
systemd-run --user --scope -p Delegate=yes \
  node --experimental-sqlite scripts/sandbox/verify-linux-runtime.mjs \
  --confirm-linux-self-check \
  --report-out /tmp/stardust-s1-verification-report.json
```

---

## 十四、已知风险与后续 S2 / S3 开发计划

### 已知风险
1. **共享内核边界**：Rootless Podman 仍与宿主机共享 Linux 内核，不等同于硬件虚拟化 VM，不能宣称绝对防御未知内核提权漏洞。
2. **缺少 ext4 下的单沙盒磁盘硬配额**：在未配置 XFS `pquota` 或独立回环配额卷前，恶意或失控写入仍可能消耗沙盒运行分区的剩余磁盘空间。
3. **跨 UID 服务通讯待接入**：正式托管部署中 `stardust` 服务账户与独立 `stardust-sandbox` 运行账户之间的最小受限 IPC 服务将在后续阶段随 Sandbox Manager 一并落地。

### 后续演进计划
- **S2（Sandbox Manager & Scheduler）**：持久化沙盒注册表、可配置最大并行运行槽位（默认 `1`）、持久 FIFO 等待队列、执行租约（避免长时编译/测试被误判空闲）、连续 `180` 秒空闲自动冻结、重启状态对账与冻结内存汇总。
- **S3（Agent & Starcore Integration）**：星核受控 `SandboxHost`、主 Agent 沙盒 Tool 与审批策略、`/output` 到 `Storage` `outputs/` 的受控流式导出、Lifecycle 定时保留评估与 24 小时删除确认、完整沙盒管理 UI 及可选交互式终端。
