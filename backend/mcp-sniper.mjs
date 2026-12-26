#!/usr/bin/env node
/**
 * Agent-optimized Colab Lifecycle, Sniper, Multi-Account & Proxy MCP Server
 * backed by tern-colab's detached local daemon.
 *
 * Single source of truth shared between OMP and Tern Colab panel:
 * - Compact token-efficient responses by default.
 * - Actionable retryable/next_action hints on allocation/auth failures.
 * - Consolidated 8-tool surface (plus legacy sniper aliases for backwards compat).
 */

import readline from 'node:readline';
import { callDaemon } from './cli.mjs';

const SERVER_NAME = 'colab-panel-sniper';
const SERVER_VERSION = '2.3.0-agent-opt';

export function resolveTargetSpec(args = {}) {
  let accelerator = String(args.accelerator || '').trim().toUpperCase();
  if (accelerator === 'CPU') accelerator = 'NONE';
  if (accelerator === 'TPU') accelerator = 'V5E1';
  if (!accelerator) throw new Error('accelerator is required');

  let variant = String(args.variant || '').trim().toUpperCase();
  if (!variant || variant === 'DEFAULT') {
    if (accelerator === 'NONE') variant = 'VARIANT_CPU';
    else if (/^V[0-9]/.test(accelerator) || accelerator.includes('TPU')) variant = 'VARIANT_TPU';
    else variant = 'VARIANT_GPU';
  } else if (!variant.startsWith('VARIANT_')) {
    variant = `VARIANT_${variant}`;
  }

  let shape = String(args.shape || 'SHAPE_STANDARD').trim().toUpperCase();
  if (shape === 'STANDARD') shape = 'SHAPE_STANDARD';
  else if (shape === 'HIGHMEM') shape = 'SHAPE_HIGHMEM';
  else if (!shape.startsWith('SHAPE_')) shape = `SHAPE_${shape}`;

  return { variant, accelerator, shape };
}

function summarizeRuntime(rt) {
  const m = rt.metrics || {};
  const g0 = Array.isArray(m.gpus) && m.gpus[0] ? m.gpus[0] : null;
  return {
    name: rt.name,
    label: rt.label,
    state: rt.state,
    account_id: rt.account_id || '',
    account_label: rt.account_label || '',
    region: rt.region || '',
    cu_per_hour: rt.cu_per_hour ?? null,
    idle_remaining_sec: typeof m.idle_remaining_sec === 'number' ? m.idle_remaining_sec : null,
    busy_kernels: typeof m.busy_kernels === 'number' ? m.busy_kernels : null,
    cpu_pct: typeof m.cpu_pct === 'number' ? m.cpu_pct : null,
    ram_pct: typeof m.ram?.pct === 'number' ? m.ram.pct : null,
    gpu_vram_pct: typeof g0?.mem_pct === 'number' ? g0.mem_pct : null,
    gpu_util_pct: typeof g0?.util_pct === 'number' ? g0.util_pct : null,
  };
}

function summarizeOverview(state, { includeSpecs = false } = {}) {
  const s = state || {};
  const accounts = (s.accounts || []).map((a) => ({
    id: a.id,
    label: a.label,
    active: a.active,
    usable: a.usable,
    tier: a.tier,
    balance: a.balance,
    hourly_rate: a.hourly_rate,
    active_runtimes: a.active_runtimes,
    ...(a.error ? { error: a.error } : {}),
  }));
  const sniper = s.sniper
    ? {
        running: s.sniper.running,
        account_id: s.sniper.account_id,
        target: s.sniper.target?.label || null,
        attempts: s.sniper.attempts,
        backoff_sec: s.sniper.backoff_sec || 0,
        status_text: s.sniper.status_text,
        last_acquired_label: s.sniper.last_acquired_label || '',
        recent_logs: (s.sniper.logs || []).slice(0, 5),
      }
    : null;
  const out = {
    ok: true,
    active_account: s.active_account,
    tier: s.tier,
    total_balance: s.total_balance ?? s.ccu?.balance ?? null,
    total_hourly_rate: s.total_hourly_rate ?? s.ccu?.hourly_rate ?? 0,
    accounts,
    all_runtimes: (s.all_runtimes || s.runtimes || []).map(summarizeRuntime),
    specs_count: (s.specs || []).length,
    keep_alive: s.keep_alive
      ? {
          enabled: s.keep_alive.enabled,
          runs: s.keep_alive.runs,
          last_ws_summary: s.keep_alive.last_ws_summary || '',
          last_error: s.keep_alive.last_error || '',
        }
      : null,
    sniper,
    proxy_mode: s.proxy?.effective_mode || 'direct',
    ...(s.error ? { error: s.error } : {}),
  };
  if (includeSpecs) {
    out.specs = (s.specs || []).filter((sp) => sp.eligible !== false);
  }
  return out;
}

