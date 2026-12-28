# Stardust Storage V1 — 持久资源存储与目录管理

Storage 是 Stardust Core 提供的受控持久资源文件系统模块，采用宿主机真实文件与目录结构存储星核资源、渠道附件、用户上传文件及未来沙盒导出的持久产物，不建立虚拟文件系统、全局文件索引数据库或二进制 SQLite 存储。

> [!IMPORTANT]
> Storage V1 **不包含任何代码执行能力**，当前也**尚未实现真实的 Sandbox 运行时或容器/命名空间挂载**。WebUI 与配置中的「沙盒目录授权（`/mnt`）」在 V1 仅作为持久化授权配置与挂载计划预览，不能视为已生效的操作系统级隔离。

---

## 一、产品定位与模块边界

- **Storage（本模块）**：管理持久资源目录、流式文件上传与下载、`statfs` 文件系统容量读取、目录逻辑大小扫描、应用层空间配额、星核通过 Core Service Broker 获取的 `services.storage`（需在 `StarcoreManifest.services` 声明 `{ service: "storage", permissions: ["storage_access"] }`，详见 [星核统一架构规范 S3.0](starcore-architecture-s3.md)）文件读写权限，以及 Sandbox 的只读目录授权配置。
- **Sandbox（未来独立 Core 模块）**：未来将拥有独立可写工作文件系统（如 `/home/agent`、`/tmp`、`/output`），仅能以只读方式挂载用户在 Storage 中明确勾选授权的根级目录（`/mnt/<dir>`）；沙盒销毁不会删除已导出至 Storage 的文件。
- **Lifecycle**：仅负责星核定时任务调度与主 Agent 唤起，不参与 Storage 的日常文件管理。
- **主模型（Main Agent）**：星核的 `host.storage` 接口仅绑定给对应的受控星核运行时，**不会自动暴露给主模型**；未来模型使用文件能力需经由显式注册并受策略约束的 Tool 或 Skill。

---

## 二、实际目录结构与 `STARDUST_STORAGE_ROOT` 的区别

在 Stardust 部署结构中严格区分三类根目录（见 `apps/server/src/env.ts`）：

1. **应用程序发布根目录（`applicationRoot`）**：只读程序与前端静态产物所在目录（生产环境如 `/opt/stardust/releases/<sha>`，通过 `/opt/stardust/current` 切换）。Storage 从不向该目录写入任何文件。
2. **持久运行数据根目录（`STARDUST_STORAGE_ROOT` / `storageRoot`）**：Stardust 内部持久化根目录（生产环境默认为 `/opt/stardust/shared`），包含敏感配置与内部状态。**禁止将该根目录本身暴露为 Storage，禁止将其挂载至未来 Sandbox。**
3. **Storage 资源根目录（`resourceStorageRoot`）**：固定位于 `join(storageRoot, "storage")`，只有该子目录才是用户与获授权星核可管理的资源文件系统。

完整目录关系如下：

```text
STARDUST_STORAGE_ROOT/                  # 持久运行数据根目录（内部受保护）
├── .env                                # Core 环境变量（内部）
├── config.toml                         # 服务配置（内部）
├── env/                                # 各星核独立凭据 env/<id>/.env（内部）
├── data/
│   ├── conversations.sqlite            # 会话、Context、Memory、People、Lifecycle 数据库
│   ├── extensions.json                 # 星核装载与启用状态
│   ├── storage.json                    # Storage 配额、目录身份登记与星核/沙盒授权配置（不在 storage/ 内）
│   └── storage-uploads.json            # Storage 受控在途上传临时文件归属日志（不在 storage/ 内）
└── storage/                            # Storage 资源根目录（resourceStorageRoot）
    ├── memes/                          # 默认目录：未来 QQ 星核表情包等媒体资源
    ├── attachments/                    # 默认目录：渠道接收的图片、文档及其他附件
    ├── resources/                      # 默认目录：用户及获授权星核长期保存的资源
    ├── outputs/                        # 默认目录：未来沙盒导出的持久产物
    └── <custom-dir>/                   # 用户自定义根级目录及多级子目录
```

