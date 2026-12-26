#!/usr/bin/env node
/**
 * Local Stdio -> Streamable HTTP OAuth Bridge for Google Colab Official MCP
 * Endpoint: https://colaboratory.googleapis.com/mcp
 *
 * Reuses tern-colab's store, OAuth token refresh (single-flight + disk persistence),
 * and no-TUN proxy engine (HTTP/HTTPS/SOCKS5 + external proxy backoff).
 */

import { randomUUID } from 'node:crypto';
import readline from 'node:readline';
import { createColabClient } from './colab-api.mjs';
import { createColabProxyFetcher } from './proxy.mjs';
import { createStore, getDataDir } from './store.mjs';

const DEFAULT_COLAB_MCP_URL = process.env.COLAB_MCP_URL || 'https://colaboratory.googleapis.com/mcp';
const EXPOSE_ALL_OFFICIAL_TOOLS = process.env.COLAB_MCP_EXPOSE_ALL === '1';
// Management tools (create/delete runtime, subscription, specs) live in colab-panel-sniper
// to avoid schema bloat and keep multi-account / sniper / keep-alive routing single-source.
const EXECUTION_TOOLS = new Set([
  'list_runtimes',
  'get_runtime',
  'list_sessions',
  'create_session',
  'delete_session',
  'execute_code',
]);

function validateMcpUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp = parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
  if (!isHttps && !isLocalHttp) {
    throw new Error(`Refusing insecure COLAB_MCP_URL scheme: ${parsed.protocol}`);
  }
  return parsed.toString();
}

export function parseSseMessages(text) {
  const results = [];
  const blocks = String(text || '').split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (!dataLines.length) continue;
    const payload = dataLines.join('\n').trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      results.push(JSON.parse(payload));
    } catch {}
  }
  return results;
}

export function normalizeToolCallRequest(msg) {
  if (msg?.method !== 'tools/call' || msg?.params?.name !== 'execute_code') return msg;
  const rawArgs = msg.params.arguments;
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  if (typeof args.executionId === 'string' && args.executionId.trim()) return msg;
  return {
    ...msg,
    params: {
      ...msg.params,
      arguments: {
        ...args,
        executionId: randomUUID(),
      },
    },
  };
}

export function normalizeToolsListResponse(res, { exposeAll = EXPOSE_ALL_OFFICIAL_TOOLS } = {}) {
  const tools = res?.result?.tools;
  if (!Array.isArray(tools)) return res;
  let changed = false;
  const filtered = exposeAll ? tools : tools.filter((t) => !t?.name || EXECUTION_TOOLS.has(t.name));
  if (filtered.length !== tools.length) changed = true;

  const nextTools = filtered.map((tool) => {
    if (tool?.name !== 'execute_code' || !tool.inputSchema || typeof tool.inputSchema !== 'object') {
      return tool;
    }
    const schema = { ...tool.inputSchema };
    if (Array.isArray(schema.required) && schema.required.includes('executionId')) {
      schema.required = schema.required.filter((k) => k !== 'executionId');
      changed = true;
    }
    if (schema.properties && typeof schema.properties === 'object' && schema.properties.executionId) {
      const execProp = { ...schema.properties.executionId };
      const desc = typeof execProp.description === 'string' ? execProp.description : '';
      if (!desc.includes('auto-generated')) {
        execProp.description = desc
          ? `${desc} (optional; auto-generated if omitted)`
          : 'Execution ID (optional; auto-generated if omitted)';
        schema.properties = { ...schema.properties, executionId: execProp };
        changed = true;
      }
    }
    return { ...tool, inputSchema: schema };
  });
  return changed ? { ...res, result: { ...res.result, tools: nextTools } } : res;
}

