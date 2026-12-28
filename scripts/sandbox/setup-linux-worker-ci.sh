#!/usr/bin/env bash
# Shared by the release and manual diagnostics on ephemeral Ubuntu CI runners.
set -euo pipefail

sudo apt-get update
sudo apt-get install -y --no-install-recommends podman uidmap passt slirp4netns fuse-overlayfs acl dbus-user-session e2fsprogs
if ! grep -Eq "^$(id -un):" /etc/subuid; then
  sudo usermod --add-subuids 200000-265535 "$(id -un)"
fi
if ! grep -Eq "^$(id -un):" /etc/subgid; then
  sudo usermod --add-subgids 200000-265535 "$(id -un)"
fi
manager="user@$(id -u).service"
sudo mkdir -p "/etc/systemd/system/$manager.d"
printf '[Service]\nDelegate=cpu cpuset io memory pids\n' | sudo tee "/etc/systemd/system/$manager.d/stardust-ci-delegate.conf" >/dev/null
sudo systemctl daemon-reload
sudo loginctl enable-linger "$(id -un)"
sudo systemctl restart "$manager"

# The packaged smoke test uses a Core account distinct from the Runner/Worker.
sudo groupadd --system stardust-ci-ipc
sudo useradd --system --user-group --no-create-home --shell /usr/sbin/nologin stardust-ci-core
sudo usermod -aG stardust-ci-ipc stardust-ci-core
