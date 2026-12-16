#!/usr/bin/env bash
# ATEM CCU Preview installer (new installations only)
#
#   curl -fsSL https://raw.githubusercontent.com/mighty-meerkat/atem-ccu-preview/main/install.sh | sudo bash
#
# Or from a downloaded copy of the repository:  sudo bash install.sh
# To install a specific release:  ... | sudo bash -s -- vX.Y.Z
#
# Runs alongside ATEM USB Tally on the same Pi (different port, service and user).
set -euo pipefail

REPO="mighty-meerkat/atem-ccu-preview"
GITHUB="${CCU_GITHUB:-https://github.com}"
GITHUB_API="${CCU_GITHUB_API:-https://api.github.com}"
DEST=/opt/atem-ccu-preview
SERVICE=ccu-preview
USER_NAME=ccupreview
WANT="${1:-}"

say() { echo "==> $*"; }
die() { echo "ERROR: $*" >&2; exit 1; }

[[ $EUID == 0 ]] || die "Run with sudo:  curl -fsSL .../install.sh | sudo bash"
if systemctl cat "$SERVICE.service" >/dev/null 2>&1 || [[ -e "$DEST" ]]; then
    die "Existing installation detected; refusing to overwrite. To update it, run:
  curl -fsSL https://raw.githubusercontent.com/$REPO/main/update.sh | sudo bash"
fi

# ---- Prerequisites ------------------------------------------------------------------
NEED=()
command -v curl >/dev/null     || NEED+=(curl)
[[ -x /usr/bin/node ]]         || NEED+=(nodejs)
command -v npm >/dev/null      || NEED+=(npm)
command -v gpiomon >/dev/null  || NEED+=(gpiod)
if (( ${#NEED[@]} )); then
    say "Installing ${NEED[*]}"
    apt-get update -q
    apt-get install -y -q "${NEED[@]}"
fi
[[ -x /usr/bin/node ]] || die "Node.js is not at /usr/bin/node"
NODE_MAJOR=$(/usr/bin/node -p 'process.versions.node.split(".")[0]')
(( NODE_MAJOR >= 18 )) || die "Node.js 18 or newer is required (found $(/usr/bin/node -v))"

# ---- Source files: this folder, or the latest release from GitHub -------------------
HERE=""
[[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]] && HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -n "$HERE" && -f "$HERE/preview.js" && -z "$WANT" ]]; then
    SOURCE="$HERE"
    say "Installing from $SOURCE"
else
    if [[ -z "$WANT" ]]; then
        WANT=$(curl -fsSL "$GITHUB_API/repos/$REPO/tags?per_page=100" | /usr/bin/node -e '
            let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
                const v = JSON.parse(s).map(t => t.name).filter(n => /^v\d+\.\d+\.\d+$/.test(n))
                const key = n => n.slice(1).split(".").map(Number)
                v.sort((a, b) => { const x = key(a), y = key(b); return x[0]-y[0] || x[1]-y[1] || x[2]-y[2] })
                if (!v.length) process.exit(1)
                console.log(v[v.length - 1])
            })') || die "Could not get the release list from GitHub (network?)"
    fi
    TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
    say "Downloading $WANT"
    curl -fsSL "$GITHUB/$REPO/archive/refs/tags/$WANT.tar.gz" | tar -xz -C "$TMP" || die "Download of $WANT failed"
    SOURCE=$(find "$TMP" -mindepth 1 -maxdepth 1 -type d | head -1)
fi
for f in preview.js package.json package-lock.json ccu-preview.service; do
    [[ -f "$SOURCE/$f" ]] || die "$f missing from the release"
done

# ---- Service user (GPIO access, journal access for Download log) -------------------
getent group gpio >/dev/null || groupadd --system gpio
getent group "$USER_NAME" >/dev/null || groupadd --system "$USER_NAME"
id "$USER_NAME" >/dev/null 2>&1 || useradd --system --gid "$USER_NAME" --no-create-home --shell /usr/sbin/nologin "$USER_NAME"
usermod -aG gpio,systemd-journal "$USER_NAME"

# ---- Application --------------------------------------------------------------------
say "Installing to $DEST"
install -d -o "$USER_NAME" -g "$USER_NAME" "$DEST"
install -o "$USER_NAME" -g "$USER_NAME" -m 644 "$SOURCE/preview.js" "$SOURCE/package.json" "$SOURCE/package-lock.json" "$DEST/"
[[ -f "$SOURCE/config.example.json" ]] && install -o "$USER_NAME" -g "$USER_NAME" -m 644 "$SOURCE/config.example.json" "$DEST/"
say "Installing libraries (this can take a few minutes on a Pi)"
( cd "$DEST" && runuser -u "$USER_NAME" -- npm ci --omit=dev --no-audit --no-fund --no-update-notifier --loglevel=error --cache "$DEST/.npm" )
rm -rf "$DEST/.npm"

# ---- Service, persistent logs -------------------------------------------------------
install -D -m 644 "$SOURCE/ccu-preview.service" "/etc/systemd/system/$SERVICE.service"

# Keep logs across reboots (Raspberry Pi OS keeps them in RAM by default), capped at 200 MB
if [[ ! -e /etc/systemd/journald.conf.d/90-tally-persistent.conf && ! -e /etc/systemd/journald.conf.d/90-ccu-persistent.conf ]]; then
    mkdir -p /etc/systemd/journald.conf.d
    printf "[Journal]\nStorage=persistent\nSystemMaxUse=200M\n" > /etc/systemd/journald.conf.d/90-ccu-persistent.conf
    systemctl restart systemd-journald
fi

systemctl daemon-reload
systemctl enable --now "$SERVICE.service"

# ---- Report ---------------------------------------------------------------------------
echo
GPIOMON_V=$(gpiomon --version 2>/dev/null | head -1 || true)
say "GPIO tools: ${GPIOMON_V:-gpiomon not found}"
[[ -e /dev/gpiochip0 ]] && echo "    /dev/gpiochip0 present" || echo "    WARNING: /dev/gpiochip0 not found"
IP=$(hostname -I 2>/dev/null | awk '{print $1}')
echo
say "Done. Open http://${IP:-<Pi-IP>}:3001 to set the switcher IP, target and panel mapping."
echo "    Default inputs: GPIO 17, 27, 22, 23, 24, 25 (pins 11, 13, 15, 16, 18, 22), contacts to GND."
echo "    Update later with:"
echo "    curl -fsSL https://raw.githubusercontent.com/$REPO/main/update.sh | sudo bash"