- Storage 的配额设置、目录身份注册表（`directoryRegistry`）、星核读写删授权与未来沙盒只读目录授权全部原子保存在 `data/storage.json`（`0600`），不混入 `storage/` 资源目录，因此未来 Sandbox 即使只读挂载任何资源目录也无法读取或篡改授权配置。
- WebUI 不提供任意填写宿主机绝对路径的功能，防止将 Storage 指向 `/etc`、`/` 或其他敏感系统目录。
- `storage/` 目录未加入 Web 静态资源映射表（`staticFiles`），任何上传的 `.html`、`.svg`、`.js` 文件都不会作为 Stardust 同源页面执行。

---

## 三、默认资源目录与初始化策略

首次访问或初始化 `StorageService` 时，幂等确保 `storage/` 下存在四个默认根级目录：

| 目录名 | 用途说明 | 根级保护规则 |
| :--- | :--- | :--- |
| `memes/` | 未来 QQ 星核表情包等媒体资源 | 禁止删除、移动、重命名根目录本身；允许管理内部文件与子目录 |
| `attachments/` | 渠道接收的图片、文档及其他附件 | 禁止删除、移动、重命名根目录本身；允许管理内部文件与子目录 |
| `resources/` | 用户及获得授权的星核长期保存的文件 | 禁止删除、移动、重命名根目录本身；允许管理内部文件与子目录 |
| `outputs/` | 未来沙盒受控导出的持久产物 | 禁止删除、移动、重命名根目录本身；允许管理内部文件与子目录 |

- 重复初始化、服务重启或软件版本切换均不会清空已有目录与文件，也不会生成任何演示文件。
- 若 `storage/` 或任一默认目录被替换为符号链接、特殊文件或因权限问题无法初始化，`StorageService` 返回明确的 `STORAGE_UNAVAILABLE` / `STORAGE_ACCESS_DENIED` 错误，**绝不回退到 `/tmp` 或其他未授权目录**，且不会阻断普通 Web/QQ 对话、Context、Memory 与 Lifecycle 的正常运行。

---

## 四、文件管理接口（`StorageService` 与 `/api/v1/storage`）

所有对外接口仅接受相对于 `storage/` 的规范化路径（如 `resources/2026/report.pdf`），拒绝任何宿主机绝对路径。

| HTTP 路由 | 方法 | 功能说明 |
| :--- | :--- | :--- |
| `/api/v1/storage` | `GET` | 获取容量统计、配额状态、可写入空间估算与备份兼容性概览 |
| `/api/v1/storage/list` | `GET` | 分页获取目录列表（`path`、`offset`、`limit<=200`、`sort`、`order`） |
| `/api/v1/storage/stat` | `GET` | 获取单个文件或目录的元数据（名称、相对路径、类型、逻辑大小、`mtime`） |
| `/api/v1/storage/mkdir` | `POST` | 创建单级或多级相对目录（自定义根目录自动登记新 `directoryId`，默认无授权） |
| `/api/v1/storage/upload` | `POST` | `application/octet-stream` 有界流式上传（`dir`、`name`、`overwrite=0\|1`） |
| `/api/v1/storage/download-ticket` | `POST` | 为指定文件签发 60 秒有效、单次消费的 HMAC 下载票据 |
| `/api/v1/storage/download` | `GET` | 流式附件下载（要求 `X-Stardust-Control-Token` 或一次性 `ticket`） |
| `/api/v1/storage/rename` | `POST` | 重命名普通文件或用户创建的目录 |
| `/api/v1/storage/move` | `POST` | 在 Storage 边界内移动文件或用户创建的目录（禁止移入自身子目录） |
| `/api/v1/storage/delete` | `POST` | 删除文件、空目录，或在 `recursive: true` 明确确认下递归删除非空目录 |
| `/api/v1/storage/rescan` | `POST` | 手动触发异步有界目录占用扫描 |
| `/api/v1/storage/scan-cancel` | `POST` | 取消正在进行的目录扫描并保留最近一次有效快照 |
| `/api/v1/storage/settings` | `GET` / `PUT` | 读取或更新 Storage 配额、最小磁盘预留与单文件大小上限 |
| `/api/v1/storage/permissions` | `GET` | 查看所有已注册星核的声明权限、已授予 Host 权限与 Sandbox 挂载计划 |
| `/api/v1/storage/permissions/:id` | `PUT` | 持久化更新指定星核的 Storage Host 权限及未来 Sandbox 只读目录列表 |

