#!/usr/bin/env bash
# Run each case on its own disposable Ubuntu runner. Production units are untouched.
set -euo pipefail

case_log() {
  printf '\n[%s] %s\n' "$(date -u +'%FT%T.%NZ')" "$*"
}

run_and_capture() {
  local label=$1 result=0
  shift
  case_log "command=$label"
  timeout --kill-after=3s 20s "$@" >"$fixture/$label.stdout" 2>"$fixture/$label.stderr" || result=$?
  case_log "command=$label exit=$result"
  head -c 4096 "$fixture/$label.stderr"
  printf '\n'
  return "$result"
}

probe() {
  local uid gid xdg pause pid info_status=0 unshare_status=0 property
  uid=$(id -u)
  gid=$(id -g)
  xdg="/run/user/$expected_uid"
  local -a podman=(
    /usr/bin/env -i
    PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin LANG=C.UTF-8 LC_ALL=C.UTF-8
    "HOME=$fixture/home" "TMPDIR=$fixture/tmp"
    "XDG_CONFIG_HOME=$fixture/config" "XDG_DATA_HOME=$fixture/data"
    "XDG_RUNTIME_DIR=$xdg" "DBUS_SESSION_BUS_ADDRESS=unix:path=$xdg/bus"
    /usr/bin/podman --events-backend=file --syslog=false --root "$fixture/store/graphroot" --runroot "$fixture/runroot"
  )

  case_log "case=$group uid=$uid gid=$gid probe_pid=$$"
  for property in user mnt; do
    printf '%s_namespace=' "$property"
    readlink "/proc/$$/ns/$property"
  done
  for property in uid_map gid_map setgroups cgroup; do
    printf '%s:\n' "$property"
    cat "/proc/$$/$property" || true
  done
  awk '/^(Uid|Gid|Cap(Inh|Prm|Eff|Bnd|Amb)|NoNewPrivs|Seccomp(_filters)?):/' "/proc/$$/status"
  printf 'apparmor_profile='
  cat "/proc/$$/attr/apparmor/current" 2>/dev/null || cat "/proc/$$/attr/current" 2>/dev/null || echo unavailable
  printf '\n'
  [[ $uid != 0 && $uid == "$expected_uid" && $gid == "$expected_gid" ]] || {
    echo "Unexpected service identity: uid=$uid gid=$gid" >&2
    return 1
  }
  cd -- "$fixture"
  stat -Lc 'device=%d inode=%i mode=%a owner=%u:%g type=%F path=%n' \
    /tmp /var/tmp "$fixture/store" "$fixture/runroot" "$xdg" "$xdg/bus" || true
  local -a manager=(systemctl)
  if [[ $group != A ]]; then
    if [[ $group != E ]]; then manager+=(--user); fi
    XDG_RUNTIME_DIR="$xdg" DBUS_SESSION_BUS_ADDRESS="unix:path=$xdg/bus" \
      "${manager[@]}" show "$unit" --no-pager \
      --property=User,Group,MainPID,PrivateTmp,PrivateUsers,NoNewPrivileges,Delegate,DelegateControllers,ControlGroup || true
  fi

  for property in newuidmap newgidmap; do
    if ! pid=$(command -v "$property"); then
      echo "helper=$property missing"
      continue
    fi
    stat -Lc 'helper=%n mode=%a owner=%u:%g' "$pid"
    if command -v getcap >/dev/null; then getcap "$pid" || true; fi
  done
  awk -F: -v name="$(id -un)" -v uid="$uid" \
    '$1 == name || $1 == uid { printf "%s:%s:%s:%s\n", FILENAME, $1, $2, $3 }' /etc/subuid /etc/subgid
  pause="$xdg/libpod/tmp/pause.pid"
  printf 'pause_pid_before_info='
  if [[ -r $pause ]]; then head -c 24 "$pause"; printf '\n'; else echo absent; fi

  run_and_capture podman-info "${podman[@]}" info --format json || info_status=$?
  if [[ $info_status == 0 ]]; then
    python3 - "$fixture/podman-info.stdout" <<'PY' || info_status=1
import json
import sys

with open(sys.argv[1], encoding="utf-8") as info_file:
    info = json.load(info_file)
host, store = info["host"], info["store"]
result = {
    "rootless": host["security"]["rootless"],
    "cgroupManager": host.get("cgroupManager"),
    "storageDriver": store.get("graphDriverName"),
    "graphRoot": store.get("graphRoot"),
    "runRoot": store.get("runRoot"),
}
print("podman_info=" + json.dumps(result), flush=True)
if result["rootless"] is not True:
    sys.exit("podman info did not report rootless=true")
PY
  fi
  run_and_capture podman-unshare "${podman[@]}" unshare /usr/bin/sh -c '
    printf "podman_child_user_namespace="; readlink "/proc/$$/ns/user"
    for map in uid_map gid_map; do printf "podman_child_%s:\n" "$map"; cat "/proc/$$/$map"; done
    printf "podman_child_apparmor_profile="
    cat "/proc/$$/attr/apparmor/current" 2>/dev/null || echo unavailable
  ' || unshare_status=$?
  head -c 4096 "$fixture/podman-unshare.stdout"
  run_and_capture util-linux-unshare /usr/bin/unshare --user /usr/bin/true || true
  case_log "case=$group info_status=$info_status podman_unshare_status=$unshare_status"
  if (( info_status != 0 )); then return "$info_status"; fi
  return "$unshare_status"
}

