#!/usr/bin/env bash
# Stardust Sandbox S1.1 — Optional Standalone Linux Runtime Deployment Script
#
# Purpose:
#   Explicitly executed by a Linux host administrator (directly from a WebUI-updated
#   release `/opt/stardust/current/apps/server/dist/sandbox/scripts/install-linux-runtime.sh`
#   or from a source checkout `scripts/sandbox/install-linux-runtime.sh`) to provision,
#   inspect, verify, or remove the isolated `stardust-sandbox` account, preallocated
#   Runtime volume, Rootless Podman environment, controlled Unix Socket IPC credentials,
#   and `stardust-sandbox-worker` systemd service — WITHOUT modifying `stardust.service`'s
#   `Delegate=no` or `CapabilityBoundingSet=CAP_NET_BIND_SERVICE`, WITHOUT disabling
#   AppArmor/seccomp, and WITHOUT granting unrestricted sudo.
#
# Note:
#   This script is NEVER invoked automatically by `scripts/install.sh`.
#
# Usage:
#   sudo bash /opt/stardust/current/apps/server/dist/sandbox/scripts/install-linux-runtime.sh install [options]
#   sudo bash /opt/stardust/current/apps/server/dist/sandbox/scripts/install-linux-runtime.sh status [options]
#   sudo bash /opt/stardust/current/apps/server/dist/sandbox/scripts/install-linux-runtime.sh build-image [options]
#   sudo bash /opt/stardust/current/apps/server/dist/sandbox/scripts/install-linux-runtime.sh self-check [--install-report]
#   sudo bash /opt/stardust/current/apps/server/dist/sandbox/scripts/install-linux-runtime.sh uninstall [--purge-data]

set -Eeuo pipefail
original_path=${PATH:-}
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

action=${1:-}
if [[ -n $action ]]; then
  shift
fi

stardust_root=/opt/stardust
runtime_root=/var/lib/stardust-sandbox
disk_limit_gb=0
install_packages=false
socket_activation=false
build_base_image=false
install_report=false
purge_data=false

sandbox_user=stardust-sandbox
ipc_group=stardust-sandbox-ipc
core_user=stardust
etc_dir=/etc/stardust-sandbox
token_file=$etc_dir/ipc.token
socket_dir=/run/stardust-sandbox
socket_path=$socket_dir/worker.sock
systemd_dir=/etc/systemd/system
worker_service=stardust-sandbox-worker.service
worker_socket=stardust-sandbox-worker.socket
stop_guard_service=stardust-sandbox-stop-guard.service
core_dropin_dir=$systemd_dir/stardust.service.d
core_dropin_file=$core_dropin_dir/sandbox.conf

fail() {
  printf '[Stardust Sandbox Runtime] 错误：%s\n' "$*" >&2
  exit 1
}

info() {
  printf '[Stardust Sandbox Runtime] %s\n' "$*"
}

usage() {
  cat >&2 <<'EOF'
用法：
  sudo bash install-linux-runtime.sh install     [选项]
  sudo bash install-linux-runtime.sh status      [--stardust-root <dir>] [--runtime-root <dir>]
  sudo bash install-linux-runtime.sh build-image [--stardust-root <dir>] [--runtime-root <dir>]
  sudo bash install-linux-runtime.sh self-check  [--stardust-root <dir>] [--runtime-root <dir>] [--install-report]
  sudo bash install-linux-runtime.sh uninstall   [--stardust-root <dir>] [--runtime-root <dir>] [--purge-data]

install 选项：
  --stardust-root <dir>     Stardust 安装根目录（默认：/opt/stardust）
  --runtime-root <dir>      独立 Sandbox Runtime 数据根目录（默认：/var/lib/stardust-sandbox）
  --disk-limit-gb <N>       物理预分配（fallocate + nodiscard，非稀疏文件）N GiB 独立 ext4 卷并挂载至 --runtime-root
  --install-packages        自动通过 apt-get 安装缺失的 podman / uidmap / acl / fuse-overlayfs 等依赖
  --socket-activation       启用 systemd Socket Activation 按需拉起与空闲自动退出（300 秒）
  --build-base-image        在安装完成后以 stardust-sandbox 账户构建官方基础镜像

self-check 选项：
  --install-report          当 A–H 全部 8 项实机验证通过后，自动以 0600 权限写入 shared/data/sandbox-verification-report.json
EOF
  exit 2
}

