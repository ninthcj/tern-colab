---
name: tern-colab
description: Manage Google Colab GPUs/TPUs, CU budgets, background sniping, WebSocket keep-alive, and remote Python execution via the tern-colab MCP servers (`colab-panel-sniper` + `google-colab`). Use when running GPU workloads, checking CU balance, allocating/deleting Colab runtimes, or troubleshooting Colab connectivity.
---

# Tern Colab Playbook

## Tool Division (Single Source of Truth)
- **Lifecycle, CU, Multi-Account, Keep-Alive, Sniper, Proxy** -> `colab-panel-sniper`:
  - `colab_panel_overview` (start here: total CU, active runtimes, TTL, GPU usage)
  - `colab_panel_specs` (eligible specs only by default)
  - `colab_runtime_create` (one-shot allocation; returns `runtime.name` directly)
  - `colab_sniper(action="start"|"stop"|"status")` (background queue with 429 backoff)
  - `colab_runtime_keepalive` (WS heartbeat resetting 90m idle timer)
  - `colab_runtime_delete` (stop CU billing immediately)
  - `colab_accounts_switch` / `colab_proxy_status`
- **Session & Code Execution** -> `google-colab`:
  - `create_session` -> `execute_code` (`executionId` is auto-generated) -> `delete_session`

## Operating Rules
1. **Check before creating**: Call `colab_panel_overview(manual=false)` or `manual=true` first to reuse an existing active runtime instead of spinning up a duplicate GPU.
2. **Never loop `colab_runtime_create` on capacity/429**: If `colab_runtime_create` returns `retryable: true`, switch immediately to `colab_sniper(action="start", ...)` or pick an alternative eligible spec.
3. **Protect long runs**: Confirm `keep_alive.enabled` is `true` before long training/eval jobs; use `colab_runtime_keepalive` if `idle_remaining_sec < 900`.
4. **Stop billing when done**: Once results are downloaded/verified and the user no longer needs the GPU, call `colab_runtime_delete` (or ask before keeping an expensive A100/H100 idle).
5. **Cross-account safety**: Pass `account` directly to `colab_runtime_create`, `colab_sniper`, `colab_runtime_delete`, or `colab_panel_specs` instead of mutating the global active account unless switching is explicitly requested.
