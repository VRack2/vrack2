#!/bin/sh
# VRack2 installer — clone + dependencies + directories.
#   curl -fsSL https://github.com/VRack2/vrack2/releases/latest/download/install.sh -o install.sh && sh install.sh
set -u

SERVICE_REPO="https://github.com/VRack2/vrack2-service.git"
VENDOR_REPO="https://github.com/VRack2/vrack2.git"
VENDOR_DIR="devices/vrack2"

REF=""                  # empty = default branch (main); --version pins a tag/branch
DIR="./vrack2-service"
SYSTEMD=0
WITH_NODE=0
NODE_LOCAL=0
MODE="install"          # install | update

usage() {
    cat <<'EOF'
Usage: sh install.sh [options]

  --dir PATH        install directory (default ./vrack2-service)
  --version REF     tag or branch for vrack2-service and vrack2 (default: main)
  --update          update an existing installation (git pull + npm install)
  --systemd         set up autostart (Linux, requires sudo)
  --with-node       install Node.js 22+ if missing (nvm → NodeSource → brew → tarball)
  --auto, -y        never ask questions: take defaults and install Node if needed
                    (implies --with-node)
  -q, --quiet       less output
  -h, --help        this help
EOF
    exit 0
}

# --- output -----------------------------------------------------------------
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
    R='\033[31;1m' G='\033[32;1m' Y='\033[33m' B='\033[1m' N='\033[0m'
else
    R='' G='' Y='' B='' N=''
fi
say()  { [ "$QUIET" = 1 ] && return 0; printf "${B}→${N} %s\n" "$*"; }
ok()   { printf "${G}✓${N} %s\n" "$*"; }
warn() { printf "${Y}!${N} %s\n" "$*" >&2; }
die()  { printf "${R}✗ %s${N}\n" "$*" >&2; exit 1; }

QUIET=0
while [ $# -gt 0 ]; do
    case "$1" in
        --dir)      DIR="${2:?--dir requires a path}"; shift 2 ;;
        --version)  REF="${2:?--version requires a tag or branch}"; shift 2 ;;
        --systemd)  SYSTEMD=1; shift ;;
        --with-node) WITH_NODE=1; shift ;;
        --auto|-y|--yes) WITH_NODE=1; shift ;;
        --update)   MODE="update"; shift ;;
        -q|--quiet) QUIET=1; shift ;;
        -h|--help)  usage ;;
        *)          die "Unknown option: $1 (help: sh install.sh --help)" ;;
    esac
done

# --- os ---------------------------------------------------------------------
say "Checking environment"
OS=$(uname -s 2>/dev/null || echo unknown)
case "$OS" in
    Linux)   OS_NAME="Linux" ;;
    Darwin)  OS_NAME="macOS" ;;
    MINGW*|MSYS*|CYGWIN*)
             die "Windows: this script targets Linux/macOS. Install Node.js 22+ and follow the manual steps: https://github.com/VRack2/vrack2/blob/main/docs/Install.md" ;;
    *)       OS_NAME="$OS"
             warn "'$OS' is untested — continuing anyway; VRack2 is validated on Linux and macOS" ;;
esac

command -v git  >/dev/null 2>&1 || die "git not found — install git"
command -v curl >/dev/null 2>&1 || die "curl not found — install curl"

node_ok() {
    command -v node >/dev/null 2>&1 || return 1
    command -v npm  >/dev/null 2>&1 || return 1
    _m=$(node -v | cut -c 2- | cut -d . -f 1)
    [ "$_m" -ge 22 ] 2>/dev/null || return 1
}