while (($#)); do
  case $1 in
    --stardust-root)
      shift
      (($#)) || fail '--stardust-root 需要路径参数。'
      stardust_root=$1
      ;;
    --runtime-root)
      shift
      (($#)) || fail '--runtime-root 需要路径参数。'
      runtime_root=$1
      ;;
    --disk-limit-gb)
      shift
      (($#)) || fail '--disk-limit-gb 需要正整数（GiB）。'
      [[ $1 =~ ^[0-9]+$ ]] && ((10#$1 >= 2 && 10#$1 <= 4096)) || fail '--disk-limit-gb 需在 2–4096 GiB 之间。'
      disk_limit_gb=$((10#$1))
      ;;
    --install-packages)
      install_packages=true
      ;;
    --socket-activation)
      socket_activation=true
      ;;
    --build-base-image)
      build_base_image=true
      ;;
    --install-report)
      install_report=true
      ;;
    --purge-data)
      purge_data=true
      ;;
    -h|--help)
      usage
      ;;
    *)
      fail "未知参数：$1（使用 --help 查看用法）"
      ;;
  esac
  shift
done

[[ $action == install || $action == status || $action == build-image || $action == self-check || $action == uninstall ]] || usage
[[ $(uname -s) == Linux ]] || fail 'Sandbox Runtime 仅支持在 Linux 宿主机上部署。'
[[ $(id -u) == 0 ]] || fail '请以 root（sudo）执行此管理脚本。'

[[ $stardust_root =~ ^/[a-zA-Z0-9_./-]+$ ]] || fail "不安全的 --stardust-root 路径：$stardust_root"
[[ $runtime_root =~ ^/[a-zA-Z0-9_./-]+$ ]] || fail "不安全的 --runtime-root 路径：$runtime_root"
stardust_root=${stardust_root%/}
runtime_root=${runtime_root%/}
[[ -n $stardust_root && -n $runtime_root ]] || fail '根目录路径无效。'

# Forbid placing runtime_root inside stardust_root (protects Lifecycle backups!)
python3 - "$stardust_root" "$runtime_root" <<'PYPATH' || fail '--runtime-root 不得位于 --stardust-root 内部或与其重叠，以免污染 Stardust 备份归档。'
import os, sys
s_root = os.path.abspath(sys.argv[1])
r_root = os.path.abspath(sys.argv[2])
if r_root == "/" or s_root == "/":
    sys.exit(1)
if os.path.commonpath([s_root, r_root]) in (s_root, r_root):
    sys.exit(1)
PYPATH

loop_image="${runtime_root}-volume.ext4"
script_self_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"

resolve_node24() {
  local svc_exec svc_bin candidate_path candidate
  svc_exec=$(systemctl show stardust.service --property=ExecStart --value 2>/dev/null || :)
  svc_bin=$(python3 - "$svc_exec" <<'PYEXEC' 2>/dev/null || :
import re, sys
raw = sys.argv[1]
m = re.search(r'path=([^\s;]+)', raw)
if m:
    print(m.group(1))
PYEXEC
)
  for candidate_path in "$svc_bin" "/usr/local/lib/stardust-node24/bin/node" "$(PATH="$original_path" type -P node || :)" "$(type -P node || :)"; do
    [[ -n $candidate_path && -x $candidate_path ]] || continue
    candidate=$(readlink -f "$candidate_path" || :)
    if [[ -n $candidate && $("$candidate" -p 'process.versions.node.split(".")[0]' 2>/dev/null || :) == 24 ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

resolve_bundled_tool() {
  local tool_name=$1
  local cand
  for cand in \
    "$script_self_dir/$tool_name" \
    "$stardust_root/current/apps/server/dist/sandbox/scripts/$tool_name" \
    "$stardust_root/current/scripts/sandbox/$tool_name"; do
    if [[ -f $cand ]]; then
      printf '%s\n' "$cand"
      return 0
    fi
  done
  return 1
}

describe_volume_protection() {
  if [[ ! -d $runtime_root ]]; then
    printf '目录尚未创建\n'
    return 0
  fi
  python3 - "$stardust_root/shared" "$runtime_root" <<'PYVOL'
import os, re, sys
core_path, rt_path = sys.argv[1], sys.argv[2]
if not os.path.exists(core_path):
    print("Core shared 目录不存在")
    sys.exit(0)
core_st = os.lstat(core_path)
rt_st = os.lstat(rt_path)
if core_st.st_dev == rt_st.st_dev:
    print(f"否（与 Core 共用同一文件系统 dev={rt_st.st_dev}，仅允许管理员技术验证）")
    sys.exit(0)
best_mp, best_src = "", ""
try:
    with open("/proc/self/mountinfo", "r", encoding="utf-8") as fh:
        for line in fh:
            if " - " not in line:
                continue
            left, right = line.split(" - ", 1)
            lp = left.strip().split()
            rp = right.strip().split()
            mp = lp[4].replace("\\040", " ") if len(lp) > 4 else ""
            src = rp[1].replace("\\040", " ") if len(rp) > 1 else ""
            rp_abs = os.path.abspath(rt_path)
            if rp_abs == mp or mp == "/" or rp_abs.startswith(mp + "/"):
                if len(mp) >= len(best_mp):
                    best_mp, best_src = mp, src
except OSError:
    pass
m = re.match(r"^/dev/(loop\d+)$", best_src)
if not m:
    print(f"是（独立块设备/分区 {best_src or rt_st.st_dev}，不影响 Core 分区）")
    sys.exit(0)
loop_name = m.group(1)
try:
    backing = open(f"/sys/block/{loop_name}/loop/backing_file", "r", encoding="utf-8").read().strip()
    bst = os.lstat(backing)
    alloc = bst.st_blocks * 512
    if bst.st_dev == core_st.st_dev and alloc < bst.st_size:
        print(f"警告：稀疏回环文件（{backing}: 已分配 {alloc}B < 标称 {bst.st_size}B），写满时仍可能耗尽 Core 所在分区！")
    else:
        print(f"是（已预分配物理空间的独立回环卷 {best_src} -> {backing}）")
except OSError:
    print(f"未验证（回环设备 {best_src} 底层预分配状态不可读）")
PYVOL
}

show_status() {
  printf '=== Stardust Sandbox Runtime 状态 ===\n'
  printf 'Stardust 根目录:      %s\n' "$stardust_root"
  printf 'Sandbox 数据根目录:   %s\n' "$runtime_root"
  printf 'Node.js 24 路径:      %s\n' "$(resolve_node24 || printf '未找到')"
  if getent passwd "$sandbox_user" >/dev/null; then
    local sb_uid sb_gid
    sb_uid=$(id -u "$sandbox_user")
    sb_gid=$(id -g "$sandbox_user")
    printf '运行账户:             %s (UID=%s, GID=%s)\n' "$sandbox_user" "$sb_uid" "$sb_gid"
    printf 'subuid 配置:          %s\n' "$(grep -E "^(${sandbox_user}|${sb_uid}):" /etc/subuid 2>/dev/null || printf '未配置')"
    printf 'subgid 配置:          %s\n' "$(grep -E "^(${sandbox_user}|${sb_uid}):" /etc/subgid 2>/dev/null || printf '未配置')"
    printf 'XDG_RUNTIME_DIR:      %s\n' "$( [[ -d /run/user/$sb_uid ]] && printf '/run/user/%s (就绪)' "$sb_uid" || printf '/run/user/%s (未就绪)' "$sb_uid" )"
  else
    printf '运行账户:             未创建 (%s)\n' "$sandbox_user"
  fi
  printf 'cgroup v2 控制器:     %s\n' "$( [[ -r /sys/fs/cgroup/cgroup.controllers ]] && cat /sys/fs/cgroup/cgroup.controllers || printf '非 cgroup v2' )"
  printf '独立磁盘空间保护:     %s\n' "$(describe_volume_protection)"
  printf 'Worker Socket 服务:   %s\n' "$(systemctl is-active "$worker_socket" 2>/dev/null || printf 'inactive')"
  printf 'Worker 进程服务:      %s\n' "$(systemctl is-active "$worker_service" 2>/dev/null || printf 'inactive')"
  printf 'Core 服务状态:        %s (Delegate=%s, CapBnd=%s)\n' \
    "$(systemctl is-active stardust.service 2>/dev/null || printf 'inactive')" \
    "$(systemctl show stardust.service --property=Delegate --value 2>/dev/null || printf 'n/a')" \
    "$(systemctl show stardust.service --property=CapabilityBoundingSet --value 2>/dev/null || printf 'n/a')"
  printf 'Unix Socket 路径:     %s (%s)\n' "$socket_path" "$( [[ -S $socket_path ]] && stat -c '%a %U:%G' "$socket_path" || printf '不存在' )"
}

run_build_base_image() {
  getent passwd "$sandbox_user" >/dev/null || fail "未找到运行账户 $sandbox_user，请先执行 install。"
  local sb_uid xdg_runtime_dir podman_runroot build_script
  sb_uid=$(id -u "$sandbox_user")
  xdg_runtime_dir="/run/user/$sb_uid"
  podman_runroot="$xdg_runtime_dir/stardust-podman-runroot"
  build_script=$(resolve_bundled_tool "build-base-image.sh" || :)
  [[ -n $build_script ]] || fail '未找到 build-base-image.sh（请检查发布包 apps/server/dist/sandbox/scripts/）。'
  info "正在以 $sandbox_user 账户构建官方基础镜像（脚本：$build_script）…"
  runuser -u "$sandbox_user" -- env \
    HOME="$runtime_root/home" \
    XDG_RUNTIME_DIR="$xdg_runtime_dir" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=$xdg_runtime_dir/bus" \
    XDG_DATA_HOME="$runtime_root/xdg-data" \
    XDG_CONFIG_HOME="$runtime_root/xdg-config" \
    TMPDIR="$runtime_root/tmp" \
    STARDUST_SANDBOX_RUNTIME_ROOT="$runtime_root" \
    STARDUST_SANDBOX_RUNROOT="$podman_runroot" \
    bash "$build_script"
}

if [[ $action == status ]]; then
  show_status
  exit 0
fi

if [[ $action == build-image ]]; then
  run_build_base_image
  exit 0
fi

if [[ $action == self-check ]]; then
  getent passwd "$sandbox_user" >/dev/null || fail "未找到运行账户 $sandbox_user，请先执行 install。"
  node_bin=$(resolve_node24 || :)
  [[ -n $node_bin ]] || fail '未找到 Stardust 所用的 Node.js 24 可执行文件。'
  verify_script=$(resolve_bundled_tool "verify-linux-runtime.mjs" || :)
  [[ -n $verify_script ]] || fail '未找到 verify-linux-runtime.mjs（请检查发布包 apps/server/dist/sandbox/scripts/）。'
  sb_uid=$(id -u "$sandbox_user")
  xdg_runtime_dir="/run/user/$sb_uid"
  podman_runroot="$xdg_runtime_dir/stardust-podman-runroot"
  tmp_report=$(mktemp /tmp/stardust-s1-selfcheck-report-XXXXXXXX.json)
  chown "$sandbox_user:$sandbox_user" "$tmp_report"
  chmod 0600 "$tmp_report"
  trap 'rm -f -- "$tmp_report"' EXIT

  info "正在以 $sandbox_user 账户经由受控 Worker Unix Socket 运行 A–H 实机自检…"
  runuser -u "$sandbox_user" -- env \
    HOME="$runtime_root/home" \
    XDG_RUNTIME_DIR="$xdg_runtime_dir" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=$xdg_runtime_dir/bus" \
    XDG_DATA_HOME="$runtime_root/xdg-data" \
    XDG_CONFIG_HOME="$runtime_root/xdg-config" \
    TMPDIR="$runtime_root/tmp" \
    STARDUST_SANDBOX_RUNTIME_ROOT="$runtime_root" \
    STARDUST_SANDBOX_RUNROOT="$podman_runroot" \
    "$node_bin" --experimental-sqlite "$verify_script" \
    --confirm-linux-self-check \
    --via-worker \
    --runtime-root "$runtime_root" \
    --runroot "$podman_runroot" \
    --report-out "$tmp_report"

  if $install_report; then
    install -d -o "$core_user" -g "$core_user" -m 0700 "$stardust_root/shared/data"
    install -o "$core_user" -g "$core_user" -m 0600 "$tmp_report" "$stardust_root/shared/data/sandbox-verification-report.json"
    info "已将通过的实机自检报告安装至：$stardust_root/shared/data/sandbox-verification-report.json"
  else
    info "A–H 实机自检已通过（如需写入 Core 数据目录可附加 --install-report）。"
  fi
  exit 0
fi

if [[ $action == uninstall ]]; then
  info '正在停止所有活跃沙盒容器并移除 Sandbox Runtime Worker 与 Core 连接配置…'
  node_bin=$(resolve_node24 || :)
  if getent passwd "$sandbox_user" >/dev/null && [[ -n $node_bin && -f $stardust_root/current/apps/server/dist/sandbox-worker.js ]]; then
    sb_uid=$(id -u "$sandbox_user")
    runuser -u "$sandbox_user" -- env \
      HOME="$runtime_root/home" \
      XDG_RUNTIME_DIR="/run/user/$sb_uid" \
      DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$sb_uid/bus" \
      STARDUST_SANDBOX_RUNTIME_ROOT="$runtime_root" \
      STARDUST_SANDBOX_RUNROOT="/run/user/$sb_uid/stardust-podman-runroot" \
      STARDUST_SANDBOX_FORBIDDEN_CORE_ROOT="$stardust_root/shared" \
      "$node_bin" --experimental-sqlite "$stardust_root/current/apps/server/dist/sandbox-worker.js" --stop-active-containers >/dev/null 2>&1 || true
  fi

  systemctl disable --now "$stop_guard_service" >/dev/null 2>&1 || true
  systemctl disable --now "$worker_socket" >/dev/null 2>&1 || true
  systemctl disable --now "$worker_service" >/dev/null 2>&1 || true
  rm -f -- "$systemd_dir/$stop_guard_service" "$systemd_dir/$worker_socket" "$systemd_dir/$worker_service" "$core_dropin_file"
  rm -rf -- "$socket_dir" "$etc_dir"

  if getent passwd "$sandbox_user" >/dev/null; then
    sb_uid=$(id -u "$sandbox_user")
    rm -rf -- "$systemd_dir/user@${sb_uid}.service.d"
    # Strip cross-account POSIX ACLs granted to stardust-sandbox on Storage (never following symlinks)
    if command -v setfacl >/dev/null && [[ -d $stardust_root/shared ]]; then
      setfacl -x "u:${sb_uid}" -- "$stardust_root/shared" 2>/dev/null || true
      if [[ -d $stardust_root/shared/storage ]]; then
        find "$stardust_root/shared/storage" -P \( -type d -o -type f \) -exec setfacl -x "u:${sb_uid}" -- {} + 2>/dev/null || true
      fi
      chmod 0700 "$stardust_root/shared" 2>/dev/null || true
      [[ -d $stardust_root/shared/storage ]] && chmod 0700 "$stardust_root/shared/storage" 2>/dev/null || true
    fi
    loginctl disable-linger "$sandbox_user" >/dev/null 2>&1 || true
  fi

  systemctl daemon-reload
  if systemctl is-active --quiet stardust.service; then
    info '正在重启 stardust.service 以卸载 Worker Socket 环境变量（Core 普通功能继续可用）…'
    systemctl restart stardust.service
  fi

  if $purge_data; then
    info "正在清理独立数据卷与运行目录：$runtime_root …"
    mount_unit=$(systemd-escape --path --suffix=mount "$runtime_root")
    if [[ -f $systemd_dir/$mount_unit ]]; then
      systemctl disable --now "$mount_unit" >/dev/null 2>&1 || true
      rm -f -- "$systemd_dir/$mount_unit"
      systemctl daemon-reload
    fi
    if command -v mountpoint >/dev/null && mountpoint -q "$runtime_root"; then
      umount "$runtime_root" || true
    fi
    rm -rf -- "$runtime_root" "$loop_image"
    if getent passwd "$sandbox_user" >/dev/null; then
      systemctl stop "user@$(id -u "$sandbox_user").service" >/dev/null 2>&1 || true
      userdel "$sandbox_user" >/dev/null 2>&1 || true
    fi
    if getent group "$ipc_group" >/dev/null; then
      groupdel "$ipc_group" >/dev/null 2>&1 || true
    fi
  else
    info "已保留持久沙盒数据目录 $runtime_root 与账户 $sandbox_user（如需彻底清除可附加 --purge-data）。"
  fi

  info 'Sandbox Runtime 已卸载完成。'
  exit 0
fi

# === Action: install ===
[[ -r /proc/1/comm && $(cat /proc/1/comm) == systemd ]] || fail '当前系统未以 systemd 启动。'
[[ -r /sys/fs/cgroup/cgroup.controllers ]] || fail '当前内核未启用 cgroup v2 统一层级，无法提供真实的 CPU / 内存 / PIDs / Freezer 硬隔离。'
[[ -d $stardust_root/current && -d $stardust_root/shared ]] || fail "未在 $stardust_root 检测到已安装的 Stardust（请先安装 Stardust Core）。"
[[ -f $stardust_root/current/apps/server/dist/sandbox-worker.js ]] || fail "当前 Stardust 版本不包含 apps/server/dist/sandbox-worker.js，请先在 WebUI 中将 Stardust 更新至包含 S1.1 的版本。"
getent passwd "$core_user" >/dev/null || fail "未找到 Stardust 服务用户：$core_user"

node_bin=$(resolve_node24 || :)
[[ -n $node_bin ]] || fail '未找到 Stardust 所需的 Node.js 24 运行时（已检查 stardust.service、/usr/local/lib/stardust-node24/bin/node 与系统 node）。'

info '[1/7] 检查宿主机软件包与安全工具…'
missing_pkgs=()
command -v podman >/dev/null || missing_pkgs+=(podman)
command -v newuidmap >/dev/null || missing_pkgs+=(uidmap)
command -v newgidmap >/dev/null || missing_pkgs+=(uidmap)
command -v setfacl >/dev/null || missing_pkgs+=(acl)
command -v getfacl >/dev/null || missing_pkgs+=(acl)
command -v loginctl >/dev/null || missing_pkgs+=(systemd)
command -v fuse-overlayfs >/dev/null || missing_pkgs+=(fuse-overlayfs)
if ! command -v pasta >/dev/null && ! command -v slirp4netns >/dev/null; then
  missing_pkgs+=(slirp4netns)
fi

if ((${#missing_pkgs[@]})); then
  if $install_packages; then
    command -v apt-get >/dev/null || fail '未找到 apt-get，请手动安装 podman、uidmap、acl、fuse-overlayfs、dbus-user-session。'
    mapfile -t unique_pkgs < <(printf '%s\n' "${missing_pkgs[@]}" dbus-user-session | sort -u)
    info "正在安装系统依赖包：${unique_pkgs[*]}"
    DEBIAN_FRONTEND=noninteractive apt-get update
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${unique_pkgs[@]}"
  else
    fail "缺少必要工具（对应软件包：${missing_pkgs[*]}）。可显式附加 --install-packages 自动安装，或由管理员手动执行 apt-get install。"
  fi
fi

info '[2/7] 配置独立磁盘保护卷（强制物理空间预分配，禁止稀疏文件伪装）…'
install -d -o root -g root -m 0755 "$runtime_root"
if ((disk_limit_gb > 0)); then
  if command -v mountpoint >/dev/null && mountpoint -q "$runtime_root"; then
    info "检测到 $runtime_root 已是独立挂载点，跳过创建回环镜像卷。"
  else
    target_bytes=$((disk_limit_gb * 1024 * 1024 * 1024))
    min_host_headroom=$((2 * 1024 * 1024 * 1024))
    parent_vol_dir=$(dirname -- "$loop_image")
    install -d -o root -g root -m 0755 "$parent_vol_dir"

    if [[ -f $loop_image ]]; then
      existing_size=$(stat -c %s "$loop_image")
      existing_alloc=$(( $(stat -c %b "$loop_image") * 512 ))
      if ((existing_alloc < existing_size)); then
        fail "检测到已有回环镜像 $loop_image 为稀疏文件（已分配 ${existing_alloc}B < 标称 ${existing_size}B），无法提供可靠的宿主机磁盘隔离；请先移除或迁移后再执行安装。"
      fi
    else
      avail_bytes=$(df -PB1 "$parent_vol_dir" | awk 'NR==2 {print $4}')
      [[ $avail_bytes =~ ^[0-9]+$ ]] || fail "无法读取 $parent_vol_dir 所在分区剩余可用空间。"
      if ((avail_bytes < target_bytes + min_host_headroom)); then
        fail "所在分区剩余可用空间不足（当前可用 $((avail_bytes / 1024 / 1024 / 1024)) GiB，预分配 ${disk_limit_gb} GiB 卷并保留至少 2 GiB 系统安全余量需 $((disk_limit_gb + 2)) GiB）。已拒绝创建稀疏卷以免影响 Core 数据库。"
      fi
      info "正在物理预分配 ${disk_limit_gb} GiB 独立 ext4 数据卷镜像：$loop_image …"
      (
        umask 0077
        if ! fallocate -l "$target_bytes" "$loop_image" 2>/dev/null; then
          dd if=/dev/zero of="$loop_image" bs=1M count=$((disk_limit_gb * 1024)) conv=fsync status=none
        fi
      )
      chown root:root "$loop_image"
      chmod 0600 "$loop_image"
      actual_alloc=$(( $(stat -c %b "$loop_image") * 512 ))
      if ((actual_alloc < target_bytes)); then
        rm -f -- "$loop_image"
        fail "底层文件系统未实际预分配足够物理块（allocated=${actual_alloc}B < ${target_bytes}B），请改用独立物理分区或 LVM 逻辑卷。"
      fi
      mkfs.ext4 -q -F -m 0 -E nodiscard -L stardust-sbx "$loop_image"
    fi

    mount_unit=$(systemd-escape --path --suffix=mount "$runtime_root")
    cat > "$systemd_dir/$mount_unit" <<EOF
[Unit]
Description=Dedicated Preallocated Ext4 Volume for Stardust Sandbox Runtime
Before=$worker_service

[Mount]
What=$loop_image
Where=$runtime_root
Type=ext4
Options=loop,nosuid,nodev,acl,nodiscard

[Install]
WantedBy=multi-user.target
EOF
    systemctl daemon-reload
    systemctl enable --now "$mount_unit"
  fi
fi

info '[3/7] 配置独立低权限账户、IPC 组与 subuid/subgid 映射…'
if ! getent group "$ipc_group" >/dev/null; then
  groupadd --system "$ipc_group"
fi

if ! getent passwd "$sandbox_user" >/dev/null; then
  useradd --system --user-group --home-dir "$runtime_root/home" --no-create-home --shell /usr/sbin/nologin "$sandbox_user"
fi

usermod -d "$runtime_root/home" "$sandbox_user"
usermod -aG "$ipc_group" "$sandbox_user"
usermod -aG "$ipc_group" "$core_user"

sb_uid=$(id -u "$sandbox_user")
sb_gid=$(id -g "$sandbox_user")
[[ $sb_uid != 0 && $sb_uid != "$(id -u "$core_user")" ]] || fail 'stardust-sandbox 必须是与 stardust 不同的非 root 独立账户。'

allocate_subids() {
  local subfile=$1
  touch "$subfile"
  if grep -Eq "^(${sandbox_user}|${sb_uid}):[0-9]+:[0-9]+" "$subfile"; then
    return 0
  fi
  python3 - "$subfile" <<'PYSUB'
import sys
used = []
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    for raw in fh:
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split(":")
        if len(parts) >= 3 and parts[1].isdigit() and parts[2].isdigit():
            s, c = int(parts[1]), int(parts[2])
            used.append((s, s + c - 1))
candidate = 100000
size = 65536
used.sort()
for s, e in used:
    if candidate + size - 1 < s:
        break
    if e >= candidate:
        candidate = ((e // size) + 2) * size
print(f"{candidate}-{candidate + size - 1}")
PYSUB
}

subuid_range=$(allocate_subids /etc/subuid || :)
if [[ -n $subuid_range ]]; then
  usermod --add-subuids "$subuid_range" "$sandbox_user"
fi
subgid_range=$(allocate_subids /etc/subgid || :)
if [[ -n $subgid_range ]]; then
  usermod --add-subgids "$subgid_range" "$sandbox_user"
fi

info '[4/7] 配置 HOME、Podman graphroot/runroot、XDG_RUNTIME_DIR 与 cgroup v2 委派…'
chown "$sandbox_user:$sandbox_user" "$runtime_root"
chmod 0700 "$runtime_root"
for subdir in home graphroot xdg-data xdg-config tmp xdg-config/containers; do
  install -d -o "$sandbox_user" -g "$sandbox_user" -m 0700 "$runtime_root/$subdir"
done

xdg_runtime_dir="/run/user/$sb_uid"
podman_runroot="$xdg_runtime_dir/stardust-podman-runroot"

cat > "$runtime_root/xdg-config/containers/storage.conf" <<EOF
[storage]
driver = "overlay"
runroot = "$podman_runroot"
graphroot = "$runtime_root/graphroot"
EOF
chown "$sandbox_user:$sandbox_user" "$runtime_root/xdg-config/containers/storage.conf"
chmod 0600 "$runtime_root/xdg-config/containers/storage.conf"

# Narrow per-user systemd cgroup v2 delegation (does NOT modify stardust.service Delegate=no!)
install -d -o root -g root -m 0755 "$systemd_dir/user@${sb_uid}.service.d"
cat > "$systemd_dir/user@${sb_uid}.service.d/stardust-sandbox-delegate.conf" <<'EOF'
[Service]
Delegate=cpu cpuset io memory pids
EOF

systemctl daemon-reload
loginctl enable-linger "$sandbox_user"
systemctl start "user@${sb_uid}.service" || info "提示：user@${sb_uid}.service 启动受限，Worker 将自动评估 cgroup 状态。"

info '[5/7] 配置受控 Unix Socket 鉴权凭据…'
install -d -o root -g "$ipc_group" -m 0750 "$etc_dir"
if [[ ! -f $token_file ]]; then
  (
    umask 0027
    python3 -c 'import secrets; print(secrets.token_hex(32))' > "$token_file"
  )
fi
chown root:"$ipc_group" "$token_file"
chmod 0640 "$token_file"

info '[6/7] 部署 stardust-sandbox-worker 服务与生命周期停机收敛规则…'
requires_mount_line=""
if command -v mountpoint >/dev/null && mountpoint -q "$runtime_root"; then
  requires_mount_line="RequiresMountsFor=$runtime_root"
fi

idle_arg=""
if $socket_activation; then
  idle_arg=" --idle-exit-ms 300000"
  cat > "$systemd_dir/$worker_socket" <<EOF
[Unit]
Description=Stardust Sandbox Runtime Worker Unix Socket
PartOf=stardust.service
After=stardust.service

[Socket]
ListenStream=$socket_path
DirectoryMode=0750
SocketMode=0660
SocketUser=$sandbox_user
SocketGroup=$ipc_group
RemoveOnStop=yes

[Install]
WantedBy=sockets.target
EOF

  # Ensure active containers are ALWAYS stopped when stardust.service stops (update/rollback/backup/restore),
  # even if the socket-activated Worker process had already idle-exited!
  cat > "$systemd_dir/$stop_guard_service" <<EOF
[Unit]
Description=Stop Active Stardust Sandbox Containers When Core Stops
PartOf=stardust.service
After=network.target user@${sb_uid}.service stardust.service
$requires_mount_line

[Service]
Type=oneshot
RemainAfterExit=yes
User=$sandbox_user
Group=$ipc_group
WorkingDirectory=$stardust_root/current
Environment=HOME=$runtime_root/home
Environment=XDG_RUNTIME_DIR=$xdg_runtime_dir
Environment=DBUS_SESSION_BUS_ADDRESS=unix:path=$xdg_runtime_dir/bus
Environment=STARDUST_SANDBOX_RUNTIME_ROOT=$runtime_root
Environment=STARDUST_SANDBOX_RUNROOT=$podman_runroot
Environment=STARDUST_SANDBOX_FORBIDDEN_CORE_ROOT=$stardust_root/shared
CapabilityBoundingSet=CAP_SETUID CAP_SETGID
NoNewPrivileges=no
ExecStart=/bin/true
ExecStop=$node_bin --experimental-sqlite $stardust_root/current/apps/server/dist/sandbox-worker.js --stop-active-containers
TimeoutStopSec=30s

[Install]
WantedBy=multi-user.target
EOF
else
  systemctl disable --now "$stop_guard_service" >/dev/null 2>&1 || true
  systemctl disable --now "$worker_socket" >/dev/null 2>&1 || true
  rm -f -- "$systemd_dir/$stop_guard_service" "$systemd_dir/$worker_socket"
fi

# Ordering note: `PartOf=stardust.service` + `After=stardust.service` guarantees that whenever
# `systemctl stop stardust.service` runs (Core stop, WebUI update, rollback, backup, or restore),
# systemd stops `stardust-sandbox-worker.service` (and runs ExecStop to stop all running/frozen
# sandbox containers, releasing all Storage bind mounts) FIRST before `systemctl stop` returns!
cat > "$systemd_dir/$worker_service" <<EOF
[Unit]
Description=Stardust Sandbox Runtime Worker (Rootless Podman Bridge)
After=network.target user@${sb_uid}.service stardust.service
Wants=user@${sb_uid}.service
PartOf=stardust.service
$requires_mount_line

[Service]
Type=simple
User=$sandbox_user
Group=$ipc_group
SupplementaryGroups=$ipc_group
WorkingDirectory=$stardust_root/current
RuntimeDirectory=stardust-sandbox
RuntimeDirectoryMode=0750
UMask=0007
Environment=HOME=$runtime_root/home
Environment=XDG_RUNTIME_DIR=$xdg_runtime_dir
Environment=DBUS_SESSION_BUS_ADDRESS=unix:path=$xdg_runtime_dir/bus
Environment=STARDUST_SANDBOX_SOCKET=$socket_path
Environment=STARDUST_SANDBOX_TOKEN_FILE=$token_file
Environment=STARDUST_SANDBOX_RUNTIME_ROOT=$runtime_root
Environment=STARDUST_SANDBOX_RUNROOT=$podman_runroot
Environment=STARDUST_SANDBOX_MOUNT_PARENT=$stardust_root/shared/storage
Environment=STARDUST_SANDBOX_FORBIDDEN_CORE_ROOT=$stardust_root/shared
CapabilityBoundingSet=CAP_SETUID CAP_SETGID
NoNewPrivileges=no
PrivateTmp=yes
Delegate=cpu memory pids
KillMode=process
TimeoutStopSec=30s
Restart=on-failure
RestartSec=2s
ExecStart=$node_bin --experimental-sqlite $stardust_root/current/apps/server/dist/sandbox-worker.js${idle_arg}
ExecStop=$node_bin --experimental-sqlite $stardust_root/current/apps/server/dist/sandbox-worker.js --stop-active-containers

[Install]
WantedBy=multi-user.target
EOF

# Core drop-in: preserves User=stardust, Group=stardust, Delegate=no,
# CapabilityBoundingSet=CAP_NET_BIND_SERVICE, KillMode=control-group, and empty EnvironmentFiles!
install -d -o root -g root -m 0755 "$core_dropin_dir"
if $socket_activation; then
  wants_units="$worker_socket $stop_guard_service"
else
  wants_units="$worker_service"
fi

cat > "$core_dropin_file" <<EOF
[Unit]
Wants=$wants_units

[Service]
SupplementaryGroups=$ipc_group
Environment=STARDUST_SANDBOX_SOCKET=$socket_path
Environment=STARDUST_SANDBOX_TOKEN_FILE=$token_file
Environment=STARDUST_SANDBOX_USER=$sandbox_user
Environment=STARDUST_SANDBOX_UID=$sb_uid
EOF

systemctl daemon-reload
if $socket_activation; then
  systemctl enable --now "$worker_socket" "$stop_guard_service"
else
  systemctl enable --now "$worker_service"
fi

if systemctl is-active --quiet stardust.service; then
  info '正在平滑重启 stardust.service 以加载 Worker Socket 配置并同步已授权目录 ACL…'
  systemctl restart stardust.service
fi

if $build_base_image; then
  run_build_base_image
fi

info '[7/7] 部署完成，当前运行状态如下：'
show_status