if [[ ${1:-} == --probe ]]; then
  group=$2 fixture=$3 expected_uid=$4 expected_gid=$5 unit=$6
  probe
  exit
fi

group=${1:-}
case $group in A|B|C|D|E) ;; *) echo "Usage: $0 A|B|C|D|E" >&2; exit 2 ;; esac
[[ ${GITHUB_ACTIONS:-} == true && $(id -u) != 0 ]] || {
  echo "Run the namespace experiment as the non-root account on its disposable GitHub runner." >&2
  exit 2
}
expected_uid=$(id -u)
expected_gid=$(id -g)
output="$RUNNER_TEMP/stardust-namespace-$group"
mkdir -m 0700 -- "$output"
fixture=$(mktemp -d "$RUNNER_TEMP/stardust-ns.XXXXXX")
unit="stardust-ci-podman-ns-$(tr 'A-Z' 'a-z' <<<"$group")-$$.service"
script=$(realpath -- "$0")
mkdir -m 0700 -- "$fixture"/{store,runroot,home,config,data,tmp}
export XDG_RUNTIME_DIR="/run/user/$expected_uid"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"

manager=(systemctl --user)
if [[ $group == E ]]; then manager=(sudo -n systemctl); fi
cleanup() {
  if [[ $group != A ]]; then
    "${manager[@]}" stop "$unit" || true
    "${manager[@]}" reset-failed "$unit" 2>/dev/null || true
  fi
  if mountpoint -q -- "$fixture/store"; then sudo -n umount -l -- "$fixture/store"; fi
}
trap cleanup EXIT

exec > >(tee "$output/experiment.log") 2>&1
case_log "case=$group expected_uid=$expected_uid expected_gid=$expected_gid"
printf 'runner_image=%s %s\n' "${ImageOS:-unknown}" "${ImageVersion:-unknown}"
uname -sr
systemd --version | head -n 1
/usr/bin/podman --version
printf 'runner_user_namespace='; readlink "/proc/$$/ns/user"
printf 'runner_mnt_namespace='; readlink "/proc/$$/ns/mnt"
stat -Lc 'runner_device=%d runner_inode=%i path=%n' /tmp /var/tmp
sudo -n sysctl kernel.apparmor_restrict_unprivileged_userns kernel.apparmor_restrict_unprivileged_unconfined \
  kernel.unprivileged_userns_clone user.max_user_namespaces || true
printf 'apparmor_enabled='
cat /sys/module/apparmor/parameters/enabled || true
if command -v aa-status >/dev/null && sudo -n aa-status --json >"$fixture/apparmor-status.json"; then
  python3 - "$fixture/apparmor-status.json" <<'PY' || true
import json
import sys