function classifyErrorHint(errorMsg) {
  const msg = String(errorMsg || '');
  if (/429|RESOURCE_EXHAUSTED|capacity|unavailable|quota/i.test(msg)) {
    return {
      retryable: true,
      next_action: 'Use colab_sniper(action="start", ...) to queue in background with 429 backoff, or pick another spec via colab_panel_specs.',
    };
  }
  if (/401|403|No Colab account|Needs sign-in|auth/i.test(msg)) {
    return {
      retryable: false,
      next_action: 'Ask the user to sign in or re-authorize in the Tern Colab Panel (Shift+Alt+C -> Accounts).',
    };
  }
  return { retryable: false, next_action: '' };
}

export const TOOLS = [
  {
    name: 'colab_panel_overview',
    description:
      'Get compact multi-account Colab overview (total CU, burn rate, active runtimes with region/TTL/GPU usage, keep-alive, sniper, proxy mode). Call this first before creating or deleting runtimes.',
    inputSchema: {
      type: 'object',
      properties: {
        manual: { type: 'boolean', description: 'Force live refresh (default true). Set false for instant cached read.' },
        account: { type: 'string', description: 'Optional: switch active account before refreshing.' },
        include_specs: { type: 'boolean', description: 'Include eligible specs inline (default false; use colab_panel_specs when needed).' },
      },
    },
  },
  {
    name: 'colab_accounts_switch',
    description: 'List all configured Colab accounts (CU, tier, active runtimes) or switch the active account.',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: 'Optional: account email or label to switch to. Omit to list only.' },
      },
    },
  },
  {
    name: 'colab_panel_specs',
    description: 'List available GPU/TPU/CPU specs (variant, accelerator, shape) for the active or specified account.',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: 'Optional: query a specific account without switching active account.' },
        eligible_only: { type: 'boolean', description: 'Only return eligible specs (default true).' },
      },
    },
  },
  {
    name: 'colab_runtime_create',
    description:
      'Create a Colab GPU/TPU/CPU runtime once and return its runtime.name directly (ready for google-colab:create_session). If capacity is full, use colab_sniper instead of manual retries.',
    inputSchema: {
      type: 'object',
      properties: {
        accelerator: { type: 'string', description: 'Accelerator: G4, A100, L4, T4, H100, V5E1, V6E1, or NONE (CPU).' },
        shape: {
          type: 'string',
          description: 'Memory shape: SHAPE_STANDARD (default) or SHAPE_HIGHMEM (accepts STANDARD / HIGHMEM).',
          enum: ['SHAPE_STANDARD', 'SHAPE_HIGHMEM', 'STANDARD', 'HIGHMEM'],
        },
        variant: { type: 'string', description: 'Optional: VARIANT_GPU / VARIANT_TPU / VARIANT_CPU (auto-inferred).' },
        account: { type: 'string', description: 'Optional: target account email/label (does not change active account).' },
      },
      required: ['accelerator'],
    },
  },
  {
    name: 'colab_sniper',
    description:
      'Control the persistent background GPU/TPU sniper queue (with automatic 429 exponential backoff, synced with Tern Panel).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: 'start, stop, or status (default status).',
          enum: ['start', 'stop', 'status'],
        },
        accelerator: { type: 'string', description: 'Required when action="start": e.g. A100, L4, T4, H100, G4, V5E1.' },
        shape: {
          type: 'string',
          description: 'Optional for action="start": SHAPE_STANDARD or SHAPE_HIGHMEM.',
          enum: ['SHAPE_STANDARD', 'SHAPE_HIGHMEM', 'STANDARD', 'HIGHMEM'],
        },
        variant: { type: 'string', description: 'Optional for action="start" (auto-inferred).' },
        interval: { type: 'number', description: 'Optional retry interval in seconds (15-300, default 30).' },
        account: { type: 'string', description: 'Optional target account for action="start".' },
      },
    },
  },
  {
    name: 'colab_runtime_keepalive',
    description: 'Toggle 4-minute background keep-alive or trigger an immediate WebSocket heartbeat (resets 90m idle timer).',
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'Optional: enable/disable background keep-alive timer.' },
        trigger: { type: 'boolean', description: 'Trigger an immediate WS heartbeat (default true).' },
        account: { type: 'string', description: 'Optional: limit heartbeat to one account.' },
        runtime_name: { type: 'string', description: 'Optional: limit heartbeat to one runtime name.' },
      },
    },
  },
  {
    name: 'colab_runtime_delete',
    description: 'Delete/release a Colab runtime to stop CU billing (supports cross-account deletion). Always delete idle GPUs when finished.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Runtime name, e.g. runtimes/xxx.' },
        account: { type: 'string', description: 'Optional: owning account email or label.' },
      },
      required: ['name'],
    },
  },
  {
    name: 'colab_proxy_status',
    description: 'Inspect no-TUN proxy status, auto-detect local proxies, or test proxy connectivity/latency to Colab.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: 'status (default), detect, or test.',
          enum: ['status', 'detect', 'test'],
        },
        url: { type: 'string', description: 'Optional proxy URL when action="test".' },
        apply: { type: 'boolean', description: 'Auto-apply recommended proxy when action="detect".' },
      },
    },
  },
];

