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

# v1.2.11: the secrets file lives IN THE WORKSPACE, next to the database it
# protects. It used to live in $HOME, which a codespace rebuild wipes while
# the workspace (and DB) survives — the regenerated ENCRYPTION_KEY then made
# every saved service key (Gemini/HF/…) unreadable and the owner had to
# re-enter them all. Migrate the $HOME copy on first run so keys saved
# before this fix keep working.
SECRETS_FILE="$(pwd)/.dva-secrets.env"
if [ ! -f "$SECRETS_FILE" ] && [ -f "$HOME/dva-secrets.env" ]; then
  cp "$HOME/dva-secrets.env" "$SECRETS_FILE"
  chmod 600 "$SECRETS_FILE"
fi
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
PORT=7860 NODE_ENV=production setsid nohup bun run server.ts > /tmp/dva-server.log 2>&1 < /dev/null &
echo "Dream Video AI starting on :7860"
