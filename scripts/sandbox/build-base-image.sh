#!/usr/bin/env bash
# Build the official Stardust Sandbox S1 Debian 13 slim OCI image in Rootless Podman.
# Usage (run as the unprivileged sandbox runtime user, NOT root):
#   bash scripts/sandbox/build-base-image.sh [--tag localhost/stardust-sandbox-base:debian13-s1]
set -Eeuo pipefail

IMAGE_TAG="${STARDUST_SANDBOX_BASE_IMAGE:-localhost/stardust-sandbox-base:debian13-s1}"
ALLOW_ROOT=false

while (($#)); do
  case "$1" in
    --tag)
      shift
      (($#)) || { echo "错误：--tag 需要镜像标签参数。" >&2; exit 1; }
      IMAGE_TAG="$1"
      ;;
    --allow-root-build)
      ALLOW_ROOT=true
      ;;
    *)
      echo "用法：bash scripts/sandbox/build-base-image.sh [--tag <image-tag>]" >&2
      exit 1
      ;;
  esac
  shift
done

if [[ $(uname -s) != "Linux" ]]; then
  echo "错误：Stardust Sandbox OCI 基础镜像构建需要 Linux + Rootless Podman 环境。" >&2
  exit 1
fi

if [[ $(id -u) == "0" ]] && ! $ALLOW_ROOT; then
  echo "错误：禁止默认以 root 构建沙盒镜像；请切换到对应的非特权 Rootless Podman 运行账户执行。" >&2
  exit 1
fi

IS_UNPRIV_INTERNAL_TEST=false
if [[ ${STARDUST_SANDBOX_INTERNAL_TEST:-} == 1 && $(id -u) != 0 ]]; then
  IS_UNPRIV_INTERNAL_TEST=true
fi

PODMAN_BIN=""
if [[ $IS_UNPRIV_INTERNAL_TEST == true && -n ${STARDUST_SANDBOX_TEST_PODMAN_BIN:-} && -x ${STARDUST_SANDBOX_TEST_PODMAN_BIN} ]]; then
  PODMAN_BIN="${STARDUST_SANDBOX_TEST_PODMAN_BIN}"
else
  for candidate in /usr/bin/podman /usr/local/bin/podman; do
    if [[ -x "$candidate" ]]; then
      PODMAN_BIN="$candidate"
      break
    fi
  done
fi
if [[ -z "$PODMAN_BIN" ]]; then
  echo "错误：未找到 /usr/bin/podman 或 /usr/local/bin/podman，请先安装 podman 与 uidmap。" >&2
  exit 1
fi

PASTA_BIN=""
if [[ $IS_UNPRIV_INTERNAL_TEST == true && -n ${STARDUST_SANDBOX_TEST_PASTA_BIN:-} && -x ${STARDUST_SANDBOX_TEST_PASTA_BIN} ]]; then
  PASTA_BIN="${STARDUST_SANDBOX_TEST_PASTA_BIN}"
else
  for candidate in /usr/bin/pasta /bin/pasta /usr/local/bin/pasta "$(command -v pasta 2>/dev/null || true)"; do
    if [[ -n "$candidate" && -x "$candidate" ]] && "$candidate" --version >/dev/null 2>&1; then
      PASTA_BIN="$candidate"
      break
    fi
  done
fi
if [[ -z "$PASTA_BIN" ]]; then
  echo "错误：未找到可用的 pasta 可执行文件（Podman 5.x Rootless 默认网络后端，由 Debian passt 软件包提供）；请执行「修复 Runtime」或安装 passt 软件包，严禁共享宿主机网络命名空间。" >&2
  exit 1
fi

if [[ $IS_UNPRIV_INTERNAL_TEST != true || ${STARDUST_SANDBOX_TEST_SKIP_TUN_CHECK:-} != 1 ]]; then
  if [[ ! -c /dev/net/tun ]]; then
    echo "错误：未检测到 /dev/net/tun 字符设备，pasta 无法配置镜像构建容器网络命名空间。若运行在 PVE 非特权 LXC 中，请在外层宿主机为该容器直通 /dev/net/tun（如 dev0: /dev/net/tun 或 lxc.cgroup2.devices.allow: c 10:200 rwm + lxc.mount.entry），严禁共享宿主机网络命名空间绕过隔离。" >&2
    exit 1
  fi
  if command -v python3 >/dev/null 2>&1; then
    if ! tun_open_err="$(python3 -c '
import os, stat, sys
try:
    fd = os.open("/dev/net/tun", os.O_RDWR | getattr(os, "O_NONBLOCK", 0))
    st = os.fstat(fd)
    os.close(fd)
    if not stat.S_ISCHR(st.st_mode):
        print("NOT_CHAR_DEVICE", end="")
        sys.exit(1)
except OSError as exc:
    print(f"{exc.strerror or exc} (errno={exc.errno})", end="")
    sys.exit(1)
' 2>&1)"; then
      echo "错误：无法读写打开 /dev/net/tun（${tun_open_err}），pasta 无法创建构建期网络接口。若运行在 PVE 非特权 LXC 中，请在外层宿主机确认已放行 c 10:200 rwm 且 /dev/net/tun 权限为 0666，严禁共享宿主机网络命名空间绕过隔离。" >&2
      exit 1
    fi
  elif [[ ! -r /dev/net/tun || ! -w /dev/net/tun ]]; then
    echo "错误：当前非特权账户对 /dev/net/tun 缺少读写权限（需 0666），pasta 无法创建构建期网络接口。" >&2
    exit 1
  fi
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
if [[ -d "${SCRIPT_DIR}/../containers/sandbox-base" ]]; then
  CONTEXT_DIR="$(cd -- "${SCRIPT_DIR}/../containers/sandbox-base" && pwd -P)"
elif [[ -d "${SCRIPT_DIR}/../../containers/sandbox-base" ]]; then
  CONTEXT_DIR="$(cd -- "${SCRIPT_DIR}/../../containers/sandbox-base" && pwd -P)"
else
  echo "错误：未找到容器镜像构建目录 containers/sandbox-base。" >&2
  exit 1
fi

PODMAN_GLOBAL_ARGS=(--events-backend=file --syslog=false)
if [[ -n "${STARDUST_SANDBOX_RUNTIME_ROOT:-}" ]]; then
  EFFECTIVE_RUNROOT="${STARDUST_SANDBOX_RUNROOT:-${STARDUST_SANDBOX_RUNTIME_ROOT}/runroot}"
  mkdir -p "${STARDUST_SANDBOX_RUNTIME_ROOT}"/{graphroot,home,xdg-data,xdg-config,tmp} "${EFFECTIVE_RUNROOT}"
  chmod 0700 "${STARDUST_SANDBOX_RUNTIME_ROOT}" "${STARDUST_SANDBOX_RUNTIME_ROOT}"/{graphroot,home,xdg-data,xdg-config,tmp} "${EFFECTIVE_RUNROOT}"
  export HOME="${STARDUST_SANDBOX_RUNTIME_ROOT}/home"
  export XDG_DATA_HOME="${STARDUST_SANDBOX_RUNTIME_ROOT}/xdg-data"
  export XDG_CONFIG_HOME="${STARDUST_SANDBOX_RUNTIME_ROOT}/xdg-config"
  export TMPDIR="${STARDUST_SANDBOX_RUNTIME_ROOT}/tmp"
  PODMAN_GLOBAL_ARGS+=(
    --root "${STARDUST_SANDBOX_RUNTIME_ROOT}/graphroot"
    --runroot "${EFFECTIVE_RUNROOT}"
  )
elif [[ -n "${STARDUST_SANDBOX_RUNROOT:-}" ]]; then
  mkdir -p "${STARDUST_SANDBOX_RUNROOT}"
  chmod 0700 "${STARDUST_SANDBOX_RUNROOT}"
  PODMAN_GLOBAL_ARGS+=(--runroot "${STARDUST_SANDBOX_RUNROOT}")
fi

echo "[Stardust Sandbox] 正在使用 Rootless Podman 构建基础镜像：${IMAGE_TAG}"
"$PODMAN_BIN" "${PODMAN_GLOBAL_ARGS[@]}" build \
  --pull=missing \
  --layers=true \
  --file "${CONTEXT_DIR}/Containerfile" \
  --tag "${IMAGE_TAG}" \
  "${CONTEXT_DIR}"

IMAGE_INFO="$("$PODMAN_BIN" "${PODMAN_GLOBAL_ARGS[@]}" image inspect --format 'sha256:{{.Id}} size={{.Size}}' -- "${IMAGE_TAG}")"
echo "[Stardust Sandbox] 构建完成：${IMAGE_TAG} (${IMAGE_INFO})"

# Warm up Rootless Podman user-namespace layer mapping (`keep-id:uid=1000,gid=1000`) immediately after build.
# On hosts where native overlay lacks kernel idmapped mounts (`Supports shifting: false`, e.g. PVE unprivileged LXC),
# the first `container create --userns keep-id:uid=1000,gid=1000` materializes the uid/gid-shifted image layer in
# `containers/storage` (~100s+ on low-power CPUs), which subsequent sandbox creations can reuse in <1s.
# Strictly creates and deletes an unmanaged temporary container WITHOUT starting it, WITHOUT executing code,
# and WITHOUT creating persistent volumes; PodmanRuntime still retains the 300s create budget as a hard fallback.
echo "[Stardust Sandbox] 正在初始化镜像用户命名空间映射（keep-id:uid=1000,gid=1000，低性能存储首次准备可能需要 1–3 分钟）…"
WARMUP_CONTAINER="stardust-image-warmup-$$-$(date +%s)"
WARMUP_START_EPOCH="$(date +%s)"
cleanup_warmup_container() {
  if [[ -n "${WARMUP_CONTAINER:-}" ]]; then
    "$PODMAN_BIN" "${PODMAN_GLOBAL_ARGS[@]}" container rm -f -- "$WARMUP_CONTAINER" >/dev/null 2>&1 || true
  fi
}
trap cleanup_warmup_container EXIT INT TERM

WARMUP_CREATE_CMD=(
  "$PODMAN_BIN" "${PODMAN_GLOBAL_ARGS[@]}"
  container create
  --name "$WARMUP_CONTAINER"
  --hostname sandbox
  --network none
  --userns keep-id:uid=1000,gid=1000
  --user 1000:1000
  --workdir /home/agent
  --cap-drop ALL
  --security-opt no-new-privileges
  -- "${IMAGE_TAG}"
)
WARMUP_RC=0
if command -v timeout >/dev/null 2>&1; then
  if timeout --kill-after=15s 300s "${WARMUP_CREATE_CMD[@]}" >/dev/null; then
    WARMUP_RC=0
  else
    WARMUP_RC=$?
  fi
else
  if "${WARMUP_CREATE_CMD[@]}" >/dev/null; then
    WARMUP_RC=0
  else
    WARMUP_RC=$?
  fi
fi

if ((WARMUP_RC != 0)); then
  "$PODMAN_BIN" "${PODMAN_GLOBAL_ARGS[@]}" container rm -f -- "$WARMUP_CONTAINER" >/dev/null 2>&1 || true
  WARMUP_CONTAINER=""
  trap - EXIT INT TERM
  if ((WARMUP_RC == 124 || WARMUP_RC == 137)); then
    echo "错误：初始化镜像用户命名空间映射（keep-id:uid=1000,gid=1000）超过 300 秒超时上限，预热临时容器已清理。" >&2
  else
    echo "错误：初始化镜像用户命名空间映射失败（退出码 ${WARMUP_RC}），预热临时容器已清理。" >&2
  fi
  exit "$WARMUP_RC"
fi

if ! "$PODMAN_BIN" "${PODMAN_GLOBAL_ARGS[@]}" container rm -f -- "$WARMUP_CONTAINER" >/dev/null; then
  echo "错误：删除镜像映射预热临时容器 ${WARMUP_CONTAINER} 失败。" >&2
  exit 1
fi
if "$PODMAN_BIN" "${PODMAN_GLOBAL_ARGS[@]}" container exists -- "$WARMUP_CONTAINER" >/dev/null 2>&1; then
  echo "错误：镜像映射预热临时容器 ${WARMUP_CONTAINER} 清理未完成。" >&2
  exit 1
fi
WARMUP_CONTAINER=""
trap - EXIT INT TERM
WARMUP_ELAPSED=$(( $(date +%s) - WARMUP_START_EPOCH ))
echo "[Stardust Sandbox] 镜像用户命名空间映射初始化完成（耗时 ${WARMUP_ELAPSED}s，预热临时容器已清理）。"