**访问控制与下载安全**：
- 所有管理接口均校验初始化状态、同源/可信代理来源（非 `GET` 强制要求匹配 `Origin`）以及进程级管理会话令牌 `X-Stardust-Control-Token`。
- 同源校验与本地控制令牌并非多租户用户身份认证（见 `docs/deployment.md`），但能防止跨站请求及固定匿名公开下载链接。
- 下载响应固定携带 `Content-Type: application/octet-stream`、`Content-Disposition: attachment; filename="..."; filename*=UTF-8''...`、`X-Content-Type-Options: nosniff` 与 `Content-Security-Policy: default-src 'none'; sandbox`，兼容中文与 Unicode 文件名并阻断同源脚本执行。

---

## 五、容量统计口径（`statfs` 与逻辑目录遍历）

Storage 明确区分两套不同口径的统计指标，不在 UI 或 API 中将二者直接相减伪造“其他文件精确占用”：

### 5.1 所在文件系统物理容量（`statfs`）

调用 Node.js 标准库 `import { statfs } from "node:fs/promises"` 对验证后的 `realStorageRoot` 执行查询，内部全程采用 `bigint` 计算防止大容量卷整数溢出：

- `totalBytes = blocks * bsize`（文件系统总容量）
- `freeBytes = bfree * bsize`（文件系统物理未使用容量，含 root/系统预留块）
- `availableBytes = bavail * bsize`（当前服务运行用户实际可用容量）
- `usedBytes = totalBytes - freeBytes`（文件系统已使用容量）

序列化时同时输出安全数值与精确十进制字符串（`*BigInt`）。若 `statfs` 调用失败，接口返回 `status: "unavailable"` 与诊断代码，容量字段均为 `null`（前端显示「未知」，绝不显示为 `0 B` 或虚构容量）。

### 5.2 Storage 自身文件逻辑占用（异步受控扫描）

通过有界并发（`SCAN_CONCURRENCY = 4`）、周期让出事件循环（`setImmediate`）且**绝不跟随符号链接**的异步遍历统计：

- 统计普通单硬链接文件（`isFile() && nlink === 1`）的逻辑字节总和 `size`（注意逻辑大小不等于磁盘物理块分配大小）、文件总数、目录总数、各根级目录及各级子目录逻辑大小。
- 自动排除 Storage 自身登记的在途上传临时文件（`.stardust-upload-<uuid>.tmp`）。
- WebUI 普通轮询仅读取缓存快照，不会每次重新扫描全盘；文件上传、删除、创建目录会增量更新快照或标记 `stale`，支持随时手动重新扫描或取消扫描。
- 扫描设有硬性安全边界（最大深度 `32` 层、最大条目数 `200,000` 项）；遇到超出边界、子目录权限拒绝（`EACCES`/`EPERM`）或取消时，会将 `complete` 标记为 `false` 并记录 `lastScanError`。
- **写入校验不盲信过期或不完整统计**：当启用配额（`quotaEnabled = true`）且当前统计缺失、`stale` 或 `complete = false` 时，写入协调器会先重跑受控扫描；若扫描仍因超深、超条目上限或子目录无权限而不完整，除非已知下界占用已明确超配额（返回 `STORAGE_QUOTA_EXCEEDED`），否则一律按失败关闭策略拒绝写入（`STORAGE_SCAN_FAILED`），**绝不使用低估的占用数据放行可能超配额的写入**。

