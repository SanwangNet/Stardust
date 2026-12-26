#!/usr/bin/env bash
# Stardust Sandbox S1.1 / S1.2 — Controlled Linux Runtime Deployment & Maintenance Script
#
# Purpose:
#   Executed by a Linux host administrator or by Stardust's root-privileged
#   `stardust-lifecycle.service` (strictly from the verified active release at
#   `/opt/stardust/releases/<sha>/apps/server/dist/sandbox/scripts/install-linux-runtime.sh`)
#   to preflight, provision, repair, build base image, live-verify (Scenarios A–H), or
#   uninstall the isolated `stardust-sandbox` account, Runtime storage volume,
#   Rootless Podman environment, controlled Unix Socket IPC credentials, and
#   `stardust-sandbox-worker` systemd units — WITHOUT modifying `stardust.service`'s
#   `Delegate=no` or `CapabilityBoundingSet=CAP_NET_BIND_SERVICE`, WITHOUT disabling
#   AppArmor/seccomp, and WITHOUT granting Core root or sudo.
#
# Note:
#   This script is NEVER invoked automatically by `scripts/install.sh`.

set -Eeuo pipefail
original_path=${PATH:-}
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

action=${1:-}
if [[ -n $action ]]; then
  shift
fi

stardust_root=/opt/stardust
runtime_root=/var/lib/stardust-sandbox
storage_mode=""
disk_limit_gb=0
install_packages=false
socket_activation=""
build_base_image=false
run_self_check=false
run_worker_unit_check=false
install_report=false
purge_data=false
internal_test_producer=""
internal_test_sb_uid=""

sandbox_user=stardust-sandbox
ipc_group=stardust-sandbox-ipc
core_user=stardust
etc_dir=/etc/stardust-sandbox
token_file=$etc_dir/ipc.token
deployment_meta_file=$etc_dir/deployment.json
socket_dir=/run/stardust-sandbox
socket_path=$socket_dir/worker.sock
tmpfiles_conf=/etc/tmpfiles.d/stardust-sandbox.conf
systemd_dir=/etc/systemd/system
systemd_user_dir=/etc/systemd/user
worker_service=stardust-sandbox-worker.service
worker_socket=stardust-sandbox-worker.socket
stop_guard_service=stardust-sandbox-stop-guard.service
core_dropin_dir=$systemd_dir/stardust.service.d
core_dropin_file=$core_dropin_dir/sandbox.conf

as_sandbox_user_systemctl() {
  local sb_uid
  sb_uid=$(id -u "$sandbox_user") || return 1
  runuser -u "$sandbox_user" -- env \
    XDG_RUNTIME_DIR="/run/user/$sb_uid" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$sb_uid/bus" \
    systemctl --user "$@"
}

emit_stage() {
  printf '@@STARDUST_STAGE:%s@@\n' "$1"
}

fail_code() {
  local code=$1
  shift
  printf '@@STARDUST_ERROR:%s@@ %s\n' "$code" "$*" >&2
  printf '[Stardust Sandbox Runtime] 错误 [%s]：%s\n' "$code" "$*" >&2
  exit 1
}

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
  sudo bash install-linux-runtime.sh preflight   [--stardust-root <dir>] [--runtime-root <dir>]
  sudo bash install-linux-runtime.sh install     [选项]
  sudo bash install-linux-runtime.sh repair      [--stardust-root <dir>] [--runtime-root <dir>] [--install-packages] [--socket-activation|--resident-worker]
  sudo bash install-linux-runtime.sh status      [--stardust-root <dir>] [--runtime-root <dir>]
  sudo bash install-linux-runtime.sh build-image [--stardust-root <dir>] [--runtime-root <dir>]
  sudo bash install-linux-runtime.sh self-check  [--stardust-root <dir>] [--runtime-root <dir>] [--install-report]
  sudo bash install-linux-runtime.sh uninstall   [--stardust-root <dir>] [--runtime-root <dir>] [--purge-data]

install 选项：
  --stardust-root <dir>     Stardust 安装根目录（默认：/opt/stardust）
  --runtime-root <dir>      独立 Sandbox Runtime 数据根目录（默认：/var/lib/stardust-sandbox）
  --storage-mode <mode>     存储模式：existing_mount | loopback_image | system_disk
  --disk-limit-gb <N>       物理预分配（fallocate + nodiscard，非稀疏文件）N GiB 独立 ext4 卷并挂载至 --runtime-root
  --install-packages        自动通过 apt-get 安装缺失的 podman / uidmap / acl / fuse-overlayfs / passt 等依赖
  --socket-activation       启用 systemd Socket Activation 按需拉起与空闲自动退出（300 秒）
  --resident-worker         启用常驻 stardust-sandbox-worker.service 模式
  --build-base-image        在安装完成后以 stardust-sandbox 账户构建官方基础镜像
  --run-self-check          在基础镜像构建完成后自动执行 A–H 实机自检并写入验证报告
  --run-worker-unit-check   通过已安装的专用用户级 Worker 单元验收 create/exec/freeze/wake/restart/destroy