install_node() {
    # 1) nvm already present — use it (like Node-RED does; our systemd unit writes
    #    an absolute node path, so the "service won't run under nvm" caveat doesn't apply)
    NVM_DIR=${NVM_DIR:-$HOME/.nvm}
    if [ -s "$NVM_DIR/nvm.sh" ]; then
        say "nvm found — installing Node.js 22 through it"
        set +u; . "$NVM_DIR/nvm.sh" 2>/dev/null; set -u
        if nvm install 22 >/dev/null 2>&1 && nvm use 22 >/dev/null 2>&1; then
            nvm alias default 22 >/dev/null 2>&1
            node_ok && { ok "Node.js $(node -v) installed via nvm"; return 0; }
        fi
        warn "nvm install 22 failed — trying the next method"
    fi

    # 2) Linux + package manager + root/sudo — official NodeSource repo:
    #    node becomes a regular system package (PATH, updates, services all work)
    if [ "$OS" = Linux ] && { command -v apt-get >/dev/null 2>&1 || command -v dnf >/dev/null 2>&1; }; then
        SUDO=""
        [ "$(id -u)" != 0 ] && SUDO=sudo
        if [ -z "$SUDO" ] || command -v sudo >/dev/null 2>&1; then
            SUDO_OK=0
            if [ -z "$SUDO" ]; then SUDO_OK=1
            elif $SUDO -n true 2>/dev/null; then SUDO_OK=1
            elif [ -t 0 ] && $SUDO -v; then SUDO_OK=1
            fi
            if [ "$SUDO_OK" = 0 ]; then
                warn "cannot authenticate with sudo (password required but no terminal?) — trying the next method"
            else
                say "Installing Node.js 22 LTS from the official NodeSource repository"
                if command -v apt-get >/dev/null 2>&1; then
                    if curl -fsSL https://deb.nodesource.com/setup_22.x | $SUDO env DEBIAN_FRONTEND=noninteractive bash - >/dev/null 2>&1 \
                       && $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs >/dev/null 2>&1; then
                        node_ok && { ok "Node.js $(node -v) installed as a system package (NodeSource)"; return 0; }
                    fi
                elif curl -fsSL https://rpm.nodesource.com/setup_22.x | $SUDO bash - >/dev/null 2>&1 \
                     && $SUDO dnf install -y nodejs >/dev/null 2>&1; then
                    node_ok && { ok "Node.js $(node -v) installed as a system package (NodeSource)"; return 0; }
                fi
                warn "NodeSource did not work — trying the next method"
            fi
        fi
    fi

    # 3) macOS + Homebrew
    if [ "$OS" = Darwin ] && command -v brew >/dev/null 2>&1; then
        say "Installing Node.js 22 via Homebrew"
        if brew install node@22 >/dev/null 2>&1; then
            brew link --overwrite node@22 >/dev/null 2>&1
            BREW_NODE=$(brew --prefix node@22 2>/dev/null)
            [ -n "$BREW_NODE" ] && PATH="$BREW_NODE/bin:$PATH"
            node_ok && { ok "Node.js $(node -v) installed via Homebrew"; return 0; }
        fi
        warn "brew install node@22 failed — falling back to the tarball"
    fi

    # 4) last resort: official tarball into ~/.local (works without sudo everywhere)
    warn "Installing Node.js into ~/.local — this is not a system install (manual updates)"
    ARCH=$(uname -m)
    case "$ARCH" in
        x86_64)        ARCH=x64 ;;
        aarch64|arm64) ARCH=arm64 ;;
        *) die "Architecture $ARCH: install Node.js 22+ manually — https://nodejs.org" ;;
    esac
    OS_TAG=linux
    [ "$OS" = Darwin ] && OS_TAG=darwin
    LIBC=""
    if [ "$OS" = Linux ] && ldd --version 2>&1 | grep -qi musl; then
        LIBC="-musl"
        [ "$ARCH" = x64 ] || die "the musl Node build is x64-only — install Node.js manually"
    fi
    DIST="https://nodejs.org/dist/latest-v22.x"
    SUMS=$(curl -fsSL "$DIST/SHASUMS256.txt") || die "could not fetch $DIST/SHASUMS256.txt (check the network)"
    NODE_VER=$(printf '%s\n' "$SUMS" | awk 'NR==1 { split($2, a, "-"); print a[2] }')
    [ -n "$NODE_VER" ] || die "could not determine the Node.js version from $DIST"
    FILE="node-$NODE_VER-$OS_TAG-$ARCH$LIBC.tar.xz"
    TMPD=$(mktemp -d) || die "mktemp failed"
    say "Downloading $FILE"
    if ! curl -fsSL --retry 2 -o "$TMPD/$FILE" "$DIST/$FILE"; then
        FILE="node-$NODE_VER-$OS_TAG-$ARCH$LIBC.tar.gz"
        curl -fsSL --retry 2 -o "$TMPD/$FILE" "$DIST/$FILE" || die "could not download Node.js (check the network)"
    fi
    say "Verifying checksum"
    SHA=$(command -v sha256sum || command -v shasum)
    [ -n "$SHA" ] || die "no sha256sum/shasum available — check your coreutils installation"
    EXPECT=$(printf '%s\n' "$SUMS" | awk -v f="$FILE" '$2==f {print $1}')
    ACTUAL=$("$SHA" "$TMPD/$FILE" 2>/dev/null | awk '{print $1}')
    [ -n "$EXPECT" ] && [ "$EXPECT" = "$ACTUAL" ] || die "checksum mismatch — download corrupted, run the installer again"
    say "Installing Node.js $NODE_VER into ~/.local"
    mkdir -p "$HOME/.local/opt" "$HOME/.local/bin"
    tar -xf "$TMPD/$FILE" -C "$TMPD" || die "could not unpack the archive"
    rm -rf "$HOME/.local/opt/node"
    mv "$TMPD/node-$NODE_VER-$OS_TAG-$ARCH$LIBC" "$HOME/.local/opt/node" || die "could not install Node.js into ~/.local/opt/node"
    for b in node npm npx; do ln -sf "$HOME/.local/opt/node/bin/$b" "$HOME/.local/bin/$b"; done
    rm -rf "$TMPD"
    PATH="$HOME/.local/bin:$PATH"
    NODE_LOCAL=1
    node_ok || die "Node.js $NODE_VER installed but does not run — likely too old an OS (glibc). Install Node.js manually: https://nodejs.org"
    ok "Node.js $NODE_VER installed into ~/.local"
}

