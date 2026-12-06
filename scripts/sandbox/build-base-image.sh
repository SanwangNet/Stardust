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

PODMAN_BIN=""
for candidate in /usr/bin/podman /usr/local/bin/podman; do
  if [[ -x "$candidate" ]]; then
    PODMAN_BIN="$candidate"
    break
  fi
done
if [[ -z "$PODMAN_BIN" ]]; then
  echo "错误：未找到 /usr/bin/podman 或 /usr/local/bin/podman，请先安装 podman 与 uidmap。" >&2
  exit 1
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
CONTEXT_DIR="$(cd -- "${SCRIPT_DIR}/../../containers/sandbox-base" && pwd -P)"

PODMAN_GLOBAL_ARGS=(--events-backend=file --syslog=false)
if [[ -n "${STARDUST_SANDBOX_RUNTIME_ROOT:-}" ]]; then
  mkdir -p "${STARDUST_SANDBOX_RUNTIME_ROOT}"/{graphroot,runroot,home,xdg-data,xdg-config,tmp}
  chmod 0700 "${STARDUST_SANDBOX_RUNTIME_ROOT}" "${STARDUST_SANDBOX_RUNTIME_ROOT}"/{graphroot,runroot,home,xdg-data,xdg-config,tmp}
  export HOME="${STARDUST_SANDBOX_RUNTIME_ROOT}/home"
  export XDG_DATA_HOME="${STARDUST_SANDBOX_RUNTIME_ROOT}/xdg-data"
  export XDG_CONFIG_HOME="${STARDUST_SANDBOX_RUNTIME_ROOT}/xdg-config"
  export TMPDIR="${STARDUST_SANDBOX_RUNTIME_ROOT}/tmp"
  PODMAN_GLOBAL_ARGS+=(
    --root "${STARDUST_SANDBOX_RUNTIME_ROOT}/graphroot"
    --runroot "${STARDUST_SANDBOX_RUNTIME_ROOT}/runroot"
  )
fi

echo "[Stardust Sandbox] 正在使用 Rootless Podman 构建基础镜像：${IMAGE_TAG}"
"$PODMAN_BIN" "${PODMAN_GLOBAL_ARGS[@]}" build \
  --pull=missing \
  --layers=true \
  --file "${CONTEXT_DIR}/Containerfile" \
  --tag "${IMAGE_TAG}" \
  "${CONTEXT_DIR}"

IMAGE_INFO="$("$PODMAN_BIN" "${PODMAN_GLOBAL_ARGS[@]}" image inspect --format '{{.Id}} {{.Size}}' -- "${IMAGE_TAG}")"
echo "[Stardust Sandbox] 构建完成：${IMAGE_TAG} (${IMAGE_INFO})"
