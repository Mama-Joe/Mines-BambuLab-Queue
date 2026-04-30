#!/usr/bin/env bash
set -euo pipefail

# ─── Colours ──────────────────────────────────────────────────────────────────
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; NC='\033[0m'
info()    { echo -e "${CYAN}[setup]${NC} $*"; }
success() { echo -e "${GREEN}[setup]${NC} $*"; }
warn()    { echo -e "${YELLOW}[setup]${NC} $*"; }
die()     { echo -e "${RED}[setup] ERROR:${NC} $*" >&2; exit 1; }

# ─── Must run as non-root (sudo available) ────────────────────────────────────
[[ $EUID -eq 0 ]] && die "Run this script as your normal user, not as root."
command -v sudo &>/dev/null || die "sudo is required."

# ─── 0. System prerequisites ─────────────────────────────────────────────────
for pkg in git curl; do
  if ! command -v $pkg &>/dev/null; then
    info "Installing $pkg..."
    sudo apt-get update -qq && sudo apt-get install -y $pkg >/dev/null
  fi
done

REPO_DIR="$(pwd)"
SERVER_DIR="$REPO_DIR/server"

# ─── 1. Node.js ───────────────────────────────────────────────────────────────
if command -v node &>/dev/null && node -e "process.exit(+process.versions.node.split('.')[0] >= 18 ? 0 : 1)" 2>/dev/null; then
  success "Node.js $(node --version) already installed."
else
  info "Installing Node.js 20 LTS..."
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - >/dev/null
  sudo apt-get install -y nodejs >/dev/null
  success "Node.js $(node --version) installed."
fi

# ─── 2. npm dependencies ──────────────────────────────────────────────────────
info "Installing server dependencies..."
(cd "$SERVER_DIR" && npm install --omit=dev 2>&1 | tail -3)
success "Dependencies installed."

# ─── 3. pm2 ───────────────────────────────────────────────────────────────────
if ! command -v pm2 &>/dev/null; then
  info "Installing pm2 (process manager)..."
  sudo npm install -g pm2 >/dev/null
  success "pm2 installed."
else
  success "pm2 already installed."
fi

# ─── 4. cloudflared ───────────────────────────────────────────────────────────
if ! command -v cloudflared &>/dev/null; then
  info "Installing cloudflared..."
  ARCH=$(dpkg --print-architecture)
  curl -fsSL "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${ARCH}.deb" -o /tmp/cloudflared.deb
  sudo dpkg -i /tmp/cloudflared.deb >/dev/null
  rm /tmp/cloudflared.deb
  success "cloudflared installed."
else
  success "cloudflared already installed."
fi

# ─── 5. .env file ─────────────────────────────────────────────────────────────
ENV_FILE="$SERVER_DIR/.env"
if [[ -f "$ENV_FILE" ]]; then
  warn ".env already exists — skipping. Edit $ENV_FILE manually if needed."
else
  info "Setting up .env — you will be prompted for each value."
  echo ""

  read -rp "  Bambu Access Token  (Handy app → Account → Privacy & Security): " BAMBU_TOKEN
  read -rp "  Bambu Region        (us / eu / cn) [us]: " BAMBU_REGION
  BAMBU_REGION="${BAMBU_REGION:-us}"
  read -rp "  Gmail address       (for sending notifications): " EMAIL_USER
  read -rsp "  Gmail App Password  (16-char, no spaces): " EMAIL_PASS; echo ""
  read -rsp "  TA Password         (make it strong, TAs will use this): " TA_PASS; echo ""
  read -rp "  Frontend URL        (GitHub Pages URL, no trailing slash): " FRONTEND_URL
  read -rp "  Server port         [3000]: " PORT
  PORT="${PORT:-3000}"

  cat > "$ENV_FILE" <<EOF
BAMBU_ACCESS_TOKEN=$BAMBU_TOKEN
BAMBU_REGION=$BAMBU_REGION
TA_PASSWORD=$TA_PASS
EMAIL_USER=$EMAIL_USER
EMAIL_APP_PASSWORD=$EMAIL_PASS
FRONTEND_URL=$FRONTEND_URL
PORT=$PORT
EOF
  chmod 600 "$ENV_FILE"
  success ".env written and locked to owner-read only."
fi

# ─── 6. Printer serials reminder ──────────────────────────────────────────────
echo ""
warn "ACTION NEEDED: Edit server/printers.json and replace every SERIAL_PRINTER_XX"
warn "with the real serial number printed on each Bambu printer."

# ─── 7. Start cloudflared tunnel & capture URL ────────────────────────────────
echo ""
info "Starting a temporary Cloudflare Tunnel to get your public URL..."
info "(This URL changes each restart — set up a named tunnel later for a stable URL)"
echo ""

# Run cloudflared in background, capture output
CLOUDFLARE_LOG="/tmp/cloudflared-setup.log"
cloudflared tunnel --url "http://localhost:${PORT:-3000}" > "$CLOUDFLARE_LOG" 2>&1 &
CF_PID=$!

# Poll for the tunnel URL (up to 20 seconds)
CF_URL=""
for i in $(seq 1 20); do
  CF_URL=$(grep -oP 'https://[a-z0-9\-]+\.trycloudflare\.com' "$CLOUDFLARE_LOG" 2>/dev/null | head -1 || true)
  [[ -n "$CF_URL" ]] && break
  sleep 1
done

if [[ -z "$CF_URL" ]]; then
  warn "Could not auto-detect tunnel URL. Check $CLOUDFLARE_LOG manually."
  warn "Once you have the URL, create config.js with: window.BAMBU_CONFIG = { API_URL: 'https://...' };"
else
  success "Tunnel URL: $CF_URL"
  echo ""
  info "Writing config.js with this URL..."
  cat > "$REPO_DIR/config.js" <<EOF
window.BAMBU_CONFIG = {
  API_URL: '$CF_URL',
};
EOF
  success "config.js written. Commit and push it so GitHub Pages can reach the server."
  echo ""
  warn "NOTE: This URL is temporary and changes on restart."
  warn "For a stable URL, set up a named Cloudflare Tunnel:"
  warn "  https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/get-started/"
fi

# ─── 8. Start server with pm2 ─────────────────────────────────────────────────
echo ""
info "Starting server with pm2..."
pm2 start "$SERVER_DIR/index.js" --name bambu-queue 2>/dev/null || pm2 restart bambu-queue
pm2 save >/dev/null
echo ""
success "Server is running! Use 'pm2 logs bambu-queue' to watch output."

# Auto-start on boot
if ! pm2 startup 2>&1 | grep -q "already"; then
  STARTUP_CMD=$(pm2 startup 2>&1 | grep "sudo" | tail -1)
  echo ""
  warn "Run this command to enable auto-start on boot:"
  warn "  $STARTUP_CMD"
fi

echo ""
echo -e "${GREEN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo -e "${GREEN}  Setup complete!${NC}"
echo -e "${GREEN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
echo ""
echo "  Server:      pm2 logs bambu-queue"
echo "  Restart:     pm2 restart bambu-queue"
echo "  Stop:        pm2 stop bambu-queue"
[[ -n "$CF_URL" ]] && echo "  Tunnel URL:  $CF_URL"
echo ""