if ! node_ok; then
    FOUND=$(command -v node >/dev/null 2>&1 && node -v || echo "not found")
    warn "Node.js 22+ required, current: $FOUND"
    RUN_NODE=$WITH_NODE
    if [ "$RUN_NODE" = 0 ] && [ -t 0 ]; then
        printf 'Install Node.js LTS (nvm → NodeSource → brew → tarball into ~/.local)? [y/N] '
        read -r REPLY
        case "$REPLY" in [yY]*) RUN_NODE=1 ;; esac
    fi
    [ "$RUN_NODE" = 1 ] || die "Install Node.js 22+: https://nodejs.org (or nvm install 22), then run this script again — or run it with --with-node"
    install_node
fi
NODE_BIN=$(command -v node)
ok "git, npm, Node.js $(node -v) · $OS_NAME"

say "Installing into: $DIR"

checkout_ref() {
    [ -n "$REF" ] || return 0
    git -C "$1" checkout --quiet "$REF" 2>/dev/null \
        || git -C "$1" checkout --quiet "v$REF" 2>/dev/null \
        || die "$1: the repository has no '$REF' (check the tag/branch)"
}

# --- update -----------------------------------------------------------------
if [ "$MODE" = update ]; then
    [ -f "$DIR/run/index.js" ] || die "$DIR: not a VRack2 installation (no run/index.js)"
    [ -d "$DIR/$VENDOR_DIR/.git" ] || die "$DIR/$VENDOR_DIR: vrack2 devices not found"
    say "Updating vrack2-service"
    git -C "$DIR" pull --ff-only --quiet || die "git pull failed in $DIR — resolve conflicts manually"
    checkout_ref "$DIR"
    say "Updating vrack2 devices"
    git -C "$DIR/$VENDOR_DIR" pull --ff-only --quiet || die "git pull failed in $DIR/$VENDOR_DIR"
    checkout_ref "$DIR/$VENDOR_DIR"
    say "npm install (vrack2-service)"
    (cd "$DIR" && npm install --omit=dev --no-fund --no-audit $( [ "$QUIET" = 1 ] && echo --silent ) ) || die "npm install failed"
    say "npm install (vrack2 devices)"
    (cd "$DIR/$VENDOR_DIR" && npm install --omit=dev --no-fund --no-audit $( [ "$QUIET" = 1 ] && echo --silent ) ) || die "npm install failed"
    ok "Updated"
