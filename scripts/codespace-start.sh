#!/bin/bash
# Dream Video AI - Codespace bootstrap (runs on every codespace start).
set -e
cd "$(dirname "$0")/.."

if ! command -v bun >/dev/null 2>&1; then
  npm install -g bun >/dev/null 2>&1 || true
fi
if ! command -v ffmpeg >/dev/null 2>&1; then
  sudo apt-get update -qq && sudo apt-get install -y -qq ffmpeg >/dev/null 2>&1 || true
fi

SECRETS_FILE="$HOME/dva-secrets.env"
if [ ! -f "$SECRETS_FILE" ]; then
  {
    printf 'JWT_SECRET=%s\n' "$(openssl rand -hex 32)"
    printf 'ENCRYPTION_KEY=%s\n' "$(openssl rand -hex 32)"
  } > "$SECRETS_FILE"
  chmod 600 "$SECRETS_FILE"
fi
set -a
. "$SECRETS_FILE"
set +a

git pull --ff-only origin main || true
bun install --silent
bun run build

pkill -f "bun run server.ts" 2>/dev/null || true
sleep 1
PORT=7860 NODE_ENV=production nohup bun run server.ts > /tmp/dva-server.log 2>&1 &
echo "Dream Video AI starting on :7860"