self-check 选项：
  --install-report          将结构化实机验证结果（含运行环境身份摘要）以 0600 权限写入 shared/data/sandbox-verification-report.json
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
    --storage-mode)
      shift
      (($#)) || fail '--storage-mode 需要模式参数（existing_mount | loopback_image | system_disk）。'
      [[ $1 == existing_mount || $1 == loopback_image || $1 == system_disk ]] || fail_code INVALID_STORAGE_MODE "不支持的存储模式：$1"
      storage_mode=$1
      ;;
    --disk-limit-gb)
      shift
      (($#)) || fail '--disk-limit-gb 需要正整数（GiB）。'
      [[ $1 =~ ^[0-9]+$ ]] && ((10#$1 >= 2 && 10#$1 <= 4096)) || fail_code INVALID_LOOPBACK_SIZE '--disk-limit-gb 需在 2–4096 GiB 之间。'
      disk_limit_gb=$((10#$1))
      ;;
    --install-packages)
      install_packages=true
      ;;
    --socket-activation)
      socket_activation=true
      ;;
    --resident-worker)
      socket_activation=false
      ;;
    --build-base-image)
      build_base_image=true
      ;;
    --run-self-check)
      run_self_check=true
      ;;
    --run-worker-unit-check)
      run_worker_unit_check=true
      ;;
    --install-report)
      install_report=true
      ;;
    --purge-data)
      purge_data=true
      ;;
    --producer-script)
      [[ ${STARDUST_SANDBOX_INTERNAL_TEST:-} == 1 ]] || fail "未知参数：$1（使用 --help 查看用法）"
      shift
      (($#)) || fail '--producer-script 需要脚本路径参数。'
      internal_test_producer=$1
      ;;
    --expected-sb-uid)
      [[ ${STARDUST_SANDBOX_INTERNAL_TEST:-} == 1 ]] || fail "未知参数：$1（使用 --help 查看用法）"
      shift
      (($#)) || fail '--expected-sb-uid 需要 UID 参数。'
      internal_test_sb_uid=$1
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

is_internal_report_handoff_test=false
if [[ ${STARDUST_SANDBOX_INTERNAL_TEST:-} == 1 && $action == __test-report-handoff ]]; then
  is_internal_report_handoff_test=true
fi

[[ $is_internal_report_handoff_test == true || $action == preflight || $action == install || $action == repair || $action == status || $action == build-image || $action == self-check || $action == uninstall ]] || usage
[[ $(uname -s) == Linux ]] || fail_code UNSUPPORTED_PLATFORM 'Sandbox Runtime 仅支持在 Linux 宿主机上部署。'
if [[ $is_internal_report_handoff_test != true ]]; then
  [[ $(id -u) == 0 ]] || fail_code ROOT_REQUIRED '请以 root（sudo）执行此管理脚本。'
fi

[[ $stardust_root =~ ^/[a-zA-Z0-9_./-]+$ ]] || fail_code INVALID_PATH "不安全的 --stardust-root 路径：$stardust_root"
[[ $runtime_root =~ ^/[a-zA-Z0-9_./-]+$ ]] || fail_code INVALID_PATH "不安全的 --runtime-root 路径：$runtime_root"
stardust_root=${stardust_root%/}
runtime_root=${runtime_root%/}
[[ -n $stardust_root && -n $runtime_root ]] || fail_code INVALID_PATH '根目录路径无效。'

# Forbid placing runtime_root inside stardust_root (protects Lifecycle backups!)
python3 - "$stardust_root" "$runtime_root" <<'PYPATH' || fail_code INVALID_PATH '--runtime-root 不得位于 --stardust-root 内部或与其重叠，以免污染 Stardust 备份归档。'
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

active_temp_dirs=()
cleanup_active_temp_dirs() {
  local d
  if ((${#active_temp_dirs[@]} > 0)); then
    for d in "${active_temp_dirs[@]}"; do
      if [[ -n $d && ( -e $d || -L $d ) ]]; then
        rm -rf -- "$d" 2>/dev/null || true
      fi
    done
  fi
}
remove_active_temp_dir() {
  local target=$1
  local kept=()
  local d
  if [[ -n $target && ( -e $target || -L $target ) ]]; then
    rm -rf -- "$target" || return $?
  fi
  if ((${#active_temp_dirs[@]} > 0)); then
    for d in "${active_temp_dirs[@]}"; do
      if [[ -n $d && $d != "$target" ]]; then
        kept+=("$d")
      fi
    done
  fi
  if ((${#kept[@]} > 0)); then
    active_temp_dirs=("${kept[@]}")
  else
    active_temp_dirs=()
  fi
  return 0
}
trap cleanup_active_temp_dirs EXIT INT TERM

resolve_private_handoff_parent() {
  local candidate="${STARDUST_SANDBOX_HANDOFF_PARENT:-/run}"
  candidate=${candidate%/}
  [[ -n $candidate ]] || fail_code REPORT_HANDOFF_UNSAFE '临时交接父目录路径为空。'
  if ! python3 - "$candidate" "$is_internal_report_handoff_test" <<'PYHANDOFFPARENT'
import os, stat, sys

cand, is_test_s = sys.argv[1], sys.argv[2]
is_test = is_test_s == "true"
if not os.path.isabs(cand):
    sys.exit(1)
try:
    st = os.lstat(cand)
except OSError:
    sys.exit(1)
if not stat.S_ISDIR(st.st_mode):
    sys.exit(1)
if not is_test:
    # Production handoff parent (/run) must be root-owned, non-sticky, and never group/world-writable.
    if st.st_uid != 0:
        sys.exit(1)
    if (st.st_mode & 0o022) != 0 or (st.st_mode & stat.S_ISVTX) != 0:
        sys.exit(1)
PYHANDOFFPARENT
  then
    fail_code REPORT_HANDOFF_UNSAFE "受控临时交接父目录无效、存在符号链接或权限不安全：$candidate"
  fi
  printf '%s\n' "$candidate"
}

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
    if [[ -f $cand && ! -L $cand ]]; then
      printf '%s\n' "$cand"
      return 0
    fi
  done
  return 1
}

is_dedicated_mountpoint() {
  python3 - "$stardust_root/shared" "$runtime_root" <<'PYMP'
import os, sys
core_shared, rt_path = os.path.abspath(sys.argv[1]), os.path.abspath(sys.argv[2])
if not os.path.isdir(rt_path) or os.path.islink(rt_path):
    sys.exit(1)
root_st = os.lstat("/")
rt_st = os.lstat(rt_path)
if rt_st.st_dev == root_st.st_dev:
    sys.exit(1)
if os.path.exists(core_shared) and rt_st.st_dev == os.lstat(core_shared).st_dev:
    sys.exit(1)
exact_mp = False
try:
    with open("/proc/self/mountinfo", "r", encoding="utf-8") as fh:
        for line in fh:
            if " - " not in line:
                continue
            left = line.split(" - ", 1)[0].strip().split()
            if len(left) > 4 and left[4].replace("\\040", " ") == rt_path:
                exact_mp = True
                break
except OSError:
    pass
sys.exit(0 if exact_mp else 1)
PYMP
}

is_loopback_mount_at_runtime() {
  python3 - "$runtime_root" <<'PYLOOPMP'
import os, re, sys
rt_path = os.path.abspath(sys.argv[1])
try:
    with open("/proc/self/mountinfo", "r", encoding="utf-8") as fh:
        for line in fh:
            if " - " not in line:
                continue
            left, right = line.split(" - ", 1)
            lp = left.strip().split()
            rp = right.strip().split()
            if len(lp) > 4 and len(rp) > 1 and lp[4].replace("\\040", " ") == rt_path:
                if re.match(r"^/dev/loop\d+$", rp[1]):
                    sys.exit(0)
except OSError:
    pass
sys.exit(1)
PYLOOPMP
}

check_loop_device_capability() {
  # Linux kernel forbids mounting ext4 loop devices inside non-init user namespaces (e.g. unprivileged LXC)!
  python3 - <<'PYLOOPCAP'
import os, stat, sys
try:
    with open("/proc/self/uid_map", "r", encoding="utf-8") as fh:
        for raw in fh:
            parts = raw.strip().split()
            if len(parts) == 3 and all(p.isdigit() for p in parts):
                ns_s, host_s, cnt = int(parts[0]), int(parts[1]), int(parts[2])
                if ns_s <= 0 < ns_s + cnt and host_s != 0:
                    sys.exit(2)
except OSError:
    sys.exit(3)
try:
    st = os.lstat("/dev/loop-control")
    if not stat.S_ISCHR(st.st_mode):
        sys.exit(4)
except OSError:
    sys.exit(4)
sys.exit(0)
PYLOOPCAP
}

# Verify or allocate a 65536 subordinate ID range strictly inside /proc/self/{uid_map,gid_map}
evaluate_or_apply_subid() {
  local subfile=$1
  local mapfile=$2
  local mode=$3 # "check" or "apply"
  local cur_uid=${4:-}
  python3 - "$subfile" "$mapfile" "$mode" "$sandbox_user" "$cur_uid" <<'PYSUB'
import os, sys, tempfile

subfile, mapfile, mode, username, uid_str = sys.argv[1:6]
size = 65536

mapped = []
try:
    with open(mapfile, "r", encoding="utf-8") as fh:
        for raw in fh:
            parts = raw.strip().split()
            if len(parts) == 3 and all(p.isdigit() for p in parts):
                ns_s, _, cnt = int(parts[0]), int(parts[1]), int(parts[2])
                if cnt > 0:
                    mapped.append((ns_s, ns_s + cnt - 1))
except OSError as exc:
    print(f"ERROR:MAP_UNAVAILABLE:无法读取 {mapfile}: {exc}", file=sys.stderr)
    sys.exit(1)

if not mapped:
    print(f"ERROR:MAP_UNAVAILABLE:{mapfile} 为空", file=sys.stderr)
    sys.exit(1)

mapped.sort()
merged = []
for s, e in mapped:
    if merged and s <= merged[-1][1] + 1:
        merged[-1] = (merged[-1][0], max(merged[-1][1], e))
    else:
        merged.append((s, e))

def inside_mapped(s, e):
    return any(ms <= s and e <= me for ms, me in merged)

acct_check = int(uid_str) if uid_str.isdigit() else 999
if not inside_mapped(acct_check, acct_check):
    print(f"ERROR:LXC_SUBID_UNMAPPED:系统账户 ID ({acct_check}) 未包含在当前命名空间映射 {merged} 内", file=sys.stderr)
    sys.exit(1)

raw_lines = []
own_ranges = []
other_ranges = []
if os.path.exists(subfile):
    with open(subfile, "r", encoding="utf-8") as fh:
        raw_lines = fh.readlines()
    for line in raw_lines:
        s_line = line.strip()
        if not s_line or s_line.startswith("#"):
            continue
        parts = s_line.split(":")
        if len(parts) >= 3 and parts[1].isdigit() and parts[2].isdigit():
            owner, st, cnt = parts[0].strip(), int(parts[1]), int(parts[2])
            if cnt <= 0:
                continue
            rng = (st, st + cnt - 1)
            if owner == username or (uid_str and owner == uid_str):
                own_ranges.append(rng)
            else:
                other_ranges.append(rng)

other_ranges.sort()

def conflicts_other(s, e):
    return any(os_ <= e and oe >= s for os_, oe in other_ranges)

for st, en in own_ranges:
    if st >= 65536 and (en - st + 1) >= size and inside_mapped(st, st + size - 1) and not conflicts_other(st, st + size - 1):
        print(f"{st}-{st + size - 1}")
        sys.exit(0)

def find_candidate(min_start):
    for ms, me in merged:
        cand = max(ms, min_start)
        while cand + size - 1 <= me:
            cend = cand + size - 1
            hit = None
            for os_, oe in other_ranges:
                if os_ <= cend and oe >= cand:
                    hit = (os_, oe)
                    break
            if hit is None:
                return cand
            cand = hit[1] + 1
    return None

cand_start = find_candidate(100000)
if cand_start is None:
    cand_start = find_candidate(65536)

if cand_start is None:
    max_end = max(me for _, me in merged)
    code = "SUBID_RANGE_CONFLICT" if (max_end >= 165535 and other_ranges) else "LXC_SUBID_UNMAPPED"
    print(
        f"ERROR:{code}:当前命名空间有效映射为 {merged}，无法为 {username} 分配完整落在该映射内的 {size} 个连续从属 ID（已占用范围：{other_ranges}）。若在非特权 LXC 中运行，请在外层宿主机扩展 lxc.idmap（例如映射 100000..165535），无需开启特权 LXC。",
        file=sys.stderr,
    )
    sys.exit(1)

cand_end = cand_start + size - 1
if mode == "apply":
    kept = []
    for line in raw_lines:
        s_line = line.strip()
        if s_line and not s_line.startswith("#"):
            owner = s_line.split(":", 1)[0].strip()
            if owner == username or (uid_str and owner == uid_str):
                continue
        kept.append(line if line.endswith("\n") else line + "\n")
    kept.append(f"{username}:{cand_start}:{size}\n")
    dname = os.path.dirname(os.path.abspath(subfile))
    fd, tmp_path = tempfile.mkstemp(prefix=".stardust-subid-", dir=dname)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as out:
            out.writelines(kept)
            out.flush()
            os.fsync(out.fileno())
        os.chmod(tmp_path, 0o644)
        os.replace(tmp_path, subfile)
    finally:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)

print(f"{cand_start}-{cand_end}")
PYSUB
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
    print(f"是（独立块设备/挂载卷 {best_src or rt_st.st_dev}，不影响 Core 分区）")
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
  printf 'Worker Socket 服务:   %s\n' "$(as_sandbox_user_systemctl is-active "$worker_socket" 2>/dev/null || printf 'inactive')"
  printf 'Worker 进程服务:      %s\n' "$(as_sandbox_user_systemctl is-active "$worker_service" 2>/dev/null || printf 'inactive')"
  printf 'Core 服务状态:        %s (Delegate=%s, CapBnd=%s)\n' \
    "$(systemctl is-active stardust.service 2>/dev/null || printf 'inactive')" \
    "$(systemctl show stardust.service --property=Delegate --value 2>/dev/null || printf 'n/a')" \
    "$(systemctl show stardust.service --property=CapabilityBoundingSet --value 2>/dev/null || printf 'n/a')"
  printf 'Socket 父目录:        %s (%s)\n' "$socket_dir" "$( [[ -d $socket_dir ]] && stat -c '%a %U:%G' "$socket_dir" || printf '不存在' )"
  printf 'Unix Socket 路径:     %s (%s)\n' "$socket_path" "$( [[ -S $socket_path ]] && stat -c '%a %U:%G' "$socket_path" || printf '不存在' )"
}

# Fixed-unit-only systemd & journal diagnostic collector (NEVER accepts dynamic unit names or arbitrary commands,
# NEVER reads Core files/env, redacts tokens/credentials, and enforces strict line/byte caps).
summarize_sandbox_worker_unit_state() {
  local svc sock guard
  svc=$(as_sandbox_user_systemctl show "$worker_service" --property=ActiveState,SubState,Result,ExecMainCode,ExecMainStatus 2>/dev/null | tr '\n' ' ' || printf 'unavailable')
  sock=$(as_sandbox_user_systemctl show "$worker_socket" --property=ActiveState,SubState,Result 2>/dev/null | tr '\n' ' ' || printf 'unavailable')
  guard=$(systemctl show "$stop_guard_service" --property=ActiveState,SubState,Result 2>/dev/null | tr '\n' ' ' || printf 'unavailable')
  printf '[user worker.service=%s; user worker.socket=%s; system stop-guard=%s]' "$svc" "$sock" "$guard"
}

dump_sandbox_worker_systemd_diagnostics() {
  python3 - "$token_file" "$socket_dir" "$socket_path" <<'PYWORKERDIAG' >&2 || true
import os, re, shutil, stat, subprocess, sys
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
try:
    import pwd, grp
except ImportError:
    pwd = None
    grp = None

tok_path = sys.argv[1] if len(sys.argv) > 1 else ""
sock_dir = sys.argv[2] if len(sys.argv) > 2 else "/run/stardust-sandbox"
sock_file = sys.argv[3] if len(sys.argv) > 3 else "/run/stardust-sandbox/worker.sock"

# Hardcoded fixed Sandbox systemd units ONLY — zero external input accepted
FIXED_SERVICE = "stardust-sandbox-worker.service"
FIXED_SOCKET = "stardust-sandbox-worker.socket"
FIXED_GUARD = "stardust-sandbox-stop-guard.service"
SYSTEMCTL_BIN = shutil.which("systemctl") or "systemctl"
RUNUSER_BIN = shutil.which("runuser") or "/usr/sbin/runuser"
JOURNALCTL_BIN = shutil.which("journalctl") or "journalctl"

secrets = []
if tok_path and os.path.isfile(tok_path) and not os.path.islink(tok_path):
    try:
        tok = open(tok_path, "r", encoding="utf-8", errors="ignore").read().strip()
        if len(tok) >= 12:
            secrets.append(tok)
    except OSError:
        pass

def redact(raw: str) -> str:
    t = (raw or "").replace("\r\n", "\n").replace("\r", "\n")
    t = re.sub(r"\x1b\[[0-9;]*[A-Za-z]", "", t)
    t = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", t)
    for sec in secrets:
        t = t.replace(sec, "[REDACTED_SECRET]")
    t = re.sub(r"\bsk-[A-Za-z0-9_-]{12,}\b", "[REDACTED_API_KEY]", t)
    t = re.sub(r"\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b", "[REDACTED_API_KEY]", t)
    t = re.sub(r"\b(?:Bearer|Basic|QQBot)\s+[A-Za-z0-9._~+/=-]{8,}", "[REDACTED_AUTH]", t, flags=re.I)
    t = re.sub(r"\b(https?://)([^/\s:@]+):([^/\s@]+)@", r"\1[REDACTED_USER]:[REDACTED_CREDENTIAL]@", t, flags=re.I)
    t = re.sub(
        r'("(?:authToken|ipcToken|apiKey|api_key|secret|password|token|accessToken|refreshToken)"\s*:\s*)"[^"]*"',
        r'\1"[REDACTED]"',
        t,
        flags=re.I,
    )
    t = re.sub(
        r"\b([A-Za-z0-9_]*(?:TOKEN|API_KEY|APIKEY|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|AUTH)[A-Za-z0-9_]*)\s*([=:])\s*([^\s\"'`]+|\"[^\"]*\"|'[^']*')",
        r"\1\2[REDACTED]",
        t,
        flags=re.I,
    )
    t = re.sub(r"(?<!sha256:)(?<!releases/)\b[a-fA-F0-9]{64}\b", "[REDACTED_IPC_TOKEN]", t)
    return t

def query_unit(unit: str) -> dict:
    props = "ActiveState,SubState,Result,ExecMainCode,ExecMainStatus,NRestarts"
    try:
        res = subprocess.run(
            [SYSTEMCTL_BIN, "show", unit, f"--property={props}"],
            capture_output=True,
            text=True,
            timeout=4,
            check=False,
        )
        data = {}
        for ln in (res.stdout or "").splitlines():
            if "=" in ln:
                k, v = ln.split("=", 1)
                data[k.strip()] = redact(v.strip())
        return data
    except Exception as exc:
        return {"ActiveState": f"query-error({redact(str(exc))[:60]})"}

def query_user_unit(unit: str) -> dict:
    try:
        uid = str(pwd.getpwnam("stardust-sandbox").pw_uid) if pwd else ""
        runtime_dir = f"/run/user/{uid}"
        res = subprocess.run(
            [RUNUSER_BIN, "-u", "stardust-sandbox", "--", "env",
             f"XDG_RUNTIME_DIR={runtime_dir}", f"DBUS_SESSION_BUS_ADDRESS=unix:path={runtime_dir}/bus",
             SYSTEMCTL_BIN, "--user", "show", unit,
             "--property=ActiveState,SubState,Result,ExecMainCode,ExecMainStatus,NRestarts"],
            capture_output=True, text=True, timeout=4, check=False,
        )
        data = {}
        for ln in (res.stdout or "").splitlines():
            if "=" in ln:
                k, v = ln.split("=", 1)
                data[k.strip()] = redact(v.strip())
        return data
    except Exception as exc:
        return {"ActiveState": f"query-error({redact(str(exc))[:60]})"}

def stat_summary(p: str) -> str:
    try:
        st = os.lstat(p)
        mode_oct = oct(stat.S_IMODE(st.st_mode))[2:].zfill(4)
        kind = "sock" if stat.S_ISSOCK(st.st_mode) else ("dir" if stat.S_ISDIR(st.st_mode) else ("lnk" if stat.S_ISLNK(st.st_mode) else "other"))
        try:
            u = pwd.getpwuid(st.st_uid).pw_name if pwd else str(st.st_uid)
        except KeyError:
            u = str(st.st_uid)
        try:
            g = grp.getgrgid(st.st_gid).gr_name if grp else str(st.st_gid)
        except KeyError:
            g = str(st.st_gid)
        return f"{kind} {mode_oct} {u}:{g}"
    except FileNotFoundError:
        return "不存在"
    except OSError as exc:
        return f"stat失败({exc.errno})"

svc = query_user_unit(FIXED_SERVICE)
sock = query_user_unit(FIXED_SOCKET)
guard = query_unit(FIXED_GUARD)

lines = [
    "--- [Stardust Sandbox Worker 受控 systemd 诊断摘要] ---",
    f"Worker service 状态 ({FIXED_SERVICE}): ActiveState={svc.get('ActiveState','n/a')} SubState={svc.get('SubState','n/a')} Result={svc.get('Result','n/a')} ExecMainCode={svc.get('ExecMainCode','n/a')} ExecMainStatus={svc.get('ExecMainStatus','n/a')} NRestarts={svc.get('NRestarts','n/a')}",
    f"Worker socket 状态 ({FIXED_SOCKET}): ActiveState={sock.get('ActiveState','n/a')} SubState={sock.get('SubState','n/a')} Result={sock.get('Result','n/a')}",
    f"Stop guard 状态 ({FIXED_GUARD}): ActiveState={guard.get('ActiveState','n/a')} Result={guard.get('Result','n/a')}",
    f"IPC 路径元数据: {sock_dir}=[{stat_summary(sock_dir)}], {sock_file}=[{stat_summary(sock_file)}]",
]

try:
    uid = str(pwd.getpwnam("stardust-sandbox").pw_uid) if pwd else ""
    runtime_dir = f"/run/user/{uid}"
    jres = subprocess.run(
        [
            RUNUSER_BIN,
            "-u",
            "stardust-sandbox",
            "--",
            "env",
            f"XDG_RUNTIME_DIR={runtime_dir}",
            f"DBUS_SESSION_BUS_ADDRESS=unix:path={runtime_dir}/bus",
            JOURNALCTL_BIN,
            "--user-unit",
            FIXED_SERVICE,
            "--no-pager",
            "-n",
            "25",
            "-o",
            "short-iso",
        ],
        capture_output=True,
        text=True,
        timeout=5,
        check=False,
    )
    jlines = [redact(x.strip()) for x in (jres.stdout or "").splitlines() if x.strip()]
    if jlines:
        lines.append("最近 Sandbox Worker / Socket systemd journal 日志（最多 25 行，已脱敏）：")
        for jl in jlines[-25:]:
            lines.append("  " + (jl[:280] + "…" if len(jl) > 280 else jl))
    else:
        lines.append("最近 Sandbox Worker / Socket systemd journal 日志：无记录或当前环境未启用持久化 journal。")
except Exception as exc:
    lines.append(f"最近 Sandbox Worker / Socket systemd journal 日志：无法读取（{redact(str(exc))[:80]}）。")

lines.append("--- [诊断摘要结束] ---")
output = "\n".join(lines[:36])
if len(output.encode("utf-8")) > 6144:
    output = output.encode("utf-8")[:6000].decode("utf-8", errors="ignore") + "\n...[诊断输出已按安全上限截断]..."
print(output)
PYWORKERDIAG
}

reset_failed_sandbox_units_safely() {
  # Drain legacy system-manager units, then the delegated user-manager units.
  local active_st main_pid fixed_unit
  if [[ -e $systemd_dir/$worker_socket ]]; then
    systemctl stop "$worker_socket" || fail_code WORKER_START_FAILED '无法停止遗留系统级 Worker Socket。'
  fi
  if [[ -e $systemd_dir/$worker_service ]]; then
    active_st=$(systemctl show "$worker_service" --property=ActiveState --value 2>/dev/null) || fail_code WORKER_START_FAILED '无法查询遗留系统级 Worker 状态。'
    if [[ $active_st == active || $active_st == activating || $active_st == reloading ]]; then
      systemctl stop "$worker_service" >/dev/null 2>&1 || fail_code WORKER_START_FAILED '无法停止遗留系统级 Worker。'
    fi
    for _ in {1..10}; do
      main_pid=$(systemctl show "$worker_service" --property=MainPID --value 2>/dev/null) || fail_code WORKER_START_FAILED '无法查询遗留系统级 Worker PID。'
      active_st=$(systemctl show "$worker_service" --property=ActiveState --value 2>/dev/null) || fail_code WORKER_START_FAILED '无法查询遗留系统级 Worker 状态。'
      if [[ ($main_pid == 0 || -z $main_pid) && ($active_st == inactive || $active_st == failed) ]]; then
        break
      fi
      sleep 0.3
    done
    main_pid=$(systemctl show "$worker_service" --property=MainPID --value 2>/dev/null) || fail_code WORKER_START_FAILED '无法查询遗留系统级 Worker PID。'
    active_st=$(systemctl show "$worker_service" --property=ActiveState --value 2>/dev/null) || fail_code WORKER_START_FAILED '无法查询遗留系统级 Worker 状态。'
    if [[ $main_pid != 0 && -n $main_pid ]] || [[ $active_st == active || $active_st == activating || $active_st == deactivating ]]; then
      dump_sandbox_worker_systemd_diagnostics
      fail_code WORKER_START_FAILED "旧的 $worker_service 实例尚未完全停止（ActiveState=$active_st, MainPID=$main_pid），已中止恢复操作。"
    fi
  fi
  if [[ -e $systemd_dir/$stop_guard_service ]]; then
    systemctl stop "$stop_guard_service" || fail_code WORKER_START_FAILED '无法停止系统级 Worker 生命周期协调单元。'
  fi
  if getent passwd "$sandbox_user" >/dev/null; then
    local user_bus="/run/user/$(id -u "$sandbox_user")/bus"
    [[ -S $user_bus ]] || fail_code WORKER_START_FAILED "专用账户 user@$(id -u "$sandbox_user").service 的 D-Bus 不可用，无法确认旧 Worker 已停止。"
    if ! as_sandbox_user_systemctl stop "$worker_socket" "$worker_service" >/dev/null 2>&1; then
      dump_sandbox_worker_systemd_diagnostics
      fail_code WORKER_START_FAILED '无法停止专用用户管理器中的旧 Worker 与 Socket。'
    fi
    for _ in {1..20}; do
      active_st=$(as_sandbox_user_systemctl show "$worker_service" --property=ActiveState --value 2>/dev/null) || fail_code WORKER_START_FAILED '无法查询专用用户管理器中的 Worker 状态。'
      main_pid=$(as_sandbox_user_systemctl show "$worker_service" --property=MainPID --value 2>/dev/null) || fail_code WORKER_START_FAILED '无法查询专用用户管理器中的 Worker PID。'
      if [[ $main_pid == 0 && ( $active_st == inactive || $active_st == failed ) ]]; then break; fi
      sleep 0.25
    done
    if [[ $main_pid != 0 || $active_st == active || $active_st == activating || $active_st == deactivating ]]; then
      fail_code WORKER_START_FAILED "user@$(id -u "$sandbox_user").service 中的旧 Worker 尚未完全停止。"
    fi
    for fixed_unit in "$worker_service" "$worker_socket"; do
      if as_sandbox_user_systemctl is-failed --quiet "$fixed_unit" 2>/dev/null; then
        as_sandbox_user_systemctl reset-failed "$fixed_unit" >/dev/null 2>&1 || true
      fi
    done
  fi

  for fixed_unit in "$worker_service" "$worker_socket" "$stop_guard_service"; do
    if systemctl is-failed --quiet "$fixed_unit" 2>/dev/null; then
      info "检测到固定沙盒单元 $fixed_unit 处于 failed / start-limit-hit 状态（旧进程已确认停止），正在执行受控 reset-failed…"
      systemctl reset-failed "$fixed_unit" >/dev/null 2>&1 || true
    fi
  done
}

check_pasta_usable() {
  local cand
  for cand in /usr/bin/pasta /bin/pasta /usr/local/bin/pasta "$(command -v pasta 2>/dev/null || :)"; do
    if [[ -n $cand && -x $cand ]] && "$cand" --version >/dev/null 2>&1; then
      return 0
    fi
  done
  return 1
}

ensure_required_packages() {
  emit_stage PACKAGES
  info '检查宿主机软件包与安全工具（含 Podman 5.x Rootless 所需的 passt / pasta）…'
  local missing_pkgs=() unique_pkgs=()
  command -v podman >/dev/null || missing_pkgs+=(podman)
  command -v newuidmap >/dev/null || missing_pkgs+=(uidmap)
  command -v newgidmap >/dev/null || missing_pkgs+=(uidmap)
  command -v setfacl >/dev/null || missing_pkgs+=(acl)
  command -v getfacl >/dev/null || missing_pkgs+=(acl)
  command -v loginctl >/dev/null || missing_pkgs+=(systemd)
  command -v fuse-overlayfs >/dev/null || missing_pkgs+=(fuse-overlayfs)
  check_pasta_usable || missing_pkgs+=(passt)
  if [[ $storage_mode == loopback_image ]]; then
    command -v mkfs.ext4 >/dev/null || missing_pkgs+=(e2fsprogs)
    command -v blkid >/dev/null || missing_pkgs+=(util-linux)
  fi

  if ((${#missing_pkgs[@]})); then
    if $install_packages; then
      command -v apt-get >/dev/null || fail_code APT_UNAVAILABLE '未找到 apt-get，请手动安装 podman、uidmap、acl、fuse-overlayfs、passt、dbus-user-session。'
      mapfile -t unique_pkgs < <(printf '%s\n' "${missing_pkgs[@]}" dbus-user-session | sort -u)
      info "正在通过 apt-get 安装缺失的系统依赖包：${unique_pkgs[*]}"
      DEBIAN_FRONTEND=noninteractive apt-get update || fail_code APT_INSTALL_FAILED 'apt-get update 失败，请检查软件源与网络。'
      DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${unique_pkgs[@]}" || fail_code APT_INSTALL_FAILED 'apt-get install 失败，请检查上方 apt 错误诊断。'
    else
      fail_code PACKAGES_MISSING "缺少必要系统依赖（对应软件包：${missing_pkgs[*]}）。可在 WebUI 执行「修复 Runtime」或附加 --install-packages 自动补齐。"
    fi
  fi

  if ! check_pasta_usable; then
    fail_code PASTA_UNAVAILABLE '未检测到可用的 pasta 可执行文件（由 passt 软件包提供），Rootless Podman 5.x 无法配置构建期网络命名空间。'
  fi
}

extract_build_failure_detail() {
  local log_file=$1
  local tok_file=${2:-}
  [[ -f $log_file && ! -L $log_file ]] || return 1
  python3 - "$log_file" "$tok_file" <<'PYBUILDERR'
import os, re, sys

log_path = sys.argv[1]
tok_path = sys.argv[2] if len(sys.argv) > 2 else ""

try:
    text = open(log_path, "r", encoding="utf-8", errors="replace").read()
except OSError:
    sys.exit(1)

secrets = []
if tok_path and os.path.isfile(tok_path) and not os.path.islink(tok_path):
    try:
        tok = open(tok_path, "r", encoding="utf-8", errors="ignore").read().strip()
        if len(tok) >= 12:
            secrets.append(tok)
    except OSError:
        pass

text = text.replace("\r\n", "\n").replace("\r", "\n")
text = re.sub(r"\x1b\[[0-9;]*[A-Za-z]", "", text)
text = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", text)
for sec in secrets:
    text = text.replace(sec, "[REDACTED_SECRET]")

text = re.sub(r"\bsk-[A-Za-z0-9_-]{12,}\b", "[REDACTED_API_KEY]", text)
text = re.sub(r"\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b", "[REDACTED_API_KEY]", text)
text = re.sub(r"\bBearer\s+[A-Za-z0-9._~+/=-]{8,}", "Bearer [REDACTED_TOKEN]", text, flags=re.I)
text = re.sub(r"\b(https?://)([^/\s:@]+):([^/\s@]+)@", r"\1[REDACTED_USER]:[REDACTED_CREDENTIAL]@", text, flags=re.I)
text = re.sub(
    r'("(?:authToken|ipcToken|apiKey|api_key|secret|password|token|accessToken|refreshToken)"\s*:\s*)"[^"]*"',
    r'\1"[REDACTED]"',
    text,
    flags=re.I,
)
text = re.sub(
    r"\b([A-Za-z0-9_]*(?:TOKEN|API_KEY|APIKEY|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|AUTH)[A-Za-z0-9_]*)\s*([=:])\s*([^\s\"'`]+|\"[^\"]*\"|'[^']*')",
    r"\1\2[REDACTED]",
    text,
    flags=re.I,
)
text = re.sub(r"(?<!sha256:)(?<!releases/)\b[a-fA-F0-9]{64}\b", "[REDACTED_IPC_TOKEN]", text)

def unwrap_build_wrapper(raw_line: str) -> str:
    line = raw_line.strip()
    line = re.sub(
        r"^error running container:\s*(?:from\s+\S+\s+)?creating container for\s+\[.*\]\s*:\s*",
        "",
        line,
        flags=re.I,
    )
    if re.match(r'^Error:\s*building at STEP\s+"', line, re.I):
        m_tail = re.search(
            r'\s*":\s*((?:while running runtime|error running container|creating container|pasta failed|netavark|slirp4netns|setup network|exec:\s*"|open\s+/|stat\s+|lstat\s+|fstat\s+|evaluating symlinks|copying\s+|configuring\s+|mounting\s+|unmounting\s+|chown\s+|chmod\s+|exit status\s+\d+|oci runtime|subprocess exited)[\s\S]*)$',
            line,
            re.I,
        )
        if m_tail:
            line = m_tail.group(1).strip()
        else:
            m_pref = re.match(r'^Error:\s*building at STEP\s+"', line, re.I)
            min_idx = m_pref.end() if m_pref else 24
            last_delim = line.rfind('": ')
            if last_delim >= min_idx:
                line = line[last_delim + 3 :].strip()
        line = re.sub(
            r"^error running container:\s*(?:from\s+\S+\s+)?creating container for\s+\[.*\]\s*:\s*",
            "",
            line,
            flags=re.I,
        )
    return re.sub(r"\s+", " ", line).strip()

last_step = ""
cleaned = []
saw_parent_eof = False
noise_re = re.compile(
    r"^(?:Trying to pull|Getting image source|Copying blob|Copying config|Writing manifest|Storing signatures|-->\s*[0-9a-f]{6,}|COMMIT\s+\S+|\[Stardust Sandbox(?:\s+Runtime)?\]\s*正在)",
    re.I,
)
generic_exit_re = re.compile(
    r"^(?::?\s*)?(?:while running runtime:\s*)?(?:error running container:\s*)?(?:subprocess exited with status \d+|exit status\s+\d+)\s*$",
    re.I,
)
parent_eof_re = re.compile(
    r"^(?:error running container:\s*)?did not get container start message from parent:\s*EOF\s*$",
    re.I,
)
for raw in text.split("\n"):
    line = raw.strip()
    if not line or line.startswith("@@STARDUST_"):
        continue
    m_step = re.match(r"^(STEP\s+\d+/\d+)\s*:", line, re.I)
    if m_step:
        last_step = m_step.group(1).upper()
        continue
    if noise_re.match(line):
        continue
    line = unwrap_build_wrapper(line)
    if not line or generic_exit_re.match(line):
        continue
    if parent_eof_re.match(line):
        saw_parent_eof = True
        continue
    cleaned.append(line)

if not cleaned and saw_parent_eof:
    cleaned.append("error running container: did not get container start message from parent: EOF")

high_re = re.compile(
    r"(?:setup network:|network namespace can't be configured|pasta failed|netavark|slirp4netns|/dev/net/tun|/dev/fuse|tun device|TUNSETIFF|Failed to open|Couldn't open|exec:\s*\"|executable file not found|not found in \$PATH|command not found|(?::\s*(?:\d+:\s*)?[^:\s]+:\s*not found\b)|No such file or directory|Forbidden binary present|no space left on device|disk quota exceeded|cannot allocate memory|permission denied|operation not permitted|read-only file system|subuid|subgid|newuidmap|newgidmap|fuse-overlayfs|^E:\s|^Err:\d+\s|^dpkg:|Unable to locate package|unmet dependencies|Temporary failure|Failed to fetch|dial tcp|i/o timeout|TLS handshake timeout|connection refused|connection reset|unauthorized|authentication required|manifest unknown|too many requests|^错误[:：]|^Error:\s(?!building at STEP\b))",
    re.I,
)
shell_trace_re = re.compile(r"^\++\s+\S+")

specific = []
idx = 0
while idx < len(cleaned):
    ln = cleaned[idx]
    if not generic_exit_re.match(ln) and high_re.search(ln):
        if idx > 0 and shell_trace_re.match(cleaned[idx - 1]) and len(cleaned[idx - 1]) <= 96 and cleaned[idx - 1] not in specific:
            specific.append(cleaned[idx - 1])
        specific.append(ln)
        cur = ln
        nxt = idx + 1
        while nxt < len(cleaned) and len(specific) < 6 and cur.endswith((",", ":", "：")) and not generic_exit_re.match(cleaned[nxt]) and not shell_trace_re.match(cleaned[nxt]):
            specific.append(cleaned[nxt])
            cur = cleaned[nxt]
            idx = nxt
            nxt += 1
    idx += 1

pool = specific[-4:] if specific else [x for x in cleaned if not generic_exit_re.match(x)][-2:]
if not pool and cleaned:
    pool = [re.sub(r'^Error:\s*building at STEP\s+"[\s\S]*"', "Error: building image step", cleaned[-1], flags=re.I)]

chosen = []
for item in pool:
    if item not in chosen:
        chosen.append(item)

if not chosen:
    sys.exit(1)

summary = re.sub(r"\s+", " ", " ".join(chosen)).strip()
if last_step and last_step not in summary.upper():
    summary = f"{last_step}: {summary}"

max_chars = 240
if len(summary) > max_chars:
    summary = summary[: max_chars - 1].rstrip() + "…"

print(summary)
PYBUILDERR
}

check_host_baseline() {
  [[ -r /proc/1/comm && $(cat /proc/1/comm) == systemd ]] || fail_code SYSTEMD_REQUIRED '当前系统未以 systemd 启动。'
  [[ -r /sys/fs/cgroup/cgroup.controllers ]] || fail_code CGROUP_V2_REQUIRED '当前内核未启用 cgroup v2 统一层级，无法提供真实的 CPU / 内存 / PIDs / Freezer 硬隔离。'
  [[ -d $stardust_root/current && -d $stardust_root/shared ]] || fail_code STARDUST_NOT_INSTALLED "未在 $stardust_root 检测到已安装的 Stardust（请先安装 Stardust Core）。"
  [[ -f $stardust_root/current/apps/server/dist/sandbox-worker.js ]] || fail_code WORKER_BUNDLE_MISSING "当前 Stardust 版本不包含 apps/server/dist/sandbox-worker.js，请先在 WebUI 中更新 Stardust。"
  getent passwd "$core_user" >/dev/null || fail_code CORE_USER_MISSING "未找到 Stardust 服务用户：$core_user"

  local node_bin existing_uid="" existing_gid="" sub_err=""
  node_bin=$(resolve_node24 || :)
  [[ -n $node_bin ]] || fail_code NODE24_NOT_FOUND '未找到 Stardust 所需的 Node.js 24 运行时。'

  if getent passwd "$sandbox_user" >/dev/null; then
    existing_uid=$(id -u "$sandbox_user")
    existing_gid=$(id -g "$sandbox_user")
  fi

  if ! sub_err=$(evaluate_or_apply_subid /etc/subuid /proc/self/uid_map check "$existing_uid" 2>&1 >/dev/null); then
    if [[ $sub_err == ERROR:SUBID_RANGE_CONFLICT:* ]]; then
      fail_code SUBID_RANGE_CONFLICT "${sub_err#ERROR:SUBID_RANGE_CONFLICT:}"
    else
      fail_code LXC_SUBID_UNMAPPED "${sub_err#ERROR:*:}"
    fi
  fi
  if ! sub_err=$(evaluate_or_apply_subid /etc/subgid /proc/self/gid_map check "$existing_gid" 2>&1 >/dev/null); then
    if [[ $sub_err == ERROR:SUBID_RANGE_CONFLICT:* ]]; then
      fail_code SUBID_RANGE_CONFLICT "${sub_err#ERROR:SUBID_RANGE_CONFLICT:}"
    else
      fail_code LXC_SUBID_UNMAPPED "${sub_err#ERROR:*:}"
    fi
  fi
}

stop_and_verify_zero_active_containers() {
  local require_clean=$1 # "true" to fail if any container remains active
  if ! getent passwd "$sandbox_user" >/dev/null; then
    return 0
  fi
  local sb_uid node_bin podman_runroot remaining=""
  sb_uid=$(id -u "$sandbox_user")
  podman_runroot="/run/user/$sb_uid/stardust-podman-runroot"
  node_bin=$(resolve_node24 || :)

  if [[ -n $node_bin && -f $stardust_root/current/apps/server/dist/sandbox-worker.js && -d $runtime_root/graphroot ]]; then
    if ! runuser -u "$sandbox_user" -- env \
      HOME="$runtime_root/home" \
      XDG_RUNTIME_DIR="/run/user/$sb_uid" \
      DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$sb_uid/bus" \
      XDG_DATA_HOME="$runtime_root/xdg-data" \
      XDG_CONFIG_HOME="$runtime_root/xdg-config" \
      TMPDIR="$runtime_root/tmp" \
      STARDUST_SANDBOX_RUNTIME_ROOT="$runtime_root" \
      STARDUST_SANDBOX_RUNROOT="$podman_runroot" \
      STARDUST_SANDBOX_FORBIDDEN_CORE_ROOT="$stardust_root/shared" \
      "$node_bin" --experimental-sqlite "$stardust_root/current/apps/server/dist/sandbox-worker.js" --stop-active-containers; then
      if [[ $require_clean == true ]]; then
        fail_code SANDBOX_CONTAINERS_ACTIVE '无法安全停止活跃或冻结中的沙盒容器；已中止操作并保留全部账户、授权与持久化数据，请管理员先排查容器状态。'
      fi
    fi
  fi

  if command -v podman >/dev/null && [[ -d $runtime_root/graphroot ]]; then
    remaining=$(runuser -u "$sandbox_user" -- env \
      HOME="$runtime_root/home" \
      XDG_RUNTIME_DIR="/run/user/$sb_uid" \
      XDG_DATA_HOME="$runtime_root/xdg-data" \
      XDG_CONFIG_HOME="$runtime_root/xdg-config" \
      TMPDIR="$runtime_root/tmp" \
      podman --events-backend=file --syslog=false --root "$runtime_root/graphroot" --runroot "$podman_runroot" ps --all --filter label=io.stardust.managed=true --filter status=running --filter status=paused -q 2>/dev/null || :)
    if [[ -n ${remaining//[[:space:]]/} && $require_clean == true ]]; then
      fail_code SANDBOX_CONTAINERS_ACTIVE "检测到仍有受管沙盒容器处于运行或冻结状态（${remaining//$'\n'/, }），拒绝继续卸载。"
    fi
  fi
}

run_build_base_image() {
  getent passwd "$sandbox_user" >/dev/null || fail_code RUNTIME_NOT_INSTALLED "未找到运行账户 $sandbox_user，请先完成 Runtime 安装。"
  local sb_uid xdg_runtime_dir podman_runroot build_script handoff_parent build_tmp_dir build_log build_rc=0 tee_rc=0 build_detail=""
  sb_uid=$(id -u "$sandbox_user")
  [[ $sb_uid != 0 ]] || fail_code ROOT_EXECUTION_FORBIDDEN '禁止以 root 构建沙盒基础镜像。'
  xdg_runtime_dir="/run/user/$sb_uid"
  podman_runroot="$xdg_runtime_dir/stardust-podman-runroot"
  build_script=$(resolve_bundled_tool "build-base-image.sh" || :)
  [[ -n $build_script ]] || fail_code SCRIPT_MISSING '未找到 build-base-image.sh（请检查发布包 apps/server/dist/sandbox/scripts/）。'
  emit_stage BUILD_IMAGE
  info "正在以非特权 $sandbox_user (UID=$sb_uid) 账户构建官方基础镜像…"
  if ! handoff_parent=$(resolve_private_handoff_parent) || [[ -z $handoff_parent ]]; then
    fail_code REPORT_HANDOFF_UNSAFE '无法解析受控构建日志临时父目录。'
  fi
  if ! build_tmp_dir=$(mktemp -d "${handoff_parent}/stardust-s1-build.XXXXXXXXXX") || [[ -z $build_tmp_dir || ! -d $build_tmp_dir ]]; then
    fail_code REPORT_HANDOFF_UNSAFE '无法创建受控构建日志临时目录。'
  fi
  active_temp_dirs+=("$build_tmp_dir")
  if ! chmod 0700 "$build_tmp_dir"; then
    remove_active_temp_dir "$build_tmp_dir" || true
    fail_code REPORT_HANDOFF_UNSAFE '无法设置受控构建日志临时目录权限（0700）。'
  fi
  build_log="$build_tmp_dir/build.log"
  if runuser -u "$sandbox_user" -- env \
    PATH="/usr/local/bin:/usr/bin:/bin" \
    HOME="$runtime_root/home" \
    XDG_RUNTIME_DIR="$xdg_runtime_dir" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=$xdg_runtime_dir/bus" \
    XDG_DATA_HOME="$runtime_root/xdg-data" \
    XDG_CONFIG_HOME="$runtime_root/xdg-config" \
    TMPDIR="$runtime_root/tmp" \
    STARDUST_SANDBOX_RUNTIME_ROOT="$runtime_root" \
    STARDUST_SANDBOX_RUNROOT="$podman_runroot" \
    bash "$build_script" 2>&1 | tee "$build_log"
  then
    build_rc=0
  else
    build_rc=${PIPESTATUS[0]}
    tee_rc=${PIPESTATUS[1]:-0}
    if ((build_rc == 0)); then
      build_rc=$tee_rc
    fi
  fi
  if ((build_rc != 0)); then
    build_detail=$(extract_build_failure_detail "$build_log" "$token_file" || :)
    remove_active_temp_dir "$build_tmp_dir" || true
    if [[ -n $build_detail ]]; then
      fail_code BASE_IMAGE_BUILD_FAILED "$build_detail"
    fi
    fail_code BASE_IMAGE_BUILD_FAILED "以 $sandbox_user 构建官方基础镜像未完成（退出码 ${build_rc}），请展开详细执行日志排查。"
  fi
  remove_active_temp_dir "$build_tmp_dir" || fail_code REPORT_HANDOFF_CLEANUP_FAILED '清理镜像构建日志临时目录失败。'
}

prepare_self_check_handoff_dirs() {
  local owner_uid=$1
  local owner_gid=$2
  local traverse_gid=$3
  local sb_uid=$4
  local sb_gid=$5
  local handoff_parent handoff_root="" unpriv_out_dir root_stage_dir
  if ! handoff_parent=$(resolve_private_handoff_parent) || [[ -z $handoff_parent ]]; then
    return 1
  fi
  if ! handoff_root=$(mktemp -d "${handoff_parent}/stardust-s1-handoff.XXXXXXXXXX") || [[ -z $handoff_root || ! -d $handoff_root ]]; then
    return 1
  fi
  # 0710 (no sticky bit, no world access, traverse-only for sandbox runtime group)
  if ! chown "${owner_uid}:${traverse_gid}" "$handoff_root" || ! chmod 0710 "$handoff_root"; then
    rm -rf -- "$handoff_root" 2>/dev/null || true
    return 1
  fi

  unpriv_out_dir="$handoff_root/unprivileged-out"
  if ! install -d -o "$sb_uid" -g "$sb_gid" -m 0700 "$unpriv_out_dir"; then
    rm -rf -- "$handoff_root" 2>/dev/null || true
    return 1
  fi

  root_stage_dir="$handoff_root/root-staged"
  if ! install -d -o "$owner_uid" -g "$owner_gid" -m 0700 "$root_stage_dir"; then
    rm -rf -- "$handoff_root" 2>/dev/null || true
    return 1
  fi

  printf '%s\n' "$handoff_root"
}

enrich_and_install_verification_report() {
  local raw_report=$1
  local staged_report=$2
  local sb_uid=$3
  local target_core_uid=$4
  local target_core_gid=$5
  local subuid_rng=${6:-}
  local subgid_rng=${7:-}

  [[ -n $raw_report && -n $staged_report && -n $stardust_root && -n $runtime_root ]] || return 2

  local py_rc=0
  if python3 - \
    "$raw_report" \
    "$staged_report" \
    "$stardust_root/shared/data/sandbox-installation.json" \
    "$deployment_meta_file" \
    "$runtime_root" \
    "$sb_uid" \
    "$target_core_uid" \
    "$target_core_gid" \
    "$subuid_rng" \
    "$subgid_rng" \
    "$stardust_root/shared" <<'PYREPORT'
import errno, json, os, secrets, stat, sys

(
    raw_report_path,
    staged_report_path,
    install_meta_path,
    deploy_meta_path,
    rt_root,
    sb_uid_s,
    core_uid_s,
    core_gid_s,
    subu,
    subg,
    shared_dir,
) = sys.argv[1:12]

MAX_REPORT_BYTES = 512 * 1024
O_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
O_NONBLOCK = getattr(os, "O_NONBLOCK", 0)
O_DIRECTORY = getattr(os, "O_DIRECTORY", 0)

def fail_handoff(code, msg):
    sys.stderr.write(f"[report-handoff:{code}] {msg}\n")
    sys.exit(1)

if not sb_uid_s.isdigit() or not core_uid_s.isdigit() or not core_gid_s.isdigit():
    fail_handoff("INVALID_UID_GID", "UID/GID 参数必须为十进制非负整数。")

expected_sb_uid = int(sb_uid_s)
target_core_uid = int(core_uid_s)
target_core_gid = int(core_gid_s)
euid = os.geteuid()

# 1. Verify raw report parent directory is a real, non-sticky 0700 directory owned by stardust-sandbox.
raw_abs = os.path.abspath(raw_report_path)
raw_parent = os.path.dirname(raw_abs)
try:
    raw_parent_st = os.lstat(raw_parent)
except OSError as exc:
    fail_handoff("RAW_PARENT_STAT_FAILED", f"无法检查自检输出目录：{exc}")

if not stat.S_ISDIR(raw_parent_st.st_mode):
    fail_handoff("RAW_PARENT_NOT_DIR", "自检输出父路径不是真实目录（拒绝符号链接）。")
if raw_parent_st.st_uid != expected_sb_uid:
    fail_handoff("RAW_PARENT_UID_MISMATCH", f"自检输出目录所有者异常（实际 {raw_parent_st.st_uid}，预期 {expected_sb_uid}）。")
if (raw_parent_st.st_mode & 0o7777) != 0o700:
    fail_handoff("RAW_PARENT_MODE_UNSAFE", f"自检输出目录权限不安全（{oct(raw_parent_st.st_mode & 0o7777)}，要求 0o700 且无粘滞位）。")

# 2. Pre-stat with lstat (blocks FIFOs/devices/symlinks before open) and open strictly read-only with O_NOFOLLOW.
# Never open the unprivileged file for writing (avoids sticky-dir O_CREAT / fs.protected_regular=2 and TOCTOU mutation).
try:
    pre_st = os.lstat(raw_abs)
except OSError as exc:
    fail_handoff("RAW_REPORT_MISSING", f"未找到原始自检报告文件：{exc}")

if not stat.S_ISREG(pre_st.st_mode):
    fail_handoff("RAW_REPORT_NOT_REGULAR", "原始自检报告不是普通文件（拒绝符号链接、命名管道或设备节点）。")
if pre_st.st_nlink != 1:
    fail_handoff("RAW_REPORT_HARDLINK", f"原始自检报告链接数异常（nlink={pre_st.st_nlink}），拒绝硬链接替换。")
if pre_st.st_uid != expected_sb_uid:
    fail_handoff("RAW_REPORT_UID_MISMATCH", f"原始自检报告所有者异常（实际 {pre_st.st_uid}，预期 {expected_sb_uid}）。")
if (pre_st.st_mode & 0o7777) != 0o600:
    fail_handoff("RAW_REPORT_MODE_UNSAFE", f"原始自检报告权限异常（{oct(pre_st.st_mode & 0o7777)}，要求 0o600）。")
if pre_st.st_size <= 0 or pre_st.st_size > MAX_REPORT_BYTES:
    fail_handoff("RAW_REPORT_SIZE_INVALID", f"原始自检报告大小异常（{pre_st.st_size} 字节）。")

try:
    raw_fd = os.open(raw_abs, os.O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
except OSError as exc:
    fail_handoff("RAW_REPORT_OPEN_FAILED", f"只读打开原始自检报告失败：{exc}")

try:
    fd_st = os.fstat(raw_fd)
    if not stat.S_ISREG(fd_st.st_mode):
        fail_handoff("RAW_REPORT_FD_NOT_REGULAR", "打开后的描述符不是普通文件。")
    if (fd_st.st_dev, fd_st.st_ino) != (pre_st.st_dev, pre_st.st_ino):
        fail_handoff("RAW_REPORT_INODE_RACE", "检测到原始自检报告在打开过程中发生 inode 变更。")
    if fd_st.st_nlink != 1 or fd_st.st_uid != expected_sb_uid or (fd_st.st_mode & 0o7777) != 0o600:
        fail_handoff("RAW_REPORT_PROVENANCE_FAILED", "打开后的自检报告所有权、链接数或 0600 权限校验未通过。")
    if fd_st.st_size <= 0 or fd_st.st_size > MAX_REPORT_BYTES:
        fail_handoff("RAW_REPORT_FD_SIZE_INVALID", f"打开后的自检报告大小超出边界（{fd_st.st_size} 字节）。")

    chunks = []
    total = 0
    while True:
        chunk = os.read(raw_fd, 65536)
        if not chunk:
            break
        total += len(chunk)
        if total > MAX_REPORT_BYTES:
            fail_handoff("RAW_REPORT_TOO_LARGE", "读取原始自检报告时超出最大字节上限。")
        chunks.append(chunk)
    raw_bytes = b"".join(chunks)
finally:
    os.close(raw_fd)

if not raw_bytes:
    fail_handoff("RAW_REPORT_EMPTY", "原始自检报告内容为空。")

# 3. Parse and validate structured verification report contract.
try:
    rep = json.loads(raw_bytes.decode("utf-8"))
except Exception as exc:
    fail_handoff("RAW_REPORT_INVALID_JSON", f"原始自检报告 JSON 解析失败：{exc}")

if not isinstance(rep, dict) or rep.get("format") != 1:
    fail_handoff("RAW_REPORT_INVALID_FORMAT", "自检报告缺少有效的 format=1 版本标识。")
if not isinstance(rep.get("overallPassed"), bool):
    fail_handoff("RAW_REPORT_INVALID_SCHEMA", "自检报告缺少布尔型 overallPassed 字段。")
if not isinstance(rep.get("verifiedAt"), str) or not rep["verifiedAt"].strip():
    fail_handoff("RAW_REPORT_INVALID_SCHEMA", "自检报告缺少有效的 verifiedAt 时间戳。")
if not isinstance(rep.get("scenarios"), list) or len(rep["scenarios"]) == 0:
    fail_handoff("RAW_REPORT_INVALID_SCENARIOS", "自检报告缺少有效 scenarios 列表。")
if not isinstance(rep.get("capabilities"), dict):
    fail_handoff("RAW_REPORT_INVALID_CAPS", "自检报告缺少有效 capabilities 对象。")

# 4. Enrich host disk-protection boundary and Runtime environment identity in root-controlled memory.
install_id = None
if os.path.isfile(install_meta_path) and not os.path.islink(install_meta_path):
    try:
        with open(install_meta_path, "r", encoding="utf-8") as fh:
            install_id = json.load(fh).get("installationId")
    except Exception:
        pass

s_mode = "unknown"
if os.path.isfile(deploy_meta_path) and not os.path.islink(deploy_meta_path):
    try:
        with open(deploy_meta_path, "r", encoding="utf-8") as fh:
            s_mode = json.load(fh).get("storageMode") or "unknown"
    except Exception:
        pass

rt_dev = None
if os.path.isdir(rt_root) and not os.path.islink(rt_root):
    rt_dev = os.lstat(rt_root).st_dev

shared_abs = os.path.abspath(shared_dir)
stardust_root_abs = os.path.dirname(shared_abs)
try:
    sr_st = os.lstat(stardust_root_abs)
    sh_st = os.lstat(shared_abs)
except OSError as exc:
    fail_handoff("SHARED_DIR_MISSING", f"无法校验 Stardust shared 数据目录：{exc}")

if not stat.S_ISDIR(sr_st.st_mode) or not stat.S_ISDIR(sh_st.st_mode):
    fail_handoff("SHARED_DIR_SYMLINK", "Stardust 根目录或 shared 目录不得为符号链接。")

shared_dev = sh_st.st_dev

caps = rep.get("capabilities")
disk_prot = caps.get("diskProtection") if isinstance(caps.get("diskProtection"), dict) else None
if disk_prot is not None and rt_dev is not None and shared_dev is not None:
    real_dedicated = rt_dev != shared_dev
    disk_prot["dedicatedVolumeMounted"] = real_dedicated
    if not real_dedicated:
        disk_prot["volumeBackingType"] = "shared_filesystem"
        disk_prot["volumeProtectionVerified"] = False
        disk_prot["runtimeTotalLimitBytes"] = None
        if not caps.get("diskHardQuotaAvailable"):
            disk_prot["effectiveProtectionLevel"] = "none"
            caps["status"] = "degraded"

rep["environmentIdentity"] = {
    "installationId": install_id if isinstance(install_id, str) else None,
    "baseImageId": rep.get("baseImageId") or caps.get("baseImageId") or None,
    "podmanVersion": rep.get("podmanVersion") or caps.get("podmanVersion") or None,
    "runtimeUid": expected_sb_uid,
    "subuidRange": subu or None,
    "subgidRange": subg or None,
    "storageDriver": caps.get("storageDriver") or None,
    "cgroupVersion": caps.get("cgroupVersion") or None,
    "storageMode": s_mode if s_mode in ("existing_mount", "loopback_image", "system_disk") else "unknown",
    "graphRootDev": rt_dev,
}

enriched_bytes = (json.dumps(rep, ensure_ascii=False, indent=2) + "\n").encode("utf-8")

def write_all(fd, data):
    view = memoryview(data)
    offset = 0
    while offset < len(view):
        written = os.write(fd, view[offset:])
        if written <= 0:
            raise OSError(errno.EIO, "short write")
        offset += written

# 5. Generate enriched report inside root's own 0700 staging directory first.
staged_abs = os.path.abspath(staged_report_path)
staged_parent = os.path.dirname(staged_abs)
try:
    sp_st = os.lstat(staged_parent)
except OSError as exc:
    fail_handoff("STAGE_PARENT_MISSING", f"root 暂存目录不存在：{exc}")

if not stat.S_ISDIR(sp_st.st_mode) or sp_st.st_uid != euid or (sp_st.st_mode & 0o7777) != 0o700:
    fail_handoff("STAGE_PARENT_UNSAFE", "root 报告暂存目录所有权或权限校验未通过（要求当前管理账户所有且 0700）。")

try:
    sfd = os.open(staged_abs, os.O_WRONLY | os.O_CREAT | os.O_EXCL | O_NOFOLLOW, 0o600)
except OSError as exc:
    fail_handoff("STAGE_OPEN_FAILED", f"创建 root 暂存报告失败：{exc}")

try:
    os.fchmod(sfd, 0o600)
    write_all(sfd, enriched_bytes)
    os.fsync(sfd)
finally:
    os.close(sfd)

# 6. Atomically install final 0600 Core-owned report into shared/data/sandbox-verification-report.json.
data_dir = os.path.join(shared_abs, "data")
if not os.path.lexists(data_dir):
    os.mkdir(data_dir, 0o700)
    os.chown(data_dir, target_core_uid, target_core_gid)
    os.chmod(data_dir, 0o700)

try:
    dd_st = os.lstat(data_dir)
except OSError as exc:
    fail_handoff("DATA_DIR_STAT_FAILED", f"无法检查 shared/data 目录：{exc}")

if not stat.S_ISDIR(dd_st.st_mode):
    fail_handoff("DATA_DIR_NOT_DIR", "shared/data 不是真实目录（拒绝符号链接）。")

final_dest = os.path.join(data_dir, "sandbox-verification-report.json")
if os.path.lexists(final_dest):
    dst_st = os.lstat(final_dest)
    if not stat.S_ISREG(dst_st.st_mode):
        fail_handoff("DEST_NOT_REGULAR", "目标报告路径已存在且不是普通文件（拒绝符号链接或目录覆盖）。")

tmp_dest = os.path.join(
    data_dir,
    f".sandbox-verification-report.{os.getpid()}.{secrets.token_hex(8)}.tmp",
)
dfd = None
tmp_created = False
try:
    dfd = os.open(tmp_dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | O_NOFOLLOW, 0o600)
    tmp_created = True
    os.fchmod(dfd, 0o600)
    os.fchown(dfd, target_core_uid, target_core_gid)
    write_all(dfd, enriched_bytes)
    os.fsync(dfd)
    os.close(dfd)
    dfd = None

    os.replace(tmp_dest, final_dest)
    tmp_created = False

    if O_DIRECTORY:
        dir_fd = os.open(data_dir, os.O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
except Exception as exc:
    if dfd is not None:
        try:
            os.close(dfd)
        except OSError:
            pass
    if tmp_created:
        try:
            os.unlink(tmp_dest)
        except OSError:
            pass
    fail_handoff("ATOMIC_INSTALL_FAILED", f"原子安装实机自检报告失败：{exc}")
PYREPORT
  then
    return 0
  else
    py_rc=$?
    return "$py_rc"
  fi
}

finalize_self_check_report_handoff() {
  local write_report=$1
  local check_rc=$2
  local handoff_root=$3
  local raw_report=$4
  local staged_report=$5
  local sb_uid=$6
  local target_core_uid=$7
  local target_core_gid=$8
  local subuid_rng=${9:-}
  local subgid_rng=${10:-}
  local report_rc=0
  local cleanup_rc=0

  if [[ $write_report == true ]]; then
    if [[ -e $raw_report || -L $raw_report ]]; then
      if enrich_and_install_verification_report \
        "$raw_report" \
        "$staged_report" \
        "$sb_uid" \
        "$target_core_uid" \
        "$target_core_gid" \
        "$subuid_rng" \
        "$subgid_rng"
      then
        report_rc=0
      else
        report_rc=$?
      fi

      if remove_active_temp_dir "$handoff_root"; then
        cleanup_rc=0
      else
        cleanup_rc=$?
      fi

      if ((report_rc != 0)); then
        if ((check_rc != 0)); then
          fail_code SELF_CHECK_FAILED "Linux A–H 实机容器自检未通过（退出码 ${check_rc}），且自检报告安全校验或身份写入失败（退出码 ${report_rc}，REPORT_INSTALL_FAILED），已拒绝替换现有报告。"
        fi
        fail_code REPORT_INSTALL_FAILED "实机自检报告安全校验或环境身份写入失败（退出码 ${report_rc}），已拒绝安装未通过校验的报告。"
      fi

      if ((cleanup_rc != 0)); then
        if ((check_rc != 0)); then
          fail_code SELF_CHECK_FAILED "Linux A–H 实机容器自检未通过（退出码 ${check_rc}），且清理自检临时交接目录失败（退出码 ${cleanup_rc}）。"
        fi
        fail_code REPORT_HANDOFF_CLEANUP_FAILED "自检报告已安装，但清理临时交接目录失败（退出码 ${cleanup_rc}）。"
      fi

      info "已将实机自检报告写入：$stardust_root/shared/data/sandbox-verification-report.json"
    else
      if ! remove_active_temp_dir "$handoff_root"; then
        cleanup_rc=$?
      fi
      if ((check_rc == 0)); then
        fail_code REPORT_INSTALL_FAILED '实机自检进程未生成结构化报告文件，已拒绝宣称自检通过。'
      fi
      fail_code SELF_CHECK_FAILED "Linux A–H 实机容器自检未通过（退出码 ${check_rc}，未生成结构化自检报告），已保留原有报告，请查看安装日志。"
    fi
  else
    if ! remove_active_temp_dir "$handoff_root"; then
      cleanup_rc=$?
      if ((check_rc == 0)); then
        fail_code REPORT_HANDOFF_CLEANUP_FAILED "清理自检临时交接目录失败（退出码 ${cleanup_rc}）。"
      fi
    fi
  fi

  if ((check_rc != 0)); then
    fail_code SELF_CHECK_FAILED 'Linux A–H 实机容器自检未全部通过，请查看报告详情与安装日志。'
  fi
  info 'Linux A–H 全部 8 项实机自检已验证通过。'
}

run_live_self_check() {
  local write_report=$1
  getent passwd "$sandbox_user" >/dev/null || fail_code RUNTIME_NOT_INSTALLED "未找到运行账户 $sandbox_user，请先完成 Runtime 安装。"
  getent passwd "$core_user" >/dev/null || fail_code CORE_USER_MISSING "未找到 Core 运行账户 $core_user。"
  local node_bin verify_script sb_uid sb_gid target_core_uid target_core_gid subuid_rng subgid_rng
  local xdg_runtime_dir podman_runroot handoff_root="" raw_report staged_report check_rc=0
  node_bin=$(resolve_node24 || :)
  [[ -n $node_bin ]] || fail_code NODE24_NOT_FOUND '未找到 Stardust 所用的 Node.js 24 可执行文件。'
  verify_script=$(resolve_bundled_tool "verify-linux-runtime.mjs" || :)
  [[ -n $verify_script ]] || fail_code SCRIPT_MISSING '未找到 verify-linux-runtime.mjs（请检查发布包 apps/server/dist/sandbox/scripts/）。'
  sb_uid=$(id -u "$sandbox_user")
  sb_gid=$(id -g "$sandbox_user")
  [[ $sb_uid != 0 ]] || fail_code ROOT_EXECUTION_FORBIDDEN '禁止以 root 运行沙盒容器自检。'
  target_core_uid=$(id -u "$core_user")
  target_core_gid=$(id -g "$core_user")
  subuid_rng=$(evaluate_or_apply_subid /etc/subuid /proc/self/uid_map check "$sb_uid" 2>/dev/null || :)
  subgid_rng=$(evaluate_or_apply_subid /etc/subgid /proc/self/gid_map check "$sb_gid" 2>/dev/null || :)
  xdg_runtime_dir="/run/user/$sb_uid"
  podman_runroot="$xdg_runtime_dir/stardust-podman-runroot"

  if ! handoff_root=$(prepare_self_check_handoff_dirs 0 0 "$sb_gid" "$sb_uid" "$sb_gid") || [[ -z $handoff_root || ! -d $handoff_root ]]; then
    fail_code REPORT_HANDOFF_UNSAFE '无法创建受控实机自检报告临时交接目录。'
  fi
  active_temp_dirs+=("$handoff_root")
  raw_report="$handoff_root/unprivileged-out/raw-report.json"
  staged_report="$handoff_root/root-staged/enriched-report.json"

  emit_stage SELF_CHECK
  info "正在以非特权 $sandbox_user (UID=$sb_uid) 账户经由受控 Worker Unix Socket 运行 A–H 实机自检…"
  if runuser -u "$sandbox_user" -- env \
    HOME="$runtime_root/home" \
    XDG_RUNTIME_DIR="$xdg_runtime_dir" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=$xdg_runtime_dir/bus" \
    XDG_DATA_HOME="$runtime_root/xdg-data" \
    XDG_CONFIG_HOME="$runtime_root/xdg-config" \
    TMPDIR="$runtime_root/tmp" \
    STARDUST_SANDBOX_RUNTIME_ROOT="$runtime_root" \
    STARDUST_SANDBOX_RUNROOT="$podman_runroot" \
    STARDUST_SANDBOX_FORBIDDEN_CORE_ROOT="$stardust_root/shared" \
    "$node_bin" --experimental-sqlite "$verify_script" \
    --confirm-linux-self-check \
    --via-worker \
    --runtime-root "$runtime_root" \
    --runroot "$podman_runroot" \
    --report-out "$raw_report"
  then
    check_rc=0
  else
    check_rc=$?
  fi

  finalize_self_check_report_handoff \
    "$write_report" \
    "$check_rc" \
    "$handoff_root" \
    "$raw_report" \
    "$staged_report" \
    "$sb_uid" \
    "$target_core_uid" \
    "$target_core_gid" \
    "$subuid_rng" \
    "$subgid_rng"
}

run_worker_unit_acceptance() {
  local sb_uid node_bin worker_unit_check
  sb_uid=$(id -u "$sandbox_user")
  node_bin=$(resolve_node24 || :)
  [[ -n $node_bin ]] || fail_code NODE24_NOT_FOUND '未找到 Stardust 所用的 Node.js 24 可执行文件。'
  worker_unit_check="$stardust_root/current/apps/server/dist/sandbox/scripts/verify-linux-worker-unit.mjs"
  [[ -f $worker_unit_check && ! -L $worker_unit_check ]] || fail_code WORKER_UNIT_CHECK_MISSING '正式发行包中缺少生产 Worker unit 验收脚本。'
  emit_stage VERIFY_WORKER_UNIT
  info '通过已安装的 stardust-sandbox-worker 用户级 systemd 单元验收真实容器生命周期…'
  if ! runuser -u "$sandbox_user" -- env \
    PATH=/usr/local/bin:/usr/bin:/bin \
    HOME="$runtime_root/home" \
    XDG_RUNTIME_DIR="/run/user/$sb_uid" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$sb_uid/bus" \
    XDG_DATA_HOME="$runtime_root/xdg-data" \
    XDG_CONFIG_HOME="$runtime_root/xdg-config" \
    TMPDIR="$runtime_root/tmp" \
    STARDUST_SANDBOX_SOCKET="$socket_path" \
    STARDUST_SANDBOX_TOKEN_FILE="$token_file" \
    STARDUST_SANDBOX_RUNTIME_ROOT="$runtime_root" \
    STARDUST_SANDBOX_RUNROOT="/run/user/$sb_uid/stardust-podman-runroot" \
    "$node_bin" --experimental-sqlite "$worker_unit_check"; then
    fail_code WORKER_UNIT_CHECK_FAILED '已安装 Worker 用户级 systemd 单元的真实生命周期验收失败。'
  fi
}

if [[ $is_internal_report_handoff_test == true ]]; then
  [[ -n $internal_test_producer && -f $internal_test_producer ]] || fail '--producer-script 无效。'
  test_uid=$(id -u)
  test_gid=$(id -g)
  expected_sb_uid=${internal_test_sb_uid:-$test_uid}
  deployment_meta_file="${STARDUST_SANDBOX_TEST_DEPLOYMENT_META:-$stardust_root/deployment.json}"
  if ! handoff_root=$(prepare_self_check_handoff_dirs "$test_uid" "$test_gid" "$test_gid" "$test_uid" "$test_gid") || [[ -z $handoff_root || ! -d $handoff_root ]]; then
    fail_code REPORT_HANDOFF_UNSAFE '无法创建测试报告临时交接目录。'
  fi
  active_temp_dirs+=("$handoff_root")
  raw_report="$handoff_root/unprivileged-out/raw-report.json"
  staged_report="$handoff_root/root-staged/enriched-report.json"
  test_check_rc=0
  if bash "$internal_test_producer" "$raw_report" "$handoff_root"; then
    test_check_rc=0
  else
    test_check_rc=$?
  fi
  finalize_self_check_report_handoff \
    true \
    "$test_check_rc" \
    "$handoff_root" \
    "$raw_report" \
    "$staged_report" \
    "$expected_sb_uid" \
    "$test_uid" \
    "$test_gid" \
    "100000:65536" \
    "100000:65536"
  exit 0
fi

if [[ $action == status ]]; then
  show_status
  exit 0
fi

if [[ $action == preflight ]]; then
  emit_stage PREFLIGHT
  check_host_baseline
  info '基础宿主机部署预检已通过（静态预检不代表实机容器自检已通过）。'
  show_status
  exit 0
fi

if [[ $action == build-image ]]; then
  emit_stage PREFLIGHT
  check_host_baseline
  run_build_base_image
  exit 0
fi

if [[ $action == self-check ]]; then
  emit_stage PREFLIGHT
  check_host_baseline
  run_live_self_check "$install_report"
  if $install_report; then
    run_worker_unit_acceptance
  fi
  exit 0
fi

if [[ $action == uninstall ]]; then
  emit_stage PREFLIGHT
  info '正在检查并停止所有活跃或冻结中的受管沙盒容器…'
  emit_stage STOP_CONTAINERS
  stop_and_verify_zero_active_containers true

  emit_stage UNINSTALL
  info '容器已全部安全停止，正在移除 Sandbox Runtime Worker 服务与 Core 连接配置…'
  if [[ -e $systemd_dir/$stop_guard_service ]]; then
    systemctl disable --now "$stop_guard_service" >/dev/null 2>&1 || fail_code WORKER_START_FAILED '无法停止系统级 Worker 生命周期协调单元。'
  fi
  user_manager_bus_available=false
  if getent passwd "$sandbox_user" >/dev/null; then
    sb_uid=$(id -u "$sandbox_user")
    if [[ -S /run/user/$sb_uid/bus ]]; then
      user_manager_bus_available=true
      as_sandbox_user_systemctl daemon-reload || fail_code WORKER_START_FAILED '无法重新载入专用用户管理器中的 Worker 单元。'
      if [[ -f $systemd_user_dir/$worker_service && -f $systemd_user_dir/$worker_socket ]]; then
        as_sandbox_user_systemctl disable --now "$worker_socket" "$worker_service" >/dev/null 2>&1 || fail_code WORKER_START_FAILED '无法停止并禁用专用用户管理器中的 Worker 单元。'
      elif [[ -f $systemd_user_dir/$worker_service ]]; then
        as_sandbox_user_systemctl disable --now "$worker_service" >/dev/null 2>&1 || fail_code WORKER_START_FAILED '无法停止并禁用专用用户管理器中的 Worker 服务。'
      elif [[ -f $systemd_user_dir/$worker_socket ]]; then
        as_sandbox_user_systemctl disable --now "$worker_socket" >/dev/null 2>&1 || fail_code WORKER_START_FAILED '无法停止并禁用专用用户管理器中的 Worker Socket。'
      fi
    else
      user_manager_unit="user@"$sb_uid".service"
      user_manager_state=$(systemctl show "$user_manager_unit" --property=ActiveState --value 2>/dev/null || printf 'inactive')
      if [[ $user_manager_state == active || $user_manager_state == activating || $user_manager_state == deactivating ]]; then
        systemctl stop "$user_manager_unit" || fail_code WORKER_START_FAILED "无法安全停止 D-Bus 不可用的 $user_manager_unit。"
        for _ in {1..20}; do
          user_manager_state=$(systemctl show "$user_manager_unit" --property=ActiveState --value 2>/dev/null || printf 'unknown')
          [[ $user_manager_state == inactive || $user_manager_state == failed ]] && break
          sleep 0.25
        done
        [[ $user_manager_state == inactive || $user_manager_state == failed ]] || fail_code WORKER_START_FAILED "$user_manager_unit 未能停止，拒绝移除 Worker 单元。"
      fi
    fi
  fi
  if [[ -f $systemd_dir/$worker_service && -f $systemd_dir/$worker_socket ]]; then
    systemctl disable --now "$worker_socket" "$worker_service" >/dev/null 2>&1 || fail_code WORKER_START_FAILED '无法停止并禁用遗留系统级 Worker 单元。'
  elif [[ -f $systemd_dir/$worker_service ]]; then
    systemctl disable --now "$worker_service" >/dev/null 2>&1 || fail_code WORKER_START_FAILED '无法停止并禁用遗留系统级 Worker 服务。'
  elif [[ -f $systemd_dir/$worker_socket ]]; then
    systemctl disable --now "$worker_socket" >/dev/null 2>&1 || fail_code WORKER_START_FAILED '无法停止并禁用遗留系统级 Worker Socket。'
  fi
  rm -f -- "$runtime_root/home/.config/systemd/user/default.target.wants/$worker_service" \
    "$runtime_root/home/.config/systemd/user/sockets.target.wants/$worker_socket"
  rm -f -- "$systemd_dir/$stop_guard_service" "$systemd_dir/$worker_socket" "$systemd_dir/$worker_service" "$core_dropin_file" "$tmpfiles_conf"
  rm -f -- "$systemd_user_dir/$worker_service" "$systemd_user_dir/$worker_socket"
  if $user_manager_bus_available; then
    as_sandbox_user_systemctl daemon-reload || fail_code WORKER_START_FAILED '删除 Worker 单元后无法重新载入专用用户管理器。'
  fi
  rm -rf -- "$socket_dir" "$etc_dir"

  if getent passwd "$sandbox_user" >/dev/null; then
    sb_uid=$(id -u "$sandbox_user")
    rm -f -- "$systemd_dir/user@${sb_uid}.service.d/stardust-sandbox-delegate.conf"
    rmdir -- "$systemd_dir/user@${sb_uid}.service.d" 2>/dev/null || true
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
    info '正在平滑重启 stardust.service 以卸载 Worker Socket 配置（Core 普通功能继续可用）…'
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
      umount "$runtime_root" || fail_code UMOUNT_FAILED "无法卸载挂载点 $runtime_root，已停止清理数据。"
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
    info "已保留持久沙盒数据目录 $runtime_root 与账户 $sandbox_user（永久删除数据仅限宿主机人工操作）。"
  fi

  info 'Sandbox Runtime 已卸载完成。'
  exit 0
fi

# === Action: install or repair ===
emit_stage PREFLIGHT
check_host_baseline
node_bin=$(resolve_node24)

# Resolve defaults & persisted deployment metadata for idempotent retry / repair
if [[ $action == repair ]]; then
  getent passwd "$sandbox_user" >/dev/null || fail_code RUNTIME_NOT_INSTALLED "尚未检测到运行账户 $sandbox_user，请先执行安装。"
  info '正在收敛现有活跃沙盒容器以准备执行 Runtime 修复…'
  stop_and_verify_zero_active_containers true
  if [[ -f $deployment_meta_file && ! -L $deployment_meta_file ]]; then
    if [[ -z $storage_mode ]]; then
      storage_mode=$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d.get("storageMode",""))' "$deployment_meta_file" 2>/dev/null || :)
    fi
    if ((disk_limit_gb == 0)); then
      disk_limit_gb=$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); v=d.get("loopbackSizeGb",0); print(v if isinstance(v,int) else 0)' "$deployment_meta_file" 2>/dev/null || printf '0')
    fi
    if [[ -z $socket_activation ]]; then
      socket_activation=$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); v=d.get("socketActivation"); print("true" if v is True else ("false" if v is False else ""))' "$deployment_meta_file" 2>/dev/null || :)
    fi
  fi
  if [[ -z $socket_activation ]]; then
    if [[ -f $systemd_user_dir/$worker_socket ]]; then
      socket_activation=true
    else
      socket_activation=false
    fi
  fi
fi

if [[ -z $socket_activation ]]; then
  socket_activation=true
fi

if [[ -z $storage_mode ]]; then
  if ((disk_limit_gb > 0)); then
    storage_mode=loopback_image
  elif is_dedicated_mountpoint; then
    storage_mode=existing_mount
  else
    storage_mode=system_disk
  fi
fi

if [[ $action == install ]]; then
  emit_stage CONFIG
  info "确认部署配置：storageMode=$storage_mode, runtimeRoot=$runtime_root, socketActivation=$socket_activation"

  if [[ $storage_mode == existing_mount ]]; then
    ((disk_limit_gb == 0)) || fail_code INVALID_STORAGE_CONFIG 'existing_mount 模式不允许附加 --disk-limit-gb 回环镜像大小。'
    if ! is_dedicated_mountpoint; then
      fail_code MOUNTPOINT_REQUIRED "未在固定路径 $runtime_root 检测到有效的独立挂载点（与根分区或 Core 共享同一文件系统）；已阻止安装，拒绝静默回退至系统根磁盘。"
    fi
  elif [[ $storage_mode == loopback_image ]]; then
    ((disk_limit_gb >= 2 && disk_limit_gb <= 4096)) || fail_code INVALID_LOOPBACK_SIZE 'loopback_image 模式必须提供有效的整数 --disk-limit-gb 容量（>= 2 GiB）。'
    if ! check_loop_device_capability; then
      fail_code LOOPBACK_UNSUPPORTED '当前虚拟化环境（如非特权 LXC 容器或缺少 /dev/loop-control）不支持安全挂载 ext4 回环块设备；请改用独立挂载点模式（existing_mount）或系统磁盘模式（system_disk）。'
    fi
    if is_dedicated_mountpoint && ! is_loopback_mount_at_runtime; then
      fail_code EXISTING_MOUNT_CONFLICT "检测到 $runtime_root 已挂载非回环独立文件系统，拒绝覆盖或重新格式化现有挂载点；请改选 existing_mount 模式。"
    fi
    if [[ ! -f $loop_image ]]; then
      parent_vol_dir=$(dirname -- "$loop_image")
      install -d -o root -g root -m 0755 "$parent_vol_dir"
      avail_bytes=$(df -PB1 "$parent_vol_dir" | awk 'NR==2 {print $4}')
      [[ $avail_bytes =~ ^[0-9]+$ ]] || fail_code DISK_CHECK_FAILED "无法读取 $parent_vol_dir 所在分区剩余可用空间。"
      target_bytes=$((disk_limit_gb * 1024 * 1024 * 1024))
      min_host_headroom=$((2 * 1024 * 1024 * 1024))
      if ((avail_bytes < target_bytes + min_host_headroom)); then
        fail_code DISK_SPACE_INSUFFICIENT "所在分区剩余可用空间不足（当前可用 $((avail_bytes / 1024 / 1024 / 1024)) GiB，预分配 ${disk_limit_gb} GiB 卷并保留 2 GiB 安全余量共需 $((disk_limit_gb + 2)) GiB）。"
      fi
    fi
  elif [[ $storage_mode == system_disk ]]; then
    ((disk_limit_gb == 0)) || fail_code INVALID_STORAGE_CONFIG 'system_disk 模式不允许附加 --disk-limit-gb。'
    if is_dedicated_mountpoint; then
      fail_code EXISTING_MOUNT_CONFLICT "检测到 $runtime_root 已存在独立挂载点，系统不会删除或覆盖已有挂载点；请改选 existing_mount 模式。"
    fi
    info '警告：当前选用系统磁盘模式（无独立磁盘耗尽保护），仅限管理员技术验证，不会开放 Agent 自动执行。'
  fi
fi

ensure_required_packages

emit_stage ACCOUNT
info '配置独立低权限 Runtime 账户与受控 IPC 用户组…'
if ! getent group "$ipc_group" >/dev/null; then
  groupadd --system "$ipc_group"
fi

if ! getent passwd "$sandbox_user" >/dev/null; then
  useradd --system --user-group --home-dir "$runtime_root/home" --no-create-home --shell /usr/sbin/nologin "$sandbox_user"
fi

usermod -d "$runtime_root/home" -s /usr/sbin/nologin "$sandbox_user"
usermod -aG "$ipc_group" "$sandbox_user"
usermod -aG "$ipc_group" "$core_user"

sb_uid=$(id -u "$sandbox_user")
sb_gid=$(id -g "$sandbox_user")
[[ $sb_uid != 0 && $sb_uid != "$(id -u "$core_user")" ]] || fail_code INVALID_RUNTIME_USER 'stardust-sandbox 必须是与 stardust 不同的非 root 独立账户。'
if ! runuser -u "$sandbox_user" -- env PATH=/usr/local/bin:/usr/bin:/bin pasta --version >/dev/null 2>&1; then
  fail_code PASTA_UNAVAILABLE "非特权运行账户 $sandbox_user 无法执行 pasta（请检查 passt 软件包及二进制权限）。"
fi

emit_stage SUBID
info '校验并配置落在当前命名空间有效映射内的 subordinate UID/GID…'
if ! assigned_subuid=$(evaluate_or_apply_subid /etc/subuid /proc/self/uid_map apply "$sb_uid"); then
  fail_code LXC_SUBID_UNMAPPED '无法为 stardust-sandbox 配置有效的 /etc/subuid 映射范围。'
fi
if ! assigned_subgid=$(evaluate_or_apply_subid /etc/subgid /proc/self/gid_map apply "$sb_gid"); then
  fail_code LXC_SUBID_UNMAPPED '无法为 stardust-sandbox 配置有效的 /etc/subgid 映射范围。'
fi
info "已确认从属 ID 范围：subuid=$assigned_subuid, subgid=$assigned_subgid"

emit_stage STORAGE
info "配置 Runtime 存储目录与保护边界（模式：$storage_mode）…"
install -d -o root -g root -m 0755 "$runtime_root"

if [[ $storage_mode == existing_mount ]]; then
  if ! is_dedicated_mountpoint; then
    fail_code MOUNTPOINT_REQUIRED "未在 $runtime_root 检测到独立挂载点，已拒绝回退至系统磁盘。"
  fi
elif [[ $storage_mode == loopback_image ]]; then
  if is_dedicated_mountpoint && is_loopback_mount_at_runtime; then
    info "检测到 $runtime_root 回环数据卷已处于挂载状态，保留现有文件系统与持久化数据。"
  else
    check_loop_device_capability || fail_code LOOPBACK_UNSUPPORTED '当前环境不支持挂载 ext4 回环设备。'
    parent_vol_dir=$(dirname -- "$loop_image")
    install -d -o root -g root -m 0755 "$parent_vol_dir"

    if [[ -f $loop_image ]]; then
      [[ ! -L $loop_image ]] || fail_code UNSAFE_LOOPBACK_IMAGE "回环镜像路径 $loop_image 不得为符号链接。"
      existing_size=$(stat -c %s "$loop_image")
      existing_alloc=$(( $(stat -c %b "$loop_image") * 512 ))
      if ((existing_alloc < existing_size)); then
        fail_code SPARSE_LOOPBACK_DETECTED "检测到已有回环镜像 $loop_image 为稀疏文件（已分配 ${existing_alloc}B < 标称 ${existing_size}B），拒绝挂载。"
      fi
      if [[ $(blkid -o value -s TYPE "$loop_image" 2>/dev/null || :) != ext4 ]]; then
        info "检测到未格式化的预分配镜像文件 $loop_image，正在初始化 ext4 文件系统…"
        mkfs.ext4 -q -F -m 0 -E nodiscard -L stardust-sbx "$loop_image"
      fi
    else
      ((disk_limit_gb >= 2)) || fail_code INVALID_LOOPBACK_SIZE '创建新回环卷需指定有效的容量（GiB）。'
      target_bytes=$((disk_limit_gb * 1024 * 1024 * 1024))
      min_host_headroom=$((2 * 1024 * 1024 * 1024))
      avail_bytes=$(df -PB1 "$parent_vol_dir" | awk 'NR==2 {print $4}')
      [[ $avail_bytes =~ ^[0-9]+$ ]] || fail_code DISK_CHECK_FAILED "无法读取 $parent_vol_dir 所在分区剩余空间。"
      if ((avail_bytes < target_bytes + min_host_headroom)); then
        fail_code DISK_SPACE_INSUFFICIENT "所在分区剩余可用空间不足（需至少 $((disk_limit_gb + 2)) GiB）。"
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
        fail_code SPARSE_LOOPBACK_DETECTED "底层文件系统未实际预分配足够物理块（allocated=${actual_alloc}B < ${target_bytes}B），请改用独立挂载点模式。"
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
    systemctl enable --now "$mount_unit" || fail_code LOOPBACK_MOUNT_FAILED "挂载独立回环卷 $mount_unit 失败。"
  fi
fi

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

emit_stage WORKER
info '配置受控 Unix Socket 鉴权凭据、用户级 cgroup v2 委派与 Worker systemd 单元…'
install -d -o root -g root -m 0755 "$systemd_dir/user@${sb_uid}.service.d"
cat > "$systemd_dir/user@${sb_uid}.service.d/stardust-sandbox-delegate.conf" <<'EOF'
[Service]
Delegate=cpu cpuset io memory pids
EOF

install -d -o root -g "$ipc_group" -m 0750 "$etc_dir"
if [[ ! -f $token_file || -L $token_file ]]; then
  rm -f -- "$token_file"
  (
    umask 0027
    python3 -c 'import secrets; print(secrets.token_hex(32))' > "$token_file"
  )
fi
chown root:"$ipc_group" "$token_file"
chmod 0640 "$token_file"

python3 - "$deployment_meta_file" "$storage_mode" "$disk_limit_gb" "$socket_activation" "$runtime_root" <<'PYMETA'
import datetime, json, os, sys
meta_path, s_mode, disk_gb, sock_act, rt_root = sys.argv[1:6]
now = datetime.datetime.now(datetime.timezone.utc).isoformat()
prev = {}
if os.path.isfile(meta_path) and not os.path.islink(meta_path):
    try:
        prev = json.load(open(meta_path, "r", encoding="utf-8"))
    except Exception:
        prev = {}
payload = {
    "format": 1,
    "storageMode": s_mode,
    "loopbackSizeGb": int(disk_gb) if int(disk_gb) > 0 else prev.get("loopbackSizeGb"),
    "socketActivation": sock_act == "true",
    "runtimeRoot": rt_root,
    "installedAt": prev.get("installedAt") or now,
    "updatedAt": now,
}
with open(meta_path + ".tmp", "w", encoding="utf-8") as fh:
    json.dump(payload, fh, ensure_ascii=False, indent=2)
    fh.write("\n")
    fh.flush()
    os.fsync(fh.fileno())
os.replace(meta_path + ".tmp", meta_path)
PYMETA
chown root:"$ipc_group" "$deployment_meta_file"
chmod 0640 "$deployment_meta_file"

requires_mount_line=""
if command -v mountpoint >/dev/null && mountpoint -q "$runtime_root"; then
  requires_mount_line="RequiresMountsFor=$runtime_root"
fi

install_bin=$(command -v install 2>/dev/null || printf '/usr/bin/install')
install -d -o root -g root -m 0755 "$systemd_user_dir"

# Ensure /run/stardust-sandbox is owned by stardust-sandbox:stardust-sandbox-ipc (2750) across boots,
# socket activation restarts, and worker idle-exits — NEVER 0750 root:root (which blocks Core `stardust` with EACCES)
# and NEVER tied to a service RuntimeDirectory without preservation (which would unlink worker.sock on idle exit).
install -d -o root -g root -m 0755 /etc/tmpfiles.d
cat > "$tmpfiles_conf" <<EOF
d $socket_dir 2750 $sandbox_user $ipc_group -
EOF
chmod 0644 "$tmpfiles_conf"
if command -v systemd-tmpfiles >/dev/null; then
  systemd-tmpfiles --create "$tmpfiles_conf" >/dev/null 2>&1 || true
fi
"$install_bin" -d -o "$sandbox_user" -g "$ipc_group" -m 2750 "$socket_dir"
chown "$sandbox_user:$ipc_group" "$socket_dir"
chmod 2750 "$socket_dir"

idle_arg=""
if [[ $socket_activation == true ]]; then
  idle_arg=" --idle-exit-ms 300000"
  cat > "$systemd_user_dir/$worker_socket" <<EOF
[Unit]
Description=Stardust Sandbox Runtime Worker Unix Socket
ConditionPathExists=$stardust_root/current/apps/server/dist/sandbox-worker.js

[Socket]
ListenStream=$socket_path
DirectoryMode=2750
SocketMode=0660
SocketUser=$sandbox_user
SocketGroup=$ipc_group
RemoveOnStop=yes
Service=$worker_service

[Install]
WantedBy=sockets.target
EOF
else
  as_sandbox_user_systemctl disable --now "$worker_socket" >/dev/null 2>&1 || true
  rm -f -- "$systemd_user_dir/$worker_socket"
fi

user_service_partof=""
if [[ $socket_activation == true ]]; then
  user_service_partof="PartOf=$worker_socket"
fi
cat > "$systemd_user_dir/$worker_service" <<EOF
[Unit]
Description=Stardust Sandbox Runtime Worker (Rootless Podman Bridge)
After=network.target
$user_service_partof
ConditionPathExists=$stardust_root/current/apps/server/dist/sandbox-worker.js

[Service]
Type=simple
WorkingDirectory=$stardust_root/current
UMask=0007
Environment=PATH=/usr/local/bin:/usr/bin:/bin
Environment=HOME=$runtime_root/home
Environment=XDG_RUNTIME_DIR=$xdg_runtime_dir
Environment=DBUS_SESSION_BUS_ADDRESS=unix:path=$xdg_runtime_dir/bus
Environment=XDG_DATA_HOME=$runtime_root/xdg-data
Environment=XDG_CONFIG_HOME=$runtime_root/xdg-config
Environment=TMPDIR=$runtime_root/tmp
Environment=STARDUST_SANDBOX_SOCKET=$socket_path
Environment=STARDUST_SANDBOX_TOKEN_FILE=$token_file
Environment=STARDUST_SANDBOX_RUNTIME_ROOT=$runtime_root
Environment=STARDUST_SANDBOX_RUNROOT=$podman_runroot
Environment=STARDUST_SANDBOX_MOUNT_PARENT=$stardust_root/shared/storage
Environment=STARDUST_SANDBOX_FORBIDDEN_CORE_ROOT=$stardust_root/shared
PrivateTmp=yes
Delegate=cpu memory pids
KillMode=control-group
TimeoutStopSec=30s
Restart=on-failure
RestartSec=2s
ExecStart=$node_bin --experimental-sqlite $stardust_root/current/apps/server/dist/sandbox-worker.js${idle_arg}
ExecStop=$node_bin --experimental-sqlite $stardust_root/current/apps/server/dist/sandbox-worker.js --stop-active-containers

[Install]
WantedBy=default.target
EOF

user_start_unit="$worker_service"
core_stop_worker_commands="ExecStop=+/usr/sbin/runuser -u $sandbox_user -- /usr/bin/env XDG_RUNTIME_DIR=$xdg_runtime_dir DBUS_SESSION_BUS_ADDRESS=unix:path=$xdg_runtime_dir/bus /usr/bin/systemctl --user stop $worker_service"
guard_stop_worker_commands="ExecStop=/usr/sbin/runuser -u $sandbox_user -- /usr/bin/env XDG_RUNTIME_DIR=$xdg_runtime_dir DBUS_SESSION_BUS_ADDRESS=unix:path=$xdg_runtime_dir/bus /usr/bin/systemctl --user stop $worker_service"
if [[ $socket_activation == true ]]; then
  user_start_unit="$worker_socket"
  core_stop_worker_commands="ExecStop=+/usr/sbin/runuser -u $sandbox_user -- /usr/bin/env XDG_RUNTIME_DIR=$xdg_runtime_dir DBUS_SESSION_BUS_ADDRESS=unix:path=$xdg_runtime_dir/bus /usr/bin/systemctl --user stop $worker_socket
ExecStop=+/usr/sbin/runuser -u $sandbox_user -- /usr/bin/env XDG_RUNTIME_DIR=$xdg_runtime_dir DBUS_SESSION_BUS_ADDRESS=unix:path=$xdg_runtime_dir/bus /usr/bin/systemctl --user stop $worker_service"
  guard_stop_worker_commands="ExecStop=/usr/sbin/runuser -u $sandbox_user -- /usr/bin/env XDG_RUNTIME_DIR=$xdg_runtime_dir DBUS_SESSION_BUS_ADDRESS=unix:path=$xdg_runtime_dir/bus /usr/bin/systemctl --user stop $worker_socket
ExecStop=/usr/sbin/runuser -u $sandbox_user -- /usr/bin/env XDG_RUNTIME_DIR=$xdg_runtime_dir DBUS_SESSION_BUS_ADDRESS=unix:path=$xdg_runtime_dir/bus /usr/bin/systemctl --user stop $worker_service"
fi

# Start the Worker before Core becomes available. Core's synchronous ExecStop
# stops the user unit while Core is still in its controlled shutdown phase.
# The guard repeats that stop as an idempotent shutdown fallback and keeps the
# dedicated user manager alive until Worker cleanup has completed.
cat > "$systemd_dir/$stop_guard_service" <<EOF
[Unit]
Description=Coordinate Stardust Sandbox Worker with the system Stardust Core service
PartOf=stardust.service
Before=stardust.service
After=user@${sb_uid}.service network.target
Requires=user@${sb_uid}.service
ConditionPathExists=$stardust_root/current/apps/server/dist/sandbox-worker.js
$requires_mount_line

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/runuser -u $sandbox_user -- /usr/bin/env XDG_RUNTIME_DIR=$xdg_runtime_dir DBUS_SESSION_BUS_ADDRESS=unix:path=$xdg_runtime_dir/bus /usr/bin/systemctl --user start $user_start_unit
$guard_stop_worker_commands
TimeoutStartSec=30s
TimeoutStopSec=45s

[Install]
WantedBy=multi-user.target
EOF

# Core drop-in: preserves User=stardust, Group=stardust, Delegate=no,
# CapabilityBoundingSet=CAP_NET_BIND_SERVICE, KillMode=control-group, and empty EnvironmentFiles!
install -d -o root -g root -m 0755 "$core_dropin_dir"
wants_units="$stop_guard_service"

new_dropin_content="[Unit]
Wants=$wants_units

[Service]
SupplementaryGroups=$ipc_group
Environment=STARDUST_SANDBOX_SOCKET=$socket_path
Environment=STARDUST_SANDBOX_TOKEN_FILE=$token_file
Environment=STARDUST_SANDBOX_USER=$sandbox_user
Environment=STARDUST_SANDBOX_UID=$sb_uid
$core_stop_worker_commands
TimeoutStopSec=60s"

dropin_changed=true
if [[ -f $core_dropin_file ]] && [[ "$(cat "$core_dropin_file")" == "$new_dropin_content" ]]; then
  dropin_changed=false
fi
printf '%s\n' "$new_dropin_content" > "$core_dropin_file"
chmod 0644 "$core_dropin_file"

emit_stage START
info '启动并检测 Runtime Worker 与 Core 受控通信桥接…'
systemctl daemon-reload
loginctl enable-linger "$sandbox_user"
systemctl start "user@${sb_uid}.service" || info "提示：user@${sb_uid}.service 启动受限，Worker 将自动评估 cgroup 状态。"
for _ in {1..20}; do
  [[ -S $xdg_runtime_dir/bus ]] && break
  sleep 0.25
done
[[ -S $xdg_runtime_dir/bus ]] || fail_code WORKER_START_FAILED "专用账户 user@${sb_uid}.service D-Bus 未就绪，无法启动委派 Worker。"
as_sandbox_user_systemctl daemon-reload || fail_code WORKER_START_FAILED '无法重新载入 stardust-sandbox 用户级 systemd 单元。'
user_cg_ctrls="/sys/fs/cgroup/user.slice/user-${sb_uid}.slice/user@${sb_uid}.service/cgroup.controllers"
if [[ -r $user_cg_ctrls ]] && ! grep -qw cpu "$user_cg_ctrls"; then
  active_sbx=$(runuser -u "$sandbox_user" -- env \
    HOME="$runtime_root/home" \
    XDG_RUNTIME_DIR="$xdg_runtime_dir" \
    XDG_DATA_HOME="$runtime_root/xdg-data" \
    XDG_CONFIG_HOME="$runtime_root/xdg-config" \
    TMPDIR="$runtime_root/tmp" \
    podman --events-backend=file --syslog=false --root "$runtime_root/graphroot" --runroot "$podman_runroot" ps --all --filter status=running --filter status=paused -q 2>/dev/null || :)
  if [[ -z ${active_sbx//[[:space:]]/} ]]; then
    systemctl restart "user@${sb_uid}.service" >/dev/null 2>&1 || true
  fi
fi

reset_failed_sandbox_units_safely

# Remove the previous system-manager Worker units only after their ExecStop
# converged active containers. Their names are reused by the user manager.
systemctl disable --now "$worker_socket" "$worker_service" "$stop_guard_service" >/dev/null 2>&1 || true
legacy_worker_state=$(systemctl show "$worker_service" --property=ActiveState --value 2>/dev/null || printf 'inactive')
legacy_worker_pid=$(systemctl show "$worker_service" --property=MainPID --value 2>/dev/null || printf '0')
if [[ $legacy_worker_pid != 0 || $legacy_worker_state == active || $legacy_worker_state == activating || $legacy_worker_state == deactivating ]]; then
  fail_code WORKER_START_FAILED "旧系统级 Worker 未确认停止（ActiveState=$legacy_worker_state, MainPID=$legacy_worker_pid），拒绝移除旧单元定义。"
fi
rm -f -- "$systemd_dir/$worker_service" "$systemd_dir/$worker_socket"
systemctl daemon-reload

if [[ $socket_activation == true ]]; then
  as_sandbox_user_systemctl disable "$worker_service" >/dev/null 2>&1 || true
  if ! as_sandbox_user_systemctl enable --now "$worker_socket"; then
    unit_brief=$(summarize_sandbox_worker_unit_state)
    dump_sandbox_worker_systemd_diagnostics
    fail_code WORKER_START_FAILED "启动 stardust-sandbox-worker.socket 失败。${unit_brief:+ $unit_brief}"
  fi
else
  as_sandbox_user_systemctl disable "$worker_socket" >/dev/null 2>&1 || true
  if ! as_sandbox_user_systemctl enable --now "$worker_service"; then
    unit_brief=$(summarize_sandbox_worker_unit_state)
    dump_sandbox_worker_systemd_diagnostics
    fail_code WORKER_START_FAILED "启动 stardust-sandbox-worker.service 失败。${unit_brief:+ $unit_brief}"
  fi
fi
if ! systemctl enable --now "$stop_guard_service"; then
  fail_code WORKER_START_FAILED "启动 Core 与专用用户级 Worker 生命周期协调单元失败。"
fi

if systemctl is-active --quiet stardust.service; then
  ipc_gid=$(getent group "$ipc_group" | cut -d: -f3)
  core_pid=$(systemctl show stardust.service --property=MainPID --value 2>/dev/null || printf '0')
  core_has_env=false
  core_has_ipc_gid=false
  if [[ $core_pid =~ ^[0-9]+$ ]] && ((core_pid > 1)) && [[ -r /proc/$core_pid/environ ]]; then
    if tr '\0' '\n' < "/proc/$core_pid/environ" | grep -Fxq "STARDUST_SANDBOX_SOCKET=$socket_path"; then
      core_has_env=true
    fi
    if [[ -n $ipc_gid && -r /proc/$core_pid/status ]]; then
      if awk '/^Groups:/ { for (i = 2; i <= NF; i++) if ($i == "'"$ipc_gid"'") found = 1 } END { exit(found ? 0 : 1) }' "/proc/$core_pid/status"; then
        core_has_ipc_gid=true
      fi
    fi
  fi
  if [[ $dropin_changed == true || $core_has_env == false || $core_has_ipc_gid == false || $action == repair ]]; then
    info '正在平滑重启 stardust.service 以加载 Worker Socket 组权限并同步目录 ACL…'
    systemctl restart stardust.service || fail_code CORE_RESTART_FAILED '重启 stardust.service 失败。'
  fi
fi

# Ensure socket unit / service is active after Core restart and socket directory retains IPC group traversal
if [[ $socket_activation == true ]]; then
  if ! as_sandbox_user_systemctl is-active --quiet "$worker_socket"; then
    if as_sandbox_user_systemctl is-failed --quiet "$worker_service" 2>/dev/null && [[ $(as_sandbox_user_systemctl show "$worker_service" --property=MainPID --value 2>/dev/null || printf '0') == 0 ]]; then
      as_sandbox_user_systemctl reset-failed "$worker_service" >/dev/null 2>&1 || true
    fi
    if as_sandbox_user_systemctl is-failed --quiet "$worker_socket" 2>/dev/null; then
      as_sandbox_user_systemctl reset-failed "$worker_socket" >/dev/null 2>&1 || true
    fi
    if ! as_sandbox_user_systemctl start "$worker_socket"; then
      unit_brief=$(summarize_sandbox_worker_unit_state)
      dump_sandbox_worker_systemd_diagnostics
      fail_code WORKER_START_FAILED "重启后恢复 stardust-sandbox-worker.socket 失败。${unit_brief:+ $unit_brief}"
    fi
  fi
else
  if ! as_sandbox_user_systemctl is-active --quiet "$worker_service"; then
    if as_sandbox_user_systemctl is-failed --quiet "$worker_service" 2>/dev/null && [[ $(as_sandbox_user_systemctl show "$worker_service" --property=MainPID --value 2>/dev/null || printf '0') == 0 ]]; then
      as_sandbox_user_systemctl reset-failed "$worker_service" >/dev/null 2>&1 || true
    fi
    if ! as_sandbox_user_systemctl start "$worker_service"; then
      unit_brief=$(summarize_sandbox_worker_unit_state)
      dump_sandbox_worker_systemd_diagnostics
      fail_code WORKER_START_FAILED "重启后恢复 stardust-sandbox-worker.service 失败。${unit_brief:+ $unit_brief}"
    fi
  fi
fi

# Wait up to 10s for worker.sock to appear
for _ in {1..20}; do
  if [[ -S $socket_path ]]; then
    break
  fi
  sleep 0.5
done
if [[ ! -S $socket_path ]]; then
  unit_brief=$(summarize_sandbox_worker_unit_state)
  dump_sandbox_worker_systemd_diagnostics
  fail_code WORKER_SOCKET_MISSING "Worker Unix Socket ($socket_path) 未能在预期时间内就绪。${unit_brief:+ $unit_brief}"
fi
chown "$sandbox_user:$ipc_group" "$socket_dir"
chmod 2750 "$socket_dir"

# End-to-end verification as Core service user (`stardust`): proves SupplementaryGroups / `/etc/group`,
# `/run/stardust-sandbox` traversal, `ipc.token` read access, systemd Socket Activation FD passing, and Worker RPC health!
info "正在以 Core 账户 ($core_user) 校验受控 Worker Unix Socket 实际握手与探测状态…"
bridge_check_err=""
if ! bridge_check_err=$(runuser -u "$core_user" -- env \
  STARDUST_STORAGE_ROOT="$stardust_root/shared" \
  STARDUST_SANDBOX_SOCKET="$socket_path" \
  STARDUST_SANDBOX_TOKEN_FILE="$token_file" \
  "$node_bin" --experimental-sqlite --input-type=module -e '
    import { pathToFileURL } from "node:url";
    const mod = await import(pathToFileURL(process.argv[1]).href);
    const client = new mod.WorkerSandboxRuntimeClient({
      durableRuntimeRoot: process.argv[2],
      socketPath: process.argv[3],
      tokenFilePath: process.argv[4],
    });
    const caps = await client.probe({ mode: "lightweight" });
    if (!caps.workerBridge.connected) {
      const msg = caps.failureReasons[0]?.message || "Worker Unix Socket 握手失败";
      console.error(msg);
      process.exit(1);
    }
    console.log(`workerPid=${caps.workerBridge.workerPid} socketActivation=${caps.workerBridge.socketActivation}`);
  ' "$stardust_root/current/apps/server/dist/sandbox-worker-client.js" "$stardust_root/shared" "$socket_path" "$token_file" 2>&1); then
  unit_brief=$(summarize_sandbox_worker_unit_state)
  dump_sandbox_worker_systemd_diagnostics
  bridge_check_clean=$(printf '%s' "$bridge_check_err" | tr '\r\n' '  ' | sed -E 's/[[:space:]]+/ /g' | cut -c1-160)
  fail_code WORKER_BRIDGE_CHECK_FAILED "Core ($core_user) 无法通过 $socket_path 连接 Sandbox Worker：${bridge_check_clean:-请检查服务日志}${unit_brief:+ $unit_brief}"
fi
info "Worker 通信桥接验证通过（$bridge_check_err）。"

if $build_base_image; then
  run_build_base_image
fi

if $run_self_check; then
  run_live_self_check true
  run_worker_unit_acceptance
fi

if $run_worker_unit_check; then
  run_worker_unit_acceptance
fi

info '部署步骤已完成，当前运行状态如下：'
show_status