export function createOfficialBridge({
  dataDir = getDataDir(),
  mcpUrl = DEFAULT_COLAB_MCP_URL,
  fetchImpl = null,
} = {}) {
  const safeMcpUrl = validateMcpUrl(mcpUrl);
  const store = createStore(dataDir);
  const client = createColabClient(store, { fetchImpl });
  const proxyFetch = fetchImpl || createColabProxyFetcher(() => store.loadConfig());
  const sessionByAccount = new Map();
  let negotiatedProtocolVersion = '';

  async function postToColabMcp(rpcMessage, { forceRefresh = false, pinnedAccount = null } = {}) {
    const isNotification = rpcMessage.id === undefined || rpcMessage.id === null;
    const active = pinnedAccount || store.resolveAccount();
    const accountKey = active?.id || '__anon__';
    let accessToken = null;

    if (active) {
      accessToken = await client.getValidAccessToken(active.id, { forceRefresh }).catch(() => null);
    }

    if (!accessToken) {
      // Allow unauthenticated discovery (initialize / tools/list) if not signed in yet
      if (rpcMessage.method !== 'initialize' && rpcMessage.method !== 'tools/list' && !isNotification) {
        throw new Error('No logged-in Colab account found in tern-colab. Please sign in via Tern Colab Panel first.');
      }
    }

    const cfg = store.loadConfig();
    const quotaProjectId = active?.quota_project_id || cfg.quota_project_id || '';
    const sessionId = sessionByAccount.get(accountKey) || '';
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    if (quotaProjectId) headers['X-Goog-User-Project'] = quotaProjectId;
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;
    if (negotiatedProtocolVersion) headers['MCP-Protocol-Version'] = negotiatedProtocolVersion;

    const timeoutMs = rpcMessage.method === 'tools/call' ? 180_000 : 60_000;
    const resp = await proxyFetch(safeMcpUrl, {
      method: 'POST',
      headers,
      redirect: 'manual',
      body: JSON.stringify(rpcMessage),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (resp.status >= 300 && resp.status < 400) {
      throw new Error(`Colab MCP unexpected redirect (HTTP ${resp.status})`);
    }

    if (resp.status === 401 && !forceRefresh && active?.refresh_token) {
      return await postToColabMcp(rpcMessage, { forceRefresh: true, pinnedAccount: active });
    }

    const returnedSession = resp.headers?.get?.('mcp-session-id');
    if (returnedSession) {
      sessionByAccount.set(accountKey, returnedSession);
    }

    if (resp.status === 202 || resp.status === 204) {
      return [];
    }

    const ct = String(resp.headers?.get?.('content-type') || '').toLowerCase();
    const raw = await resp.text();

    if (!resp.ok) {
      throw new Error(`Colab MCP HTTP ${resp.status}`);
    }

    if (!raw.trim()) return [];
    if (ct.includes('text/event-stream')) {
      return parseSseMessages(raw);
    }
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [parsed];
  }

  async function handleMessage(msg, writeOut) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      if (msg?.id !== undefined && msg?.id !== null) {
        writeOut({ jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'Invalid Request' } });
      }
      return;
    }
    const isNotification = msg.id === undefined || msg.id === null;

    if (msg.method === 'ping' && !isNotification) {
      writeOut({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }

    const outbound = normalizeToolCallRequest(msg);
    try {
      const responses = await postToColabMcp(outbound, { forceRefresh: false });
      if (!isNotification) {
        let matched = false;
        for (const res of responses) {
          if (msg.method === 'initialize' && typeof res?.result?.protocolVersion === 'string') {
            negotiatedProtocolVersion = res.result.protocolVersion;
          }
          if (res?.id === msg.id) matched = true;
          writeOut(msg.method === 'tools/list' ? normalizeToolsListResponse(res) : res);
        }
        if (!matched) {
          writeOut({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: 'Upstream Colab MCP returned no response for request' },
          });
        }
      }
    } catch (err) {
      process.stderr.write(`[tern-colab official-mcp-bridge] ${err?.message || err}\n`);
      if (!isNotification) {
        writeOut({
          jsonrpc: '2.0',
          id: msg.id,
          error: {
            code: -32000,
            message: String(err?.message || err),
          },
        });
      }
    }
  }

  return { handleMessage, postToColabMcp };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const bridge = createOfficialBridge();
  const writeOut = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      writeOut({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    bridge.handleMessage(msg, writeOut).catch(() => {});
  });
}