with open(sys.argv[1], encoding="utf-8") as status_file:
    status = json.load(status_file)
print("apparmor_relevant_profiles=" + json.dumps({
    name: mode for name, mode in status.get("profiles", {}).items()
    if any(word in name for word in ("podman", "unshare", "newuidmap", "newgidmap", "systemd", "unconfined"))
}))
PY
else
  echo "AppArmor policy inventory unavailable. Per-process profile and kernel audit are recorded separately."
fi
dd if=/dev/zero of="$fixture/store.ext4" bs=1M count=256 status=none
mkfs.ext4 -q -F -m 0 -E nodiscard,lazy_itable_init=0,lazy_journal_init=0 "$fixture/store.ext4"
sudo -n mount -o loop,nosuid,nodev,acl,nodiscard "$fixture/store.ext4" "$fixture/store"
sudo -n chown "$expected_uid:$expected_gid" "$fixture/store"
chmod 0700 "$fixture/store"

started=$(date +%s)
status=0
args=(/usr/bin/bash "$script" --probe "$group" "$fixture" "$expected_uid" "$expected_gid" "$unit")
case $group in
  A) "${args[@]}" || status=$? ;;
  B|C|D|E)
    launcher=(systemd-run --user)
    privacy=(--property=PrivateTmp=no)
    # Leave PrivateUsers unset for B, C and E so each manager applies its own defaults.
    case $group in
      C) privacy=(--property=PrivateTmp=yes) ;;
      D) privacy+=(--property=PrivateUsers=yes) ;;
      E)
        launcher=(sudo -n systemd-run --uid="$expected_uid" --gid="$expected_gid")
        privacy=(--property=PrivateTmp=yes)
        ;;
    esac
    "${launcher[@]}" --unit="$unit" --wait --pipe --property=Type=exec --property=UMask=0007 \
      --property='Delegate=cpu memory pids' "${privacy[@]}" "${args[@]}" || status=$?
    "${manager[@]}" show "$unit" --no-pager \
      --property=Result,ExecMainCode,ExecMainStatus,ActiveState,SubState || true
    journal_matches=("_SYSTEMD_UNIT=$unit" + "UNIT=$unit")
    if [[ $group != E ]]; then
      journal_matches=("_UID=$expected_uid" "_SYSTEMD_USER_UNIT=$unit" + "_UID=$expected_uid" "USER_UNIT=$unit")
    fi
    sudo -n journalctl --since "@$started" --no-pager --lines=60 -o short-precise "${journal_matches[@]}" \
      | tee "$output/unit-journal.log" || true
    ;;
esac

case_log "kernel audit window starts at epoch=$started"
if sudo -n journalctl -k --since "@$started" --no-pager -o short-precise >"$fixture/kernel.log"; then
  awk 'tolower($0) ~ /apparmor|userns_create/ && tolower($0) ~ /denied|audit|userns_create/ {
    print substr($0, 1, 1200); if (++count == 200) exit
  } END { if (!count) print "No matching AppArmor or user namespace records in the journal window." }' \
    "$fixture/kernel.log" | tee "$output/kernel-apparmor.log"
else
  echo "Kernel journal unavailable. AppArmor denial could not be checked." | tee "$output/kernel-apparmor.log"
fi
case_log "case=$group exit=$status"
if [[ $group == C || $group == D ]]; then
  if [[ $status != 0 && -r $fixture/podman-info.stderr ]] &&
     grep -Fq 'cannot clone: Operation not permitted' "$fixture/podman-info.stderr" &&
     grep -Fq 'cannot re-exec process' "$fixture/podman-info.stderr" &&
     grep -F 'apparmor="DENIED"' "$output/kernel-apparmor.log" |
       grep -F 'operation="capable"' | grep -F 'profile="unprivileged_userns"' |
       grep -F 'comm="podman"' | grep -F 'capname="sys_admin"' >/dev/null; then
    case_log "case=$group verdict=expected-denial original_exit=$status"
    exit 0
  fi
  case_log "case=$group verdict=unexpected-result original_exit=$status"
  exit 1
fi
exit "$status"