---

## 六、配额执行机制与并发写入控制

### 6.1 默认配置

- **启用 Storage 配额（`quotaEnabled`）**：默认 `false`（界面显示「未限制」，而非 `0 GB`）
- **最大容量默认值（`quotaBytes`）**：`20 GiB`（启用配额时的初始值，支持以 `MiB` / `GiB` 自由设定）
- **最小磁盘预留空间（`minFreeDiskBytes`）**：默认 `512 MiB`
- **单文件最大大小（`maxFileBytes`）**：默认 `256 MiB`

### 6.2 实际可写入容量估算

在统计已知时：
- 若启用配额：`effectiveWritableBytes = max(0, min(quotaBytes - usedLogicalBytes - inFlightReservedBytes, availableBytes - minFreeDiskBytes - inFlightReservedBytes))`
- 若关闭配额：`effectiveWritableBytes = max(0, availableBytes - minFreeDiskBytes - inFlightReservedBytes)`（仍严格执行 `minFreeDiskBytes` 与 `maxFileBytes`）

### 6.3 配额下调与超配额行为

当用户将 `quotaBytes` 调整至低于当前实际占用时：
- **绝不自动删除任何已有文件**；
- 标记 `overQuota = true` 并在管理页面顶部显示明确告警；
- 拒绝所有新增文件上传（`STORAGE_QUOTA_EXCEEDED`）；
- **继续允许**文件下载、文件/目录删除，以及不增加空间占用的重命名与移动操作，直至空间释放至配额以内。

### 6.4 串行写入协调与流式临时文件

- 所有写入/修改操作通过 `StorageService` 内部的串行写入队列协调（不持有任何 SQLite 事务），杜绝多个并发上传同时读取剩余配额而写爆上限。
- 上传过程采用两阶段归属日志（`data/storage-uploads.json`）：打开前登记 `opening` 意图，通过 `O_CREAT | O_EXCL | O_WRONLY`（平台支持时附加 `O_NOFOLLOW`）及 `0600` 权限创建 `.stardust-upload-<uuid>.tmp` 后立即通过 `fstat` 写入 `created` 状态及 `dev`、`ino`、`birthtimeMs`、`uid`，随后按分块流式写入并持续校验实际字节数、配额上限与 `statfs` 剩余可用空间（文件替换期间同时计入旧文件与临时文件的峰值磁盘占用）。
- 流式写入完成后执行 `fsync`、复核父目录与目标文件状态，再通过 `rename` 发布至最终文件名。若中途取消、崩溃或空间不足，启动恢复与异常回滚仅清理经归属日志及节点元数据（`dev`/`ino`/`birthtimeMs`/`uid`）双重确认的临时文件，**不依赖单纯的文件名前缀扫描**，原文件保持完好无损，也绝不误删外部或用户放置的文件。

---

## 七、文件系统安全边界与竞态说明

