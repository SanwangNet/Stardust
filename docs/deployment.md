# 安装、更新与备份

在受支持的 Debian 13 x86_64 系统中，从 [GitHub Releases](https://github.com/SanwangNet/Stardust/releases) 下载 `install.sh`，核对发布来源后执行：

```sh
sudo bash install.sh
```

安装器会检查并安装缺少的依赖，复用兼容的 Node.js 24；若未找到，则从 nodejs.org 下载到 Stardust 专用目录，不覆盖现有 Node.js。安装器下载并校验正式发布包，创建运行用户、安装并启动服务，默认启用软件管理。系统须以 systemd 启动，且能够访问所需的软件源。安装完成后会显示版本、服务状态、WebUI 地址和数据位置。默认使用 80 端口；端口被占用时安装器会退出，不会停止其他服务。

安装会信任 Debian 软件源、nodejs.org 和 Stardust 官方 GitHub Releases。软件管理由 root 运行，所有能访问 WebUI 的用户都可执行管理操作，因此请仅在受控网络中开放 WebUI。

高级选项：`sudo bash install.sh --port 8080` 使用其他端口；`sudo bash install.sh --disable-management` 在首次安装时关闭软件管理。重复运行会识别现有安装并退出，不更改数据、备份或配置；正常升级请使用 WebUI。

若同目录有该安装器对应的 `stardust-linux-x64.tar.gz`、`stardust-release.json` 和 `SHA256SUMS`，安装器优先校验并使用它们。包、清单和校验值必须匹配安装器内的发布身份；运行依赖缺失时仍需要联网。若没有完整的一组文件，则在线获取发行包。

私有仓库需要先用有权访问该仓库的账号下载安装入口。若服务器也需要凭据，请将只读、仅该仓库的 GitHub Contents 凭据以 root 所有、`0600` 权限保存在 `/etc/stardust/github-token`。例如先执行 `sudo install -d -m 0700 /etc/stardust`，再执行 `sudo install -m 0600 /dev/null /etc/stardust/github-token` 并使用 `sudoedit` 填写。公开仓库无需凭据。凭据由管理器读取，不进入 Core、浏览器或软件包。下载重定向不携带凭据。

## WebUI 与可信代理

软件管理默认启用。所有能够访问该 WebUI 的用户都能更新、下载包含凭据和私人历史的备份，以及恢复或删除数据。Host、Origin、跨站检查和可信代理配置不识别用户身份。

独立 Caddy 需要保留原始 Host 并发送 `X-Forwarded-Proto`。若 Caddy 到 Core 的实际 TCP 源地址为 `192.168.30.23`，可以通过已有服务 drop-in 配置：

```ini
[Service]
Environment=STARDUST_TRUSTED_PROXIES=192.168.30.23
```

执行 `sudo systemctl daemon-reload && sudo systemctl restart stardust.service` 生效。已有可信代理设置会原样保留。Caddy 与 Stardust 部署在不同主机时可以分别监听各自的 80 端口。

若首次安装中途失败，请检查安装输出和服务日志。安装器发现不完整的现有文件时会停止，避免覆盖数据；排查时保留现场，不要直接删除已有数据。

## 软件更新、备份与回滚

- 软件更新页面检查已发布的软件包。选中更新后，管理器再次确认目标 SHA、验证包并解压。旧服务继续运行到准备完成。服务停止后创建自动备份，再原子切换 `current`，启动并核对运行 SHA。
- 版本清理默认保留当前版本和最近两个可用版本。编辑 root 专用的 `/opt/stardust/management/config.json` 可将 `retainVersions` 和 `retainAutomaticBackups` 分别设置为 1–50。未知目录由部署者自行检查。
- 回滚程序仅在两个发布版本声明相同数据兼容代数时开放。未来若修改数据兼容性，发布者须提高 `package.json` 的 `stardustDataFormat`。不提供 SQLite 逆向迁移。
- Memory M2 发布使用数据兼容代数 2。Core 首次打开会话库时将 Schema 18 事务性升级至 Schema 19，保留历史、反思游标、Memory、来源及人物，新增可重建的向量表。Schema 18 程序无法打开已升级数据库。若需回到上一个数据兼容代数，使用升级前备份恢复对应数据与程序。未配置 Embedding 的实例也会迁移，仍可执行对话和本地记忆检索。向量表随数据库备份，按私人资料保管。见 [Memory M2](./memory-m2.md)。
- Memory M3.1 将 Schema 20 升级至 Schema 21，保留现有 Memory ID、全部版本、来源、人物关联及合并字段，并增加 `split` 状态与父子谱系表。此迁移不调用模型、不重建向量全库，现有程序的数据兼容代数仍为 2。Schema 20 程序无法打开已升级数据库；回滚需恢复升级前备份。拆分不会由定期反思自动发起，详见 [Memory M1](./memory-m1.md)。
- Memory M3.2 将 Schema 21 升级至 22，发行数据兼容代数为 3。迁移保留历史、普通人物关联、谱系及原有向量，将旧记忆置为未分类。返回数据兼容代数 2 时，通过升级前备份恢复对应的数据和程序。见 [Memory M1](./memory-m1.md)。
- Memory M3.4 将 Schema 22 升级至 23，发行数据兼容代数为 4。升级添加整理任务表，保留历史、记忆、保护状态与向量。返回数据兼容代数 3 时，使用升级前备份恢复对应的数据与程序。见 [Memory M1](./memory-m1.md)。
- 备份页面可手动创建、下载、上传、恢复和删除备份。创建备份时短暂停止服务，`shared` 由 Stardust 独占管理。正常更新继续使用原有 `shared`。下载走受控接口，归档包含配置、凭据和所有持久化数据。
- 手动备份、上传备份和恢复前的安全副本不会随自动备份或程序版本清理。恢复会校验内容并先保存当前数据的安全副本，再替换 `shared`，启动备份对应程序。端口、代理设置及备份之后写入的数据都可能改变，WebUI 会要求确认。若发布版已从本机清理，管理器尝试按备份中的发布身份重新下载。
- 旧 UUID 命名的 tar.gz 和独立 JSON 清单可读取及下载。仅在校验匹配且对应旧程序仍存在时可恢复。单独上传旧 tar.gz 可以保留和下载，但缺少可信版本关联，不能从 WebUI 恢复。包含链接或特殊文件的归档不支持自动恢复。所有旧归档会保留，直到用户明确删除。
- 备份上传和下载上限为 2 GiB，归档解压上限为 8 GiB。若通过代理上传，代理也需允许相应大小和请求时间。

## 发布和运行边界

`main` 推送触发 GitHub Actions。构建工作只读检查源码，执行 npm 安装、类型检查、编译和测试，再单独安装生产依赖。工作流将编译后的程序、静态资源、生产依赖、版本元数据和 SHA256 归档，并从解压目录独立启动验证。发布工作使用最小写权限，先创建草稿并上传完整产物，随后公开发布。发布身份包含工作流序号和完整 Commit SHA。已有发布产物不覆盖。失败留下草稿时，可由维护者检查并移除该草稿后重试同一运行。

Core 通过固定请求文件提交预定义操作，systemd.path 启动独立 oneshot。管理器使用 flock 串行处理请求。Core 可读取筛选后的状态及被授权下载的备份，本身没有系统服务启动授权。用户请求不携带命令、服务名、路径、仓库地址或下载 URL。

每个发布包的 `stardust-release.json` 和包内 `version.json` 同时记录 `managerVersion`（内置更新器版本）与 `minManagerVersion`（部署程序所需的最低版本）。旧包缺少这两个字段时按版本 1 兼容。已支持自更新的更新器遇到更高版本时，会先校验完整归档的大小、SHA256 和安全规则，只提取 Lifecycle 四个白名单文件和版本校验所需的元数据。校验代码和版本声明后，原子交换更新器目录，在同一进程和 flock 内加载新代码，沿用原任务 ID 和已下载归档，继续解包、停机备份、切换和健康检查。软件更新页面显示准备、启用和接续进度。

首次引入此功能的发行包继续声明旧协议 `manager: 1` 和 `minManagerVersion: 1`，最近的旧更新器可通过一次普通 WebUI 更新接入。旧更新器会在 Core 健康检查通过后启用随包提供的新更新器。未来将最低更新器版本提高到 2 以上时，打包会声明 `manager: 2`，让不识别新字段的旧版本保持安全拒绝。仍需支持旧安装直达最新发行版时，应继续发布可由旧更新器部署的兼容包。已经停留在只认识协议 1、且早于内置管理器交换功能的安装，需要已有的管理员修复入口。

更新器交换会在 `/usr/local/lib/.stardust-lifecycle-*` 保留之前的完整代码。新代码接续失败且 Core 尚未切换时交换回旧版本。Core 切换后的健康检查失败仍遵循既有备份与恢复规则，普通程序回滚和备份恢复不会降级更新器。`install.sh --refresh-manager` 仍可用于管理员修复。

**发布渠道信任边界：**部署者信任官方 SanwangNet/Stardust GitHub Releases，包括其中以 root 运行的管理器代码。HTTPS 和同源 SHA256 校验传输完整性，并不提供独立签名认证；若官方仓库、发布工作流、GitHub 账号或发布渠道被攻陷，攻击者可能发布恶意代码并获得服务器 root 权限。请保护发布账号和工作流。

检查与下载发布资源时，管理器对临时连接故障最多尝试三次，每个资源共用 120 秒期限；认证、发布元数据及校验错误不会作为临时网络故障重试。

手动修复与软件管理任务共用锁。交换异常时保留目录也可能包含尚未启用的新代码。保留目录由管理员确认后清理。管理器服务使用 `UMask=0077`。

状态和故障检查：

```sh
sudo systemctl status stardust.service stardust-lifecycle.path
sudo journalctl -u stardust-lifecycle.service -u stardust.service -e
```

在 Debian 13 / Proxmox LXC 验收时，应验证非 root Core 绑定 80、Caddy 访问、停机后请求继续执行、更新前备份、重启后运行 SHA、已填写配置及数据，以及一次受控的备份上传与恢复。历史源码构建方案仅作为记录，见 [旧部署调查](deployment-investigation.md)。
