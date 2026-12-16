#!/usr/bin/env bash
# ATEM CCU Preview updater
#
#   curl -fsSL https://raw.githubusercontent.com/mighty-meerkat/atem-ccu-preview/main/update.sh | sudo bash
#
# Options (add after "sudo bash -s --"):
#   --check     only report installed and latest versions
#   vX.Y.Z      install that release (also used to go back to an older one)
#   --force     reinstall even if already on that version
#
# Only tagged releases are installed. config.json and the systemd service are left
# untouched. The previous version is backed up, and restored automatically if the new
# one does not start cleanly.
set -euo pipefail

REPO="mighty-meerkat/atem-ccu-preview"
SERVICE="${CCU_SERVICE:-ccu-preview}"
GITHUB="${CCU_GITHUB:-https://github.com}"
GITHUB_API="${CCU_GITHUB_API:-https://api.github.com}"
KEEP_BACKUPS=5

WANT=""; CHECK=0; FORCE=0
for a in "$@"; do
    case "$a" in
        --check) CHECK=1 ;;
        --force) FORCE=1 ;;
        v[0-9]*) WANT="$a" ;;
        *) echo "Unknown option: $a"; exit 1 ;;
    esac
done

say() { echo "==> $*"; }
die() { echo "ERROR: $*" >&2; exit 1; }

[[ $EUID == 0 ]] || die "Run with sudo:  curl -fsSL .../update.sh | sudo bash"
for c in curl tar node npm systemctl journalctl runuser; do
    command -v "$c" >/dev/null || die "'$c' not found"
done

# ---- Find the existing installation from its systemd service -------------------
systemctl cat "$SERVICE.service" >/dev/null 2>&1 \
    || die "No '$SERVICE' service found. For a new installation use install.sh."
DIR=$(systemctl show -p WorkingDirectory --value "$SERVICE")
[[ -n "$DIR" && -f "$DIR/preview.js" ]] || die "preview.js not found in the service's WorkingDirectory ('$DIR')"
OWNER=$(stat -c %U "$DIR")
ver() { node -e 'try { console.log(require(process.argv[1]).version) } catch { console.log("unknown") }' "$1"; }
CUR=$(ver "$DIR/package.json")

# ---- Which release? --------------------------------------------------------------
if [[ -z "$WANT" ]]; then
    WANT=$(curl -fsSL "$GITHUB_API/repos/$REPO/tags?per_page=100" | node -e '
        let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
            const v = JSON.parse(s).map(t => t.name).filter(n => /^v\d+\.\d+\.\d+$/.test(n))
            const key = n => n.slice(1).split(".").map(Number)
            v.sort((a, b) => { const x = key(a), y = key(b); return x[0]-y[0] || x[1]-y[1] || x[2]-y[2] })
            if (!v.length) process.exit(1)
            console.log(v[v.length - 1])
        })') || die "Could not get the release list from GitHub (network?)"
fi

say "Installed: v$CUR   Release: $WANT   ($DIR, service '$SERVICE')"
if [[ $CHECK == 1 ]]; then
    [[ "v$CUR" == "$WANT" ]] && echo "Up to date." || echo "Update available. Run without --check to install it."
    exit 0
fi
if [[ "v$CUR" == "$WANT" && $FORCE == 0 ]]; then
    echo "Already up to date. Nothing changed."
    exit 0
fi

# ---- Download and check the release (nothing installed is touched yet) -----------
TMP=$(mktemp -d)
STAGE="$DIR/.update-staging"
cleanup() { rm -rf "$TMP" "$STAGE"; }
trap cleanup EXIT

say "Downloading $WANT"
curl -fsSL "$GITHUB/$REPO/archive/refs/tags/$WANT.tar.gz" | tar -xz -C "$TMP" \
    || die "Download of $WANT failed. Nothing was changed."
SRC=$(find "$TMP" -mindepth 1 -maxdepth 1 -type d | head -1)
for f in preview.js package.json package-lock.json; do
    [[ -f "$SRC/$f" ]] || die "$f missing from $WANT. Nothing was changed."
