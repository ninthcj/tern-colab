# tern-colab

A native [Tern](https://github.com/can1357/tern) plugin and standalone MCP backend for Google Colab: multi-account CU balance & burn-rate monitoring, active GPU/TPU runtime telemetry, true WebSocket keep-alive, GPU sniper queue with 429 backoff, no-TUN proxy engine, and ready-to-use MCP servers for coding agents (e.g., OMP) — with zero external npm dependencies.

## Features

- **Native Multi-Tab Tern Panel** (`Shift+Alt+C` or `Colab: Open Panel`):
  - **Overview**: multi-account total CU balance, hourly burn rate & ETA, cross-account active runtimes with region badge, `BUSY` kernel indicator, 90-minute idle countdown (`TTL`), live CPU/GPU/VRAM/RAM/Disk meters, one-click Copy, single-runtime Keep-Alive, and two-step Delete.
  - **Sniper**: pick target account, browse eligible GPU/TPU/CPU specs (`A100`, `L4`, `T4`, `H100`, `TPU`, etc.), one-shot **Create** or background **Snipe** with 429 exponential backoff, live logs, and native OS notification with sound when acquired.
  - **Accounts**: multi-account summary, Switch, Re-auth, Rename, per-account `client_secret.json` binding, Remove, and optional read-only import from `agy-colab-panel`.
  - **Settings**: 4-minute WebSocket keep-alive (silent execute on idle kernels, `kernel_info` on busy kernels), custom sniper poll interval (`15s`–`300s`), built-in **No-TUN Proxy Engine** (HTTP/HTTPS/SOCKS5, auto-detect local proxies, connectivity & latency test, automatic external-proxy backoff), and OAuth client management.
- **Status Bar & Widget Bar**: live accelerator / multi-account CU status with hover card and quick actions (`Open Panel`, `Keep-Alive`, `Refresh`), plus commands (`Colab: Switch Account`, `Colab: Toggle Keep-Alive`, `Colab: Detect & Test Proxy`).
- **Bundled Agent-Optimized MCP Servers & Skill (for OMP / MCP clients)**:
  - `backend/mcp-official-bridge.mjs`: Stdio-to-HTTP OAuth bridge for Google Colab's official MCP (`https://colaboratory.googleapis.com/mcp`), reusing `tern-colab`'s credentials, single-flight token refresh, and no-TUN proxy engine; deduplicates overlapping management tools (exposes 6 execution/session tools by default; set `COLAB_MCP_EXPOSE_ALL=1` to expose all) and auto-generates `execute_code` `executionId`.
  - `backend/mcp-sniper.mjs`: Consolidated 8-tool MCP server (`colab_panel_overview`, `colab_accounts_switch`, `colab_panel_specs`, `colab_runtime_create`, `colab_sniper`, `colab_runtime_keepalive`, `colab_runtime_delete`, `colab_proxy_status`) with compact responses and actionable `retryable`/`next_action` hints.
  - `skills/tern-colab/SKILL.md`: Concise agent operating playbook (symlink to `~/.agents/skills/tern-colab`).

## Install

Requirements: **Tern** and **Node.js >= 22**.

```bash
git clone https://github.com/ninthcj/tern-colab.git ~/Project/tern-colab
ln -s ~/Project/tern-colab ~/.local/share/tern/plugins/tern-colab
```

Reload plugins (`tern plugin reload tern-colab`) and press **`Shift+Alt+C`** (or run **`Colab: Open Panel`**).

## MCP Configuration (OMP)

Add both servers to `~/.omp/agent/mcp.json`:

```json
{
  "mcpServers": {
    "google-colab": {
      "enabled": true,
      "command": "/usr/bin/node",
      "args": ["/path/to/tern-colab/backend/mcp-official-bridge.mjs"]
    },
    "colab-panel-sniper": {
      "enabled": true,
      "command": "/usr/bin/node",
      "args": ["/path/to/tern-colab/backend/mcp-sniper.mjs"]
    }
  }
}
```

## Authentication

1. Create a **Desktop App** OAuth 2.0 Client in Google Cloud Console and import it via **Accounts -> Import client_secret.json** (or save to `~/.config/tern-colab/client_secret.json`).
2. Click **Add Account (Google OAuth)** to sign in.

## Development & Tests

```bash
npm test
```

## License

MIT
