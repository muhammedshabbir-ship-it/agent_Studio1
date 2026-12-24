#!/bin/sh
# Starts the vault service against the Airwallex SANDBOX. Reads server/airwallex-sandbox.env.
set -e
cd "$(dirname "$0")/.."
ENV_FILE=server/airwallex-sandbox.env
[ -f "$ENV_FILE" ] || { echo "Copy server/airwallex-sandbox.env.example to $ENV_FILE and fill in your Airwallex sandbox keys."; exit 1; }
set -a; . "./$ENV_FILE"; set +a
[ "$AIRWALLEX_ENV" = "sandbox" ] || { echo "This script is for AIRWALLEX_ENV=sandbox only."; exit 1; }
gen() { node -e "console.log(require('crypto').randomBytes($1).toString('hex'))"; }
if [ -z "$ADMIN_SECRET" ]; then ADMIN_SECRET=$(gen 24); echo "ADMIN_SECRET=$ADMIN_SECRET" >> "$ENV_FILE"; echo "Generated ADMIN_SECRET (saved to $ENV_FILE). Use it to connect in Vault Terminal > Live service."; fi
if [ -z "$WEBHOOK_SECRET" ]; then WEBHOOK_SECRET=$(gen 24); echo "WEBHOOK_SECRET=$WEBHOOK_SECRET" >> "$ENV_FILE"; fi
if [ -z "$AGENT_TOKENS" ]; then AGENT_TOKENS="{\"$(gen 16)\":\"routing\",\"$(gen 16)\":\"settlement\",\"$(gen 16)\":\"treasury\",\"$(gen 16)\":\"auditor\",\"$(gen 16)\":\"archivist\"}"; echo "AGENT_TOKENS='$AGENT_TOKENS'" >> "$ENV_FILE"; echo "Generated agent tokens (saved to $ENV_FILE) for server/vault-mcp.js."; fi
export ADMIN_SECRET WEBHOOK_SECRET AGENT_TOKENS
exec node server/vault-service.js
