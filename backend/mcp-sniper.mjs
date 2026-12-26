#!/usr/bin/env node
/**
 * Standalone Colab Sniper, Runtime, Multi-Account & Proxy MCP Server
 * backed by tern-colab's detached local daemon.
 *
 * Single source of truth shared between OMP and Tern Colab panel:
 * - Auto-starts tern-colab daemon on demand via ./cli.mjs callDaemon().
 * - Real-time bidirectional sync with the Tern Colab panel.
 */

import readline from 'node:readline';
import { callDaemon } from './cli.mjs';

const SERVER_NAME = 'colab-panel-sniper';
const SERVER_VERSION = '2.2.0-tern-colab';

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

export const TOOLS = [
  {
    name: 'colab_panel_overview',
    description:
      '获取 Colab 多账号完整概览（与 Tern 面板实时同步）：订阅等级、总 CU 余额与烧卡速率、跨账号全部活跃实例（含区域/空闲倒计时/硬件遥测）、可用规格、WS 保活状态、代理状态及抢卡进度。',
    inputSchema: {
      type: 'object',
      properties: {
        manual: { type: 'boolean', description: '是否强制刷新最新状态，默认 true。' },
        account: { type: 'string', description: '可选：若指定且不同于当前账号，先切换到该账号再刷新。' },
      },
    },
  },
  {
    name: 'colab_accounts_switch',
    description: '列出所有已配置 Colab 账号的实时 CU/订阅/实例摘要，或切换当前激活账号（与 Tern 面板和 google-colab MCP 同步）。',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: '可选：要切换到的账号邮箱或别名；留空仅列出账号状态。' },
      },
    },
  },
  {
    name: 'colab_panel_specs',
    description: '列出指定或当前 Colab 账号可申请的所有 GPU / TPU / CPU 算力规格（variant, accelerator, shape）。',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: '可选：指定查询的账号邮箱或别名（无需切换全局激活账号）。' },
      },
    },
  },
  {
    name: 'colab_runtime_create',
    description: '单次直接创建一个 Colab GPU/TPU/CPU 运行时实例并等待分配完成（不进入循环抢卡队列）。',
    inputSchema: {
      type: 'object',
      properties: {
        accelerator: { type: 'string', description: '目标加速器，如 G4 / A100 / L4 / T4 / H100 / V5E1 / V6E1 / NONE。' },
        shape: {
          type: 'string',
          description: '内存规格：SHAPE_STANDARD 或 SHAPE_HIGHMEM（兼容 STANDARD / HIGHMEM），默认 SHAPE_STANDARD。',
          enum: ['SHAPE_STANDARD', 'SHAPE_HIGHMEM', 'STANDARD', 'HIGHMEM'],
        },
        variant: { type: 'string', description: '运行时变体，如 VARIANT_GPU / VARIANT_TPU / VARIANT_CPU，留空自动推断。' },
        account: { type: 'string', description: '可选：指定创建实例的目标账号（不修改全局激活账号）。' },
      },
      required: ['accelerator'],
    },
  },
  {
    name: 'colab_sniper_start',
    description:
      '启动后台排队抢算力任务（由 tern-colab daemon 持久运行，含 429 指数退避，与 Tern 面板实时同步，抢到后自动停止）。支持 G4、A100、L4、T4、H100、TPU、CPU。',
    inputSchema: {
      type: 'object',
      properties: {
        accelerator: { type: 'string', description: '目标加速器，如 G4 / A100 / L4 / T4 / H100 / V5E1 / V6E1 / NONE。' },
        shape: {
          type: 'string',
          description: '内存规格：SHAPE_STANDARD 或 SHAPE_HIGHMEM（兼容 STANDARD / HIGHMEM），默认 SHAPE_STANDARD。',
          enum: ['SHAPE_STANDARD', 'SHAPE_HIGHMEM', 'STANDARD', 'HIGHMEM'],
        },
        variant: { type: 'string', description: '运行时变体，如 VARIANT_GPU / VARIANT_TPU / VARIANT_CPU，留空自动推断。' },
        interval: { type: 'number', description: '重试间隔秒数（15~300），默认 30 秒。' },
        account: { type: 'string', description: '可选：指定抢卡目标账号（不修改全局激活账号）。' },
      },
      required: ['accelerator'],
    },
  },
  {
    name: 'colab_sniper_stop',
    description: '立即停止当前正在运行的后台排队抢算力任务。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'colab_sniper_status',
    description: '查询当前排队抢算力任务的实时状态、已尝试次数、退避秒数、最近错误、已抢到的实例信息以及最近日志。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'colab_runtime_keepalive',
    description: '开启/关闭后台自动保活，或立即对全部/指定 Colab 实例执行一次真 WebSocket 心跳保活（重置 90 分钟空闲计时器）。',
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: '可选：是否开启后台定时自动保活。' },
        trigger: { type: 'boolean', description: '是否立即触发一次保活心跳，默认 true。' },
        account: { type: 'string', description: '可选：仅对指定账号的实例执行保活。' },
        runtime_name: { type: 'string', description: '可选：仅对指定实例名执行保活。' },
      },
    },
  },
  {
    name: 'colab_runtime_delete',
    description: '释放/删除指定的 Colab 运行时实例（支持跨账号定向删除，无需切换全局激活账号）。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '实例名称，如 runtimes/xxx 或 xxx。' },
        account: { type: 'string', description: '可选：实例所属账号邮箱或别名。' },
      },
      required: ['name'],
    },
  },
  {
    name: 'colab_proxy_status',
    description: '查看当前免 TUN 代理状态、自动扫描本地可用代理，或测试代理到 Colab API 的连通性与延迟。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: '操作类型：status（仅查询）、detect（扫描本地代理）、test（测试当前或指定代理连通性），默认 status。',
          enum: ['status', 'detect', 'test'],
        },
        url: { type: 'string', description: '可选：仅 action=test 时测试指定代理 URL。' },
        apply: { type: 'boolean', description: '可选：仅 action=detect 时是否自动应用推荐代理。' },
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
        if (!res?.ok) return { ok: false, error: res?.error || 'Failed to get overview from tern-colab daemon' };
        return { ok: true, mode: 'tern-colab-daemon', ...res.state };
      }

      case 'colab_accounts_switch': {
        if (args.account) {
          const res = await maybeSwitchAccount(args.account);
          return {
            ok: true,
            mode: 'tern-colab-daemon',
            active_account: res.state?.active_account,
            total_balance: res.state?.total_balance ?? null,
            accounts: res.state?.accounts,
            state: res.state,
          };
        }
        const res = await daemonCall('/state', { method: 'GET' });
        if (!res?.ok) return { ok: false, error: res?.error || 'Failed to read accounts' };
        return {
          ok: true,
          mode: 'tern-colab-daemon',
          active_account: res.state?.active_account,
          total_balance: res.state?.total_balance ?? null,
          accounts: res.state?.accounts || [],
        };
      }

      case 'colab_panel_specs': {
        let res = await daemonCall('/state', { method: 'GET' });
        if (res?.ok && (!Array.isArray(res.state?.specs) || res.state.specs.length === 0)) {
          res = await daemonCall('/refresh', { method: 'POST', timeoutMs: 30_000 });
        }
        if (!res?.ok) return { ok: false, error: res?.error || 'Failed to list specs' };
        if (args.account) {
          const q = String(args.account).trim().toLowerCase();
          const hit = (res.state?.accounts || []).find(
            (a) => a.id?.toLowerCase() === q || a.email?.toLowerCase() === q || a.label?.toLowerCase() === q
          );
          if (!hit) return { ok: false, error: `Account not found: ${args.account}` };
          return {
            ok: true,
            mode: 'tern-colab-daemon',
            account: hit.email || hit.id,
            specs: hit.specs || [],
          };
        }
        return {
          ok: true,
          mode: 'tern-colab-daemon',
          account: res.state?.active_account?.email || res.state?.active_account?.id || '',
          specs: res.state?.specs || [],
        };
      }

      case 'colab_runtime_create': {
        const spec = resolveTargetSpec(args);
        const res = await daemonCall('/runtimes/create', {
          body: { spec, account_id: args.account || null },
          timeoutMs: 190_000,
        });
        if (!res?.ok) return { ok: false, error: res?.error || 'Failed to create runtime' };
        return {
          ok: true,
          mode: 'tern-colab-daemon',
          label: res.label,
          account_id: res.account_id,
          all_runtimes: res.state?.all_runtimes || res.state?.runtimes || [],
        };
      }

      case 'colab_sniper_start': {
        const spec = resolveTargetSpec(args);
        const intervalSec = args.interval !== undefined ? Math.max(15, Math.min(300, Number(args.interval) || 30)) : undefined;
        const res = await daemonCall('/sniper/start', {
          body: {
            spec,
            interval_sec: intervalSec,
            account_id: args.account || null,
          },
        });
        if (!res?.ok) return { ok: false, error: res?.error || 'Failed to start sniper' };
        return { ok: true, mode: 'tern-colab-daemon', queue: res.state?.sniper || null };
      }

      case 'colab_sniper_stop': {
        const res = await daemonCall('/sniper/stop', { method: 'POST' });
        if (!res?.ok) return { ok: false, error: res?.error || 'Failed to stop sniper' };
        return { ok: true, mode: 'tern-colab-daemon', queue: res.state?.sniper || null };
      }

      case 'colab_sniper_status': {
        const res = await daemonCall('/state', { method: 'GET' });
        if (!res?.ok) return { ok: false, error: res?.error || 'Failed to read sniper status' };
        return { ok: true, mode: 'tern-colab-daemon', queue: res.state?.sniper || null };
      }

      case 'colab_runtime_keepalive': {
        let lastRes = null;
        if (typeof args.enabled === 'boolean') {
          lastRes = await daemonCall('/config', { body: { keep_alive_enabled: args.enabled } });
          if (!lastRes?.ok) {
            return { ok: false, mode: 'tern-colab-daemon', error: lastRes?.error || 'Failed to update keep-alive config' };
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
          mode: 'tern-colab-daemon',
          pinged: lastRes?.pinged ?? null,
          ws_summary: lastRes?.ws_summary || '',
          keep_alive: lastRes?.state?.keep_alive || null,
          error: lastRes?.error || '',
        };
      }

      case 'colab_runtime_delete': {
        const raw = String(args.name || '').trim();
        if (!raw) throw new Error('name is required');
        const res = await daemonCall('/runtimes/delete', {
          body: { name: raw, account_id: args.account || null },
          timeoutMs: 30_000,
        });
        if (!res?.ok) return { ok: false, error: res?.error || 'Failed to delete runtime' };
        return {
          ok: true,
          mode: 'tern-colab-daemon',
          deleted: raw,
          all_runtimes: res.state?.all_runtimes || res.state?.runtimes || [],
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
            mode: 'tern-colab-daemon',
            recommended: res.recommended || null,
            candidates: res.candidates || [],
            proxy: res.state?.proxy || null,
          };
        }
        if (action === 'test') {
          const res = await daemonCall('/proxy/test', {
            body: { url: args.url || '' },
            timeoutMs: 15_000,
          });
          return {
            ok: Boolean(res?.ok),
            mode: 'tern-colab-daemon',
            test: {
              ok: Boolean(res?.ok),
              mode: res?.mode || '',
              url: res?.url || '',
              latency_ms: res?.latency_ms ?? null,
              error: res?.error || '',
            },
            proxy: res?.state?.proxy || null,
          };
        }
        const res = await daemonCall('/state', { method: 'GET' });
        if (!res?.ok) return { ok: false, error: res?.error || 'Failed to read proxy status' };
        return { ok: true, mode: 'tern-colab-daemon', proxy: res.state?.proxy || null };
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