1. **严格路径与文件名校验**（`apps/server/src/storage-security.ts`）：
   - 拒绝 `..`、URL 编码穿越（`%2e%2e%2f`）、非法百分号编码（如 `%FF`）、前导/尾随 `/`、反斜杠 `\`、冒号 `:`（含 Windows 盘符 `C:` 与 NTFS ADS 数据流）、UNC 路径、NUL 与控制字符（`\x00-\x1f`, `\x7f`）、孤立 UTF-16 代理项、尾随空格或句点，以及 Windows 保留设备名（`CON`、`PRN`、`AUX`、`NUL`、`COM1..9`、`LPT1..9` 及其带扩展名形式如 `NUL.txt`）。
   - 支持正常中文、内部空格与常规 Unicode 文件名。
2. **逐段祖先校验与链接拒绝**：
   - 不依赖单纯的字符串 `startsWith`；从 `realStorageRoot` 开始逐级 `lstat` 与 `realpath` 并用 `path.relative` 验证严格包含关系。
   - 全面拒绝符号链接、Windows Junction、多硬链接普通文件（`nlink > 1`，防止硬链接暴露外部 `.env` 或 SQLite 数据库）、FIFO、Socket 与设备文件；异常节点标记为 `UNSAFE_FILE_TYPE`，列表、统计、上传、下载、移动与递归删除均绝不跟随链接进入外部目录。
   - 读取文件时在支持的平台上启用 `O_NOFOLLOW`，并在打开句柄后通过 `handle.stat()` 复核 `isFile()`、`nlink === 1` 及 `dev`/`ino` 一致性。
3. **TOCTOU 竞态与宿主机信任边界说明**：
   - 用户态的 `lstat` + `realpath` 检查与后续系统调用之间在操作系统层面仍存在理论上的时间窗（尤其在不支持目录 fd 级 `openat2(..., RESOLVE_NO_SYMLINKS)` 的跨平台 Node.js 标准库环境中）。
   - V1 通过串行写入锁、操作前后复核、`O_NOFOLLOW`、`wx` 独占临时文件与句柄级 `fstat` 降低风险；同时明确宿主机信任边界：**`STARDUST_STORAGE_ROOT/storage` 目录应由 Stardust 服务账户独占管理，不应允许其他不受信任的宿主机进程并发篡改，且未来 Sandbox 绝不拥有该目录的直接写权限。** Server 运行无需 `root` 权限。

---

## 八、星核目录权限与 Host 使用示例

### 8.1 声明 → 授权 → 运行时校验

1. **声明（Manifest）**：星核在 `ExtensionManifest.storage` 中声明建议使用的根级目录与操作（`list` | `read` | `write` | `delete`）。**声明不等于授权**，初始状态全部为未授权。
2. **用户授权（WebUI）**：管理员在「模型 → 存储」页面或「星核 → 存储与沙盒授权」子面板中，按根级目录独立勾选 `读取`（含 `list`/`stat`/`readStream`）、`写入`（含 `writeStream` 新建、`mkdir`、同目录 `rename`）与 `删除`（含 `remove` 及覆盖已有文件）；跨目录移动 `move(sourcePath, targetDir, options?)` 同时校验源根目录的 `读取 + 删除` 权限与目标根目录的 `写入` 权限。**写入授权不自动包含删除权限。**
3. **Core 运行时绑定**：`ExtensionManager.launch()` 将 `host.storage` 直接绑定到可信 `starcoreId` 与当前运行实例信号（禁止调用方在参数中传入 `starcoreId`/`ownerId` 伪造身份）。当星核被停用或卸载时，运行信号立即中止，旧 `host.storage` 引用即刻失效，而已保存的资源文件予以保留。
4. **进程内边界说明**：当前内置星核运行于 Core 同一 Node.js 进程内，`host.storage` 提供的是受控接口层访问控制，并非针对恶意原生代码的 OS 级进程沙盒隔离。

### 8.2 可编译的星核读写文件示例

以下示例展示星核如何在 `manifest.storage` 中声明所需权限，并在运行期通过 `host.storage` 流式写入与读取资源文件（与 `apps/server/src/channel.ts` 类型定义完全一致）：

```ts
import { Readable } from "node:stream";
import type { ExtensionPackage } from "../apps/server/src/channel.js";