export function createSniperMcpServer({ daemonCall = callDaemon } = {}) {
  async function maybeSwitchAccount(account) {
    if (!account || typeof account !== 'string' || !account.trim()) return null;
    const res = await daemonCall('/accounts/switch', { body: { account: account.trim() }, timeoutMs: 30_000 });
    if (!res?.ok) throw new Error(res?.error || `Failed to switch account: ${account}`);
    return res;
  }

  async function runSniperAction(action, args = {}) {
    if (action === 'start') {
      const spec = resolveTargetSpec(args);
      const intervalSec = args.interval !== undefined ? Math.max(15, Math.min(300, Number(args.interval) || 30)) : undefined;
      const res = await daemonCall('/sniper/start', {
        body: {
          spec,
          interval_sec: intervalSec,
          account_id: args.account || null,
        },
      });
      if (!res?.ok) {
        const errMsg = res?.error || 'Failed to start sniper';
        return { ok: false, error: errMsg, ...classifyErrorHint(errMsg) };
      }
      return { ok: true, queue: res.state?.sniper || null };
    }
    if (action === 'stop') {
      const res = await daemonCall('/sniper/stop', { method: 'POST' });
      if (!res?.ok) return { ok: false, error: res?.error || 'Failed to stop sniper' };
      return { ok: true, queue: res.state?.sniper || null };
    }
    const res = await daemonCall('/state', { method: 'GET' });
    if (!res?.ok) return { ok: false, error: res?.error || 'Failed to read sniper status' };
    return { ok: true, queue: res.state?.sniper || null };
  }

  async function handleToolCall(name, args = {}) {
    switch (name) {
      case 'colab_panel_overview': {
        let res;
        if (args.account) {
          res = await maybeSwitchAccount(args.account);
        } else if (args.manual === false) {
          res = await daemonCall('/state', { method: 'GET' });
        } else {
          res = await daemonCall('/refresh', { method: 'POST', timeoutMs: 30_000 });
        }
        if (!res?.ok) {
          const errMsg = res?.error || 'Failed to get overview from tern-colab daemon';
          return { ok: false, error: errMsg, ...classifyErrorHint(errMsg) };
        }
        return summarizeOverview(res.state, { includeSpecs: args.include_specs === true });
      }

      case 'colab_accounts_switch': {
        if (args.account) {
          const res = await maybeSwitchAccount(args.account);
          return {
            ok: true,
            active_account: res.state?.active_account,
            total_balance: res.state?.total_balance ?? null,
            accounts: (res.state?.accounts || []).map(({ specs: _omit, ...rest }) => rest),
          };
        }
        const res = await daemonCall('/state', { method: 'GET' });
        if (!res?.ok) return { ok: false, error: res?.error || 'Failed to read accounts' };
        return {
          ok: true,
          active_account: res.state?.active_account,
          total_balance: res.state?.total_balance ?? null,
          accounts: (res.state?.accounts || []).map(({ specs: _omit, ...rest }) => rest),
        };
      }

      case 'colab_panel_specs': {
        let res = await daemonCall('/state', { method: 'GET' });
        if (res?.ok && (!Array.isArray(res.state?.specs) || res.state.specs.length === 0)) {
          res = await daemonCall('/refresh', { method: 'POST', timeoutMs: 30_000 });
        }
        if (!res?.ok) return { ok: false, error: res?.error || 'Failed to list specs' };
        const eligibleOnly = args.eligible_only !== false;
        let specs = res.state?.specs || [];
        let account = res.state?.active_account?.email || res.state?.active_account?.id || '';
        if (args.account) {
          const q = String(args.account).trim().toLowerCase();
          const hit = (res.state?.accounts || []).find(
            (a) => a.id?.toLowerCase() === q || a.email?.toLowerCase() === q || a.label?.toLowerCase() === q
          );
          if (!hit) return { ok: false, error: `Account not found: ${args.account}` };
          account = hit.email || hit.id;
          specs = hit.specs || [];
        }
        if (eligibleOnly) specs = specs.filter((sp) => sp.eligible !== false);
        return {
          ok: true,
          account,
          specs: specs.map((sp) => ({
            key: sp.key,
            label: sp.label,
            variant: sp.variant,
            accelerator: sp.accelerator,
            shape: sp.shape,
            ...(eligibleOnly ? {} : { eligible: sp.eligible !== false }),
          })),
        };
      }

      case 'colab_runtime_create': {
        const spec = resolveTargetSpec(args);
        const res = await daemonCall('/runtimes/create', {
          body: { spec, account_id: args.account || null },
          timeoutMs: 190_000,
        });
        if (!res?.ok) {
          const errMsg = res?.error || 'Failed to create runtime';
          return { ok: false, error: errMsg, ...classifyErrorHint(errMsg) };
        }
        return {
          ok: true,
          label: res.label,
          account_id: res.account_id,
          runtime: res.runtime ? summarizeRuntime(res.runtime) : null,
          next_action: res.runtime?.name
            ? `Pass runtimeName="${res.runtime.name}" to google-colab:create_session to run code; delete with colab_runtime_delete when finished.`
            : '',
        };
      }

      case 'colab_sniper': {
        const action = String(args.action || 'status').trim().toLowerCase();
        return await runSniperAction(action, args);
      }

      // Legacy aliases for backwards compatibility with older prompts/sessions
      case 'colab_sniper_start':
        return await runSniperAction('start', args);
      case 'colab_sniper_stop':
        return await runSniperAction('stop', args);
      case 'colab_sniper_status':
        return await runSniperAction('status', args);

      case 'colab_runtime_keepalive': {
        let lastRes = null;
        if (typeof args.enabled === 'boolean') {
          lastRes = await daemonCall('/config', { body: { keep_alive_enabled: args.enabled } });
          if (!lastRes?.ok) {
            return { ok: false, error: lastRes?.error || 'Failed to update keep-alive config' };
          }
        }
        if (args.trigger !== false) {
          lastRes = await daemonCall('/keepalive/trigger', {
            body: {
              account_id: args.account || null,
              runtime_name: args.runtime_name || null,
            },
            timeoutMs: 35_000,
          });
        }
        if (!lastRes) {
          lastRes = await daemonCall('/state', { method: 'GET' });
        }
        return {
          ok: Boolean(lastRes?.ok),
          pinged: lastRes?.pinged ?? null,
          ws_summary: lastRes?.ws_summary || '',
          keep_alive: lastRes?.state?.keep_alive || null,
          ...(lastRes?.error ? { error: lastRes.error } : {}),
        };
      }

      case 'colab_runtime_delete': {
        const raw = String(args.name || '').trim();
        if (!raw) throw new Error('name is required');
        const res = await daemonCall('/runtimes/delete', {
          body: { name: raw, account_id: args.account || null },
          timeoutMs: 30_000,
        });
        if (!res?.ok) {
          const errMsg = res?.error || 'Failed to delete runtime';
          return { ok: false, error: errMsg, ...classifyErrorHint(errMsg) };
        }
        return {
          ok: true,
          deleted: raw,
          remaining_runtimes: (res.state?.all_runtimes || res.state?.runtimes || []).map(summarizeRuntime),
        };
      }

      case 'colab_proxy_status': {
        const action = String(args.action || 'status').trim().toLowerCase();
        if (action === 'detect') {
          const res = await daemonCall('/proxy/detect', {
            body: { apply: args.apply === true },
            timeoutMs: 15_000,
          });
          if (!res?.ok) return { ok: false, error: res?.error || 'Proxy detect failed' };
          return {
            ok: true,
            recommended: res.recommended || null,
            candidates: res.candidates || [],
            proxy_mode: res.state?.proxy?.effective_mode || 'direct',
          };
        }
        if (action === 'test') {
          const res = await daemonCall('/proxy/test', {
            body: { url: args.url || '' },
            timeoutMs: 15_000,
          });
          return {
            ok: Boolean(res?.ok),
            test: {
              ok: Boolean(res?.ok),
              mode: res?.mode || '',
              url: res?.url || '',
              latency_ms: res?.latency_ms ?? null,
              error: res?.error || '',
            },
          };
        }
        const res = await daemonCall('/state', { method: 'GET' });
        if (!res?.ok) return { ok: false, error: res?.error || 'Failed to read proxy status' };
        return { ok: true, proxy: res.state?.proxy || null };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  async function handleMessage(msg, sendJson) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      if (msg?.id !== undefined && msg?.id !== null) {
        sendJson({ jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'Invalid Request' } });
      }
      return;
    }
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    if (method === 'initialize') {
      if (!isNotification) {
        sendJson({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          },
        });
      }
      return;
    }
    if (method === 'notifications/initialized' || method === 'initialized' || method === 'notifications/cancelled') return;
    if (method === 'ping') {
      if (!isNotification) sendJson({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'tools/list') {
      if (!isNotification) sendJson({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (method === 'tools/call') {
      if (isNotification) return; // Never execute tool side effects for notifications
      try {
        const result = await handleToolCall(params?.name, params?.arguments || {});
        sendJson({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            isError: result?.ok === false,
          },
        });
      } catch (err) {
        sendJson({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ ok: false, error: String(err?.message || err) }, null, 2) }],
            isError: true,
          },
        });
      }
      return;
    }
    if (!isNotification) {
      sendJson({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  }

  return { handleMessage, handleToolCall };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const srv = createSniperMcpServer();
  const sendJson = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      sendJson({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    srv.handleMessage(msg, sendJson).catch((err) => {
      if (msg?.id !== undefined && msg?.id !== null) {
        sendJson({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: String(err?.message || err) } });
      }
    });
  });
}