done
node --check "$SRC/preview.js" || die "preview.js in $WANT failed the syntax check. Nothing was changed."
NEW=$(ver "$SRC/package.json")

rm -rf "$STAGE"; mkdir -p "$STAGE"
cp "$SRC/preview.js" "$SRC/package.json" "$SRC/package-lock.json" "$STAGE/"
chown -R "$OWNER:" "$STAGE"

# Reinstall libraries only if their locked versions changed
same_deps() {
    node -e '
        const strip = f => { try { const p = { ...require(f).packages }; delete p[""]; return JSON.stringify(p) } catch { return "x" + f } }
        process.exit(strip(process.argv[1]) === strip(process.argv[2]) ? 0 : 1)' "$1" "$2"
}
DEPS=0
if [[ ! -d "$DIR/node_modules" ]] || ! same_deps "$DIR/package-lock.json" "$STAGE/package-lock.json"; then
    DEPS=1
    say "Libraries changed: installing them (this can take a few minutes on a Pi)"
    ( cd "$STAGE" && runuser -u "$OWNER" -- npm ci --omit=dev --no-audit --no-fund --no-update-notifier --loglevel=error --cache "$STAGE/.npm-cache" ) \
        || die "Library install failed. Nothing was changed."
    rm -rf "$STAGE/.npm-cache"
fi

# ---- Back up the current version -------------------------------------------------
BK="$DIR/backups/$(date +%Y%m%d-%H%M%S)-v$CUR"
mkdir -p "$BK"
for f in preview.js package.json package-lock.json config.json; do
    [[ -f "$DIR/$f" ]] && cp -p "$DIR/$f" "$BK/"
done
chown -R "$OWNER:" "$DIR/backups"
say "Backed up v$CUR to $BK"

# ---- Install ----------------------------------------------------------------------
for f in preview.js package.json package-lock.json; do
    cp -p "$STAGE/$f" "$DIR/$f.new" && mv -f "$DIR/$f.new" "$DIR/$f"
done
if [[ $DEPS == 1 ]]; then
    [[ -d "$DIR/node_modules" ]] && mv "$DIR/node_modules" "$BK/node_modules"
    mv "$STAGE/node_modules" "$DIR/node_modules"
fi

# ---- Restart and verify ------------------------------------------------------------
started_ok() {
    local since=$1
    sleep 8
    systemctl is-active --quiet "$SERVICE" || return 1
    [[ "$(systemctl show -p NRestarts --value "$SERVICE")" == "0" ]] || return 1
    journalctl -u "$SERVICE" --since "@$since" --no-pager 2>/dev/null | grep -q "Web UI running on port"
}

say "Restarting $SERVICE"
T0=$(date +%s)
systemctl restart "$SERVICE"
if started_ok "$T0"; then
    ls -1dt "$DIR"/backups/*/ 2>/dev/null | tail -n +$((KEEP_BACKUPS + 1)) | xargs -r rm -rf
    say "Updated v$CUR -> v$NEW. CCU Preview is running."
    exit 0
fi

# ---- Didn't start cleanly: roll back -------------------------------------------------
echo
echo "v$NEW did not start cleanly. Last log lines:"
journalctl -u "$SERVICE" --since "@$T0" --no-pager -n 15 2>/dev/null || true
echo
say "Restoring v$CUR"
for f in preview.js package.json package-lock.json; do
    [[ -f "$BK/$f" ]] && cp -p "$BK/$f" "$DIR/$f"
done
if [[ $DEPS == 1 && -d "$BK/node_modules" ]]; then
    rm -rf "$DIR/node_modules"
    mv "$BK/node_modules" "$DIR/node_modules"
fi
T1=$(date +%s)
systemctl restart "$SERVICE"
if started_ok "$T1"; then
    die "Update to v$NEW failed; v$CUR restored and running."
elif systemctl is-active --quiet "$SERVICE"; then
    die "Update to v$NEW failed; v$CUR restored. Check the web UI and: journalctl -u $SERVICE -n 50"
else
    die "Update to v$NEW failed and v$CUR did not restart either. Files are in $BK. Check: journalctl -u $SERVICE -n 50"
fi