export const resourceSyncStarcore: ExtensionPackage = {
  manifest: {
    id: "resource-demo",
    name: "资源读写示例星核",
    version: "1.0.0",
    description: "演示通过受控 ChannelHost.storage 接口流式读写 Storage 文件。",
    type: "channel",
    fields: [],
    // 仅声明所需目录与操作；实际访问前须由用户在管理端授予对应目录权限
    storage: [
      {
        directory: "resources",
        operations: ["list", "read", "write"],
        description: "在 resources 目录下保存并读取归档笔记",
      },
    ],
  },
  create(_config, host) {
    const controller = new AbortController();

    async function saveAndReadNote(fileName: string, content: string): Promise<string> {
      if (!host.storage) {
        throw new Error("当前运行环境未挂载 Storage Host");
      }

      // 1. 确保子目录存在（需要用户在 WebUI 授予 resources 的「写入」权限）
      await host.storage.mkdir("resources/notes").catch((err: unknown) => {
        if (!(err instanceof Error && "code" in err && err.code === "TARGET_ALREADY_EXISTS")) {
          throw err;
        }
      });

      // 2. 流式写入文件（遵守单文件上限、Storage 配额与磁盘预留空间）
      const targetPath = `resources/notes/${fileName}`;
      const payload = Buffer.from(content, "utf8");
      await host.storage.writeStream(targetPath, Readable.from([payload]), {
        declaredLength: payload.byteLength,
        overwrite: false,
        signal: controller.signal,
      });

      // 3. 流式读取文件（需要用户在 WebUI 授予 resources 的「读取」权限）
      const readStream = await host.storage.readStream(targetPath, {
        signal: controller.signal,
      });
      const chunks: Buffer[] = [];
      for await (const chunk of readStream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return Buffer.concat(chunks).toString("utf8");
    }

    return {
      start() {
        host.status("connected");
        void saveAndReadNote;
      },
      stop() {
        controller.abort();
        host.status("disconnected");
      },
    };
  },
};
```

---

## 九、未来 Sandbox `/mnt` 只读挂载与 `outputs/` 导出约定

### 9.1 独立沙盒目录授权与挂载规划

- 在 `data/storage.json` 的 `sandboxGrants` 中，独立记录每个星核允许其未来 Sandbox 访问的根级目录列表，权限固定为**只读（`ro`）**。
- **两套授权完全独立**：例如管理员可以允许 `qq-bot` 通过 Storage Host 读写 `memes/`，同时禁止其 Sandbox 挂载 `memes/`，仅勾选 `attachments/` 与 `resources/`，对应未来沙盒内的挂载结构为：

```text
/mnt/
├── attachments/   (ro)
└── resources/     (ro)
```

- **目录身份防继承与恢复挂起确认机制**：每个自定义根级目录创建时都会生成唯一 `directoryId`（并记录 `dev`、`ino`、`birthtimeMs`）。新增自定义目录默认对所有星核与沙盒未授权；当自定义目录在管理端被显式删除、重命名或移出根级时，旧授权立即移除——再次创建同名目录绝不会继承旧授权。若因**整机备份恢复**或外部重建导致自定义目录的 `dev`/`ino`/`birthtimeMs` 发生变化，系统会为当前目录生成新 `directoryId`，并将原有星核与沙盒授权置为**挂起待确认（`suspendedGrant`）**状态：运行期拒绝静默放行，同时在日志、概览横幅与权限面板中显式提示管理员核实并重新保存确认，不会无提示丢失授权配置。
- 未来实际启动 Sandbox 挂载前，`resolveSandboxMountPlan(starcoreId)` 会再次复核：星核处于已安装且启用状态、目录仍然存在、`directoryId` 匹配、`lstat` 确认为非链接真实目录且 `realpath` 位于 `storage/` 内部。

### 9.2 未来沙盒产物受控导出约定（`outputs/`）

- 未来 Sandbox 拥有自身独立的工作目录（`/home/agent/`、`/tmp/`）与待导出缓冲区（`/output/`），**不会将宿主机 `storage/outputs/` 直接以读写（RW）方式挂载进沙盒**。
- 沙盒任务生成的最终产物将由 Core 通过受控流式导出通道（复用 `StorageService.uploadStream`）写入 `storage/outputs/<sandbox-scope>/...`，同样接受路径合法性、所有权、单文件大小、Storage 配额、磁盘预留空间与文件冲突策略的完整约束。本轮 V1 仅预留 `outputs/` 目录与底层流式写入能力，不提供虚假的 Sandbox Export API。

---

## 十、部署、更新与备份限制

- **版本升级与回滚兼容**：Storage 资源位于 `STARDUST_STORAGE_ROOT/storage`，配置位于 `STARDUST_STORAGE_ROOT/data/storage.json`，无需改动 SQLite Schema 或提升 `package.json` 中的 `stardustDataFormat`（保持代数 `2`），软件升级与同代数版本切换不会清空或破坏任何 Storage 文件。
- **整机备份归档包含关系与硬性上限**：
  - 现有生命周期管理脚本（`scripts/lifecycle/manage.mjs`、`files.mjs`、`archive.py`）会对整个 `shared`（即 `STARDUST_STORAGE_ROOT`）执行备份与恢复，因此 `storage/` 内的文件与 `data/storage.json` 授权配置会一并纳入自动备份、手动备份与恢复。
  - **受现有整机备份安全限制约束**：
    1. 压缩后的 `.tar.gz` 备份包上限为 **`2 GiB`**（`archiveLimit = 2 * 1024 ** 3`）；
    2. 归档内未压缩文件总大小上限为 **`8 GiB`**（`LIMIT = 8 * 1024 ** 3`）；
    3. 归档条目总数（文件 + 目录）上限为 **`250,000`**，且仅允许单硬链接普通文件（`nlink == 1`）与目录。
  - `scripts/lifecycle/archive.py` 在打包（`backup`）与解包（`extract`）两侧实施完全对称的 `2 GiB` 压缩上限、`8 GiB` 未压缩上限与 `250,000` 条目上限校验；一旦超限立即中止归档、清理半成品并返回 `ARCHIVE_LIMIT` 失败（软件更新在切换版本前中止并恢复原服务运行），**绝不生成无法恢复的备份并报告成功**。当 Storage 逻辑大小接近或超过上述阈值时，Storage 概览接口与 WebUI 也会提前给出告警。

---

### 星核私有缓存目录

声明 `privateStorage` 及 `storage_access` 的星核可申请专用根目录。Storage
仅为自己创建的目录登记授权。其他星核和沙盒不能访问该私有根。已启用的
配额和上传限制继续生效。备份恢复改变目录标识时，授权挂起，管理员可在
Storage 授权界面重新确认。停用保留缓存，卸载时可明确请求清理。

## 十一、已知限制与后续扩展方向

### 已知限制（V1）

1. 在线预览、在线文档/图片编辑、压缩包在线解压、回收站、文件版本历史、全文检索与内容去重不在 V1 范围内。
2. 权限粒度在 V1 固定在 Storage 根级目录，不引入复杂的子目录 ACL 继承树。
3. 当用户存入数 GB 以上的媒体或数据集时，现有 `shared` 整机 `tar.gz` 备份机制受 `2 GiB` 压缩包 / `8 GiB` 解压体积上限约束。
4. 受跨平台 Node.js 标准库限制，无法在所有平台上使用内核级 `openat2(RESOLVE_NO_SYMLINKS)` 完全消除宿主机外部并发进程改写目录树导致的理论 TOCTOU 窗口。

### 后续扩展方向

1. **真实 Sandbox Runtime 集成**：消费 `StorageService.resolveSandboxMountPlan()` 生成只读绑定挂载，并实现从沙盒 `/output` 到 `storage/outputs/` 的受控流式导出。
2. **大容量独立存储卷与分层备份**：支持将系统核心元数据备份（SQLite + 配置）与大容量资源卷快照解耦，并提供受控离线卷迁移工具。
3. **显式受控的模型文件 Tool / Skill**：在权限与审批约束下，为多模态理解、QQ 表情包发送或渠道附件归档接入受控读写能力。