else
# --- install ----------------------------------------------------------------
    if [ -d "$DIR/.git" ]; then
        die "$DIR: a VRack2 installation already exists here — use --update"
    fi
    if [ -d "$DIR" ] && [ -n "$(ls -A "$DIR" 2>/dev/null)" ]; then
        die "$DIR: directory exists and is not empty — pick another one with --dir"
    fi
    say "Cloning vrack2-service${REF:+ ($REF)}"
    git clone --quiet "$SERVICE_REPO" "$DIR" || die "git clone vrack2-service failed (network?)"
    checkout_ref "$DIR"
    say "npm install (vrack2-core)"
    (cd "$DIR" && npm install --omit=dev --no-fund --no-audit $( [ "$QUIET" = 1 ] && echo --silent ) ) || die "npm install failed"
    say "Working directories"
    (cd "$DIR" && mkdir -p devices storage structure services)
    say "Cloning vrack2 devices${REF:+ ($REF)}"
    git clone --quiet "$VENDOR_REPO" "$DIR/$VENDOR_DIR" || die "git clone vrack2 failed (network?)"
    checkout_ref "$DIR/$VENDOR_DIR"
    say "npm install (ws)"
    (cd "$DIR/$VENDOR_DIR" && npm install --omit=dev --no-fund --no-audit $( [ "$QUIET" = 1 ] && echo --silent ) ) || die "npm install failed"
    ok "Installation complete"
fi

ABS_DIR=$(cd "$DIR" && pwd)

# --- systemd ----------------------------------------------------------------
if [ "$SYSTEMD" = 1 ]; then
    if [ "$OS" != "Linux" ]; then
        warn "--systemd is only supported on Linux — skipping (on macOS run manually or set up launchd)"
    elif ! command -v systemctl >/dev/null 2>&1; then
        die "systemctl not found — this system has no systemd (e.g. WSL1 or a container without init); start it manually: cd $DIR && npm run start"
    elif ! command -v sudo >/dev/null 2>&1; then
        die "sudo not found — install the unit file manually: see devices/vrack2/vrack2.service"
    else
        say "Autostart: /etc/systemd/system/vrack2.service (sudo required)"
        TMP_UNIT=$(mktemp) || die "mktemp failed"
        cat > "$TMP_UNIT" <<EOF
[Unit]
Description=VRack2 Service Manager
Documentation=https://github.com/VRack2/vrack2-service
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
ExecStart=$NODE_BIN ./run/index
Restart=always
RestartSec=5
TimeoutStopSec=60
StandardOutput=journal
StandardError=journal
SyslogIdentifier=vrack2
User=root
Group=root
Environment=NODE_ENV=production
Environment=NODE_OPTIONS=--max-old-space-size=1024
WorkingDirectory=$ABS_DIR

[Install]
WantedBy=multi-user.target
EOF
        sudo cp "$TMP_UNIT" /etc/systemd/system/vrack2.service || die "could not write the unit file"
        rm -f "$TMP_UNIT"
        sudo systemctl daemon-reload && sudo systemctl enable --now vrack2 \
            || die "systemctl enable --now vrack2 failed"
        ok "Autostart enabled: systemctl status vrack2"
    fi
fi

# --- summary ----------------------------------------------------------------
printf '\n'
printf "${B}Done: %s${N}\n\n" "$ABS_DIR"
if [ "$NODE_LOCAL" = 1 ]; then
    printf '  Run:          cd %s && PATH="$HOME/.local/bin:$PATH" npm run start\n' "$ABS_DIR"
else
    printf '  Run:          cd %s && npm run start\n' "$ABS_DIR"
fi
printf '  API:          ws://127.0.0.1:4044\n'
printf '  Management:   VRack2 Manager — https://github.com/VRack2/vrack2-manager/releases/latest\n'
printf '                (connect with the "default" key — admin; then create your own\n'
printf '                 key in Manager and delete default)\n'
printf '  First service: https://github.com/VRack2/vrack2/blob/main/docs/FirstService.md\n'
if [ "$NODE_LOCAL" = 1 ]; then
    printf '\n  Node.js lives in ~/.local — new terminals need it in PATH:\n'
    case "$(basename -- "${SHELL:-}")" in
        zsh)
            printf '    export PATH="$HOME/.local/bin:$PATH" && echo '\''export PATH="$HOME/.local/bin:$PATH"'\'' >> ~/.zshrc\n' ;;
        bash)
            printf '    export PATH="$HOME/.local/bin:$PATH" && echo '\''export PATH="$HOME/.local/bin:$PATH"'\'' >> ~/.bashrc\n' ;;
        fish)
            printf '    fish_add_path $HOME/.local/bin\n' ;;
        *)
            printf '    export PATH="$HOME/.local/bin:$PATH"   # add to ~/.profile or your shell equivalent\n' ;;
    esac
fi
