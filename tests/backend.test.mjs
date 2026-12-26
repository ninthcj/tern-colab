import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  COLAB_IDLE_TIMEOUT_SEC,
  createColabClient,
  extractRuntimeRegion,
  resolveLiveRuntimeRate,
} from '../backend/colab-api.mjs';
import { startDaemon } from '../backend/daemon.mjs';
import { createOfficialBridge } from '../backend/mcp-official-bridge.mjs';
import { createSniperMcpServer } from '../backend/mcp-sniper.mjs';
import { createStore, writeJsonSafe } from '../backend/store.mjs';

function makeTmpDir(prefix = 'tern-colab-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeWsFactory({ replyForMsgType }) {
  const sentMessages = [];
  const openWsImpl = async () => {
    const handlers = new Map();
    const emit = (ev, arg) => {
      for (const fn of handlers.get(ev) || []) fn(arg);
    };
    const ws = {
      addEventListener(ev, fn) {
        if (!handlers.has(ev)) handlers.set(ev, []);
        handlers.get(ev).push(fn);
      },
      send(raw) {
        const msg = JSON.parse(raw);
        sentMessages.push(msg);
        const reply = replyForMsgType(msg);
        if (reply) {
          setTimeout(() => emit('message', { data: JSON.stringify(reply) }), 5);
        }
      },
      close() {
        emit('close', {});
      },
    };
    setTimeout(() => emit('open', {}), 1);
    return ws;
  };
  return { openWsImpl, sentMessages };
}

test('resolveLiveRuntimeRate and extractRuntimeRegion behave accurately', () => {
  assert.deepEqual(
    resolveLiveRuntimeRate({ accountHourlyRate: 11.77, sameAccountRuntimeCount: 1, assignmentsCount: 1 }),
    { cuPerHour: 11.77, isLive: true }
  );
  assert.deepEqual(
    resolveLiveRuntimeRate({ accountHourlyRate: 11.77, sameAccountRuntimeCount: 2, assignmentsCount: 2 }),
    { cuPerHour: null, isLive: false }
  );
  assert.deepEqual(
    resolveLiveRuntimeRate({ accountHourlyRate: 0, sameAccountRuntimeCount: 1, assignmentsCount: 1 }),
    { cuPerHour: null, isLive: false }
  );
  assert.equal(extractRuntimeRegion('https://m-s-abc-us-central1-a.prod.colab.dev'), 'us-central1-a');
  assert.equal(extractRuntimeRegion('', 'projects/p/locations/europe-west4/runtimes/r1'), 'europe-west4');
});

test('store imports agy-colab-panel active_account_id, preserves fresher tokens, renames, removes, and imports client_secret.json', () => {
  const dataDir = makeTmpDir('tern-colab-data-');
  const agyDir = makeTmpDir('tern-colab-agy-');
  try {
    const now = Date.now();
    writeJsonSafe(path.join(agyDir, 'config.json'), {
      client_id: 'cid-123',
      client_secret: 'sec-456',
      quota_project_id: 'proj-1',
      proxy_enabled: true,
      proxy_url: 'http://127.0.0.1:7897',
    });
    writeJsonSafe(path.join(agyDir, 'accounts.json'), {
      active_account_id: 'bob@example.com',
      accounts: [
        {
          id: 'alice@example.com',
          email: 'alice@example.com',
          label: 'alice',
          access_token: 'tok-old',
          refresh_token: 'ref-old',
          expiry_date: now + 1000_000,
        },
        {
          id: 'bob@example.com',
          email: 'bob@example.com',
          label: 'bob',
          access_token: 'tok-bob',
          refresh_token: 'ref-bob',
          expiry_date: now + 3600_000,
        },
      ],
    });

    const store = createStore(dataDir);
    // Pre-populate alice with a fresher token than AGY
    store.upsertAccount({
      id: 'alice@example.com',
      email: 'alice@example.com',
      label: 'alice-local',
      access_token: 'tok-fresher',
      refresh_token: 'ref-fresher',
      expiry_date: now + 7200_000,
    });

    const res = store.importFromAgy(agyDir);
    assert.equal(res.imported, 1); // Only bob imported; fresher alice preserved
    assert.equal(store.loadConfig().client_id, 'cid-123');
    assert.equal(store.loadConfig().proxy_enabled, true);
    assert.equal(store.loadConfig().proxy_url, 'http://127.0.0.1:7897');
    assert.equal(store.resolveAccount('alice@example.com').access_token, 'tok-fresher');
    assert.equal(store.resolveAccount('bob@example.com').refresh_token, 'ref-bob');

    // Rename & per-account client_secret.json binding
    const renamed = store.renameAccount('bob@example.com', 'Work GPU');
    assert.equal(renamed.label, 'Work GPU');

    const secretPath = path.join(dataDir, 'custom_secret.json');
    writeJsonSafe(secretPath, {
      installed: { client_id: 'bob-cid', client_secret: 'bob-sec', project_id: 'bob-proj' },
    });
    const impSecret = store.importClientSecretFile(secretPath, 'bob@example.com');
    assert.equal(impSecret.scope, 'account');
    assert.equal(impSecret.client_id_set, true);
    // Security: never expose client_secret in return payload
    assert.equal('client_secret' in impSecret, false);
    assert.equal(store.resolveAccount('bob@example.com').client_id, 'bob-cid');
    assert.equal(store.resolveAccount('bob@example.com').quota_project_id, 'bob-proj');

    // Explicit unknown account must return null (never silently fall back to active)
    assert.equal(store.resolveAccount('nonexistent@example.com'), null);

    // Remove all accounts -> bootstrapIfEmpty must NOT resurrect them once bootstrapped
    assert.equal(store.removeAccount('bob@example.com'), true);
    assert.equal(store.removeAccount('alice@example.com'), true);
    assert.equal(store.loadAccounts().accounts.length, 0);
    store.saveConfig({ bootstrapped: true });
    assert.equal(store.bootstrapIfEmpty().imported, 0);
    assert.equal(store.loadAccounts().accounts.length, 0);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(agyDir, { recursive: true, force: true });
  }
});

test('WS keep-alive uses execute_silent on idle kernel and kernel_info on busy kernel', async () => {
  const dataDir = makeTmpDir('tern-colab-ws-');
  try {
    const store = createStore(dataDir);
    store.upsertAccount({
      id: 'ws@example.com',
      email: 'ws@example.com',
      label: 'ws',
      access_token: 'tok',
      refresh_token: 'ref',
      expiry_date: Date.now() + 3600_000,
    });

    let kernelState = 'idle';
    const mockFetch = async (url) => {
      const u = String(url);
      if (u.includes('/api/kernels')) {
        return {
          ok: true,
          status: 200,
          json: async () => [{ id: 'k-1', execution_state: kernelState }],
          text: async () => '[]',
        };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
    };

    const { openWsImpl, sentMessages } = makeFakeWsFactory({
      replyForMsgType: (msg) => ({
        header: { msg_type: msg.header.msg_type === 'execute_request' ? 'execute_reply' : 'kernel_info_reply' },
        parent_header: { msg_id: msg.header.msg_id },
        content: { status: 'ok' },
      }),
    });

    const client = createColabClient(store, { fetchImpl: mockFetch, openWsImpl });
    const rt = { name: 'runtimes/r1', label: 'A100', proxy_url: 'https://proxy.test', proxy_token: 'ptok' };

    const resIdle = await client.pingRuntimeKeepAlive(rt);
    assert.equal(resIdle.ok, true);
    assert.equal(resIdle.ws_ok, true);
    assert.equal(resIdle.ws_mode, 'execute_silent');
    assert.equal(sentMessages[0].header.msg_type, 'execute_request');
    assert.equal(sentMessages[0].content.silent, true);

    kernelState = 'busy';
    const resBusy = await client.pingRuntimeKeepAlive(rt);
    assert.equal(resBusy.ok, true);
    assert.equal(resBusy.ws_ok, true);
    assert.equal(resBusy.ws_mode, 'kernel_info');
    assert.equal(sentMessages[1].header.msg_type, 'kernel_info_request');

    // Regression: when all HTTP endpoints fail (401) and no kernel is available, keep-alive MUST report ok: false
    const failClient = createColabClient(store, {
      fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}), text: async () => '{}' }),
      openWsImpl,
    });
    const resFail = await failClient.pingRuntimeKeepAlive(rt);
    assert.equal(resFail.ok, false);
    assert.equal(resFail.ws_ok, false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('daemon aggregates multi-account overview, runs cross-account keepalive/create/delete, and backs off on sniper 429', async () => {
  const dataDir = makeTmpDir('tern-colab-daemon-');
  const deletedCalls = [];
  let assignCalls = 0;
  let sniperMode = '429_then_ok';

  const mockFetch = async (url, opts = {}) => {
    const u = String(url);
    const method = opts.method || 'GET';
    const auth = opts.headers?.Authorization || '';
    const isBob = auth.includes('bob-token');
    const jsonRes = (body, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(body),
      json: async () => body,
    });

    if (u.includes('/v1beta/subscription')) {
      return jsonRes({ subscriptionTier: isBob ? 'SUBSCRIPTION_TIER_PRO' : 'SUBSCRIPTION_TIER_PRO_PLUS' });
    }
    if (u.includes('/v1beta/runtimespecs')) {
      return jsonRes({
        runtimeSpecs: [
          { variant: 'VARIANT_GPU', accelerator: 'NVIDIA_A100', shape: 'SHAPE_HIGHMEM', eligible: true },
          { variant: 'VARIANT_GPU', accelerator: 'NVIDIA_L4', shape: 'SHAPE_STANDARD', eligible: true },
        ],
      });
    }
    if (u.includes('/v1beta/runtimes') && method === 'GET') {
      if (isBob) {
        return jsonRes({
          runtimes: [
            {
              name: 'runtimes/rt-l4-bob',
              state: 'RUNNING',
              runtimeSpec: { variant: 'VARIANT_GPU', accelerator: 'NVIDIA_L4', shape: 'SHAPE_STANDARD' },
              proxyInfo: { url: 'https://m-s-us-east1-b.proxy.test', token: 'bob-secret-tok' },
            },
          ],
        });
      }
      return jsonRes({
        runtimes: [
          {
            name: 'runtimes/rt-a100-alice',
            state: 'RUNNING',
            runtimeSpec: { variant: 'VARIANT_GPU', accelerator: 'NVIDIA_A100', shape: 'SHAPE_HIGHMEM' },
            proxyInfo: { url: 'https://m-s-us-central1-a.proxy.test', token: 'alice-secret-tok' },
          },
        ],
      });
    }
    if (u.includes('/v1beta/runtimes') && method === 'POST') {
      assignCalls += 1;
      if (sniperMode === 'out_of_stock') {
        return jsonRes({
          done: true,
          error: { code: 8, message: 'CreateAssignment: generic::resource_exhausted: assignWithRetry: context deadline exceeded' },
        });
      }
      if (sniperMode === '429_then_ok' && assignCalls === 1) {
        return jsonRes({ error: { message: 'HTTP 429 Too Many Requests' } }, 429);
      }
      return jsonRes({ done: true, response: { name: 'runtimes/rt-created' } });
    }
    if (u.includes('/v1beta/runtimes/') && method === 'DELETE') {
      deletedCalls.push({ name: u.split('/v1beta/')[1], isBob });
      return jsonRes({});
    }
    if (u.includes('ccu-info')) {
      const payload = isBob
        ? { currentBalance: 100.0, consumptionRateHourly: 4.82, assignmentsCount: 1 }
        : { currentBalance: 245.5, consumptionRateHourly: 11.77, assignmentsCount: 1 };
      return {
        ok: true,
        status: 200,
        text: async () => `)]}'\n${JSON.stringify(payload)}`,
      };
    }
    if (u.includes('/api/kernels')) {
      return jsonRes([{ id: 'k1', execution_state: 'idle', last_activity: new Date(Date.now() - 600_000).toISOString() }]);
    }
    if (u.includes('/api/')) {
      return jsonRes({ last_activity: new Date(Date.now() - 600_000).toISOString() });
    }
    return jsonRes({ error: { message: `Unhandled mock URL: ${method} ${u}` } }, 404);
  };

  const { openWsImpl } = makeFakeWsFactory({
    replyForMsgType: (msg) => ({
      header: { msg_type: 'execute_reply' },
      parent_header: { msg_id: msg.header.msg_id },
      content: { status: 'ok' },
    }),
  });

  try {
    const store = createStore(dataDir);
    store.upsertAccount({
      id: 'alice@example.com',
      email: 'alice@example.com',
      label: 'alice',
      access_token: 'alice-token',
      refresh_token: 'alice-ref',
      expiry_date: Date.now() + 3600_000,
    });
    store.upsertAccount(
      {
        id: 'bob@example.com',
        email: 'bob@example.com',
        label: 'bob',
        access_token: 'bob-token',
        refresh_token: 'bob-ref',
        expiry_date: Date.now() + 3600_000,
      },
      { setActive: false }
    );

    const daemon = await startDaemon({ dataDir, fetchImpl: mockFetch, openWsImpl, enableTimers: false });
    try {
      const call = async (route, method = 'POST', body = null) => {
        const res = await fetch(`http://127.0.0.1:${daemon.port}${route}`, {
          method,
          headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
          body: body ? JSON.stringify(body) : undefined,
        });
        return await res.json();
      };

      const refreshed = await call('/refresh');
      assert.equal(refreshed.ok, true);
      assert.equal(refreshed.state.tier, 'PRO_PLUS');
      assert.equal(refreshed.state.total_balance, 345.5);
      assert.equal(refreshed.state.total_hourly_rate, 16.59);
      assert.equal(refreshed.state.all_runtimes.length, 2);
      assert.equal(refreshed.state.all_runtimes[0].region, 'us-central1-a');
      assert.equal(refreshed.state.all_runtimes[1].region, 'us-east1-b');
      assert.ok(refreshed.state.all_runtimes[0].metrics.idle_remaining_sec <= COLAB_IDLE_TIMEOUT_SEC);
      // Ensure proxy_token is never leaked into public state.json
      for (const rt of refreshed.state.all_runtimes) {
        assert.equal('proxy_token' in rt, false);
      }

      // Cross-account keep-alive pings both runtimes via WS execute_silent
      const ka = await call('/keepalive/trigger');
      assert.equal(ka.ok, true);
      assert.equal(ka.pinged, 2);
      assert.match(ka.ws_summary, /execute_silent/);

      // Regression: ordinary out-of-stock LRO resource_exhausted must NOT trigger 429 backoff
      sniperMode = 'out_of_stock';
      await call('/sniper/start', 'POST', {
        spec: { variant: 'VARIANT_GPU', accelerator: 'G4', shape: 'SHAPE_STANDARD' },
        interval_sec: 20,
        account_id: 'bob@example.com',
      });
      await new Promise((r) => setTimeout(r, 80));
      const stOos = await call('/state', 'GET');
      assert.equal(stOos.state.sniper.rate_limit_streak, 0);
      assert.equal(stOos.state.sniper.backoff_sec, 0);
      await call('/sniper/stop');

      // Sniper hits real HTTP 429 on first attempt -> triggers exponential backoff > interval_sec
      assignCalls = 0;
      sniperMode = '429_then_ok';
      const snipe = await call('/sniper/start', 'POST', {
        spec: { variant: 'VARIANT_GPU', accelerator: 'NVIDIA_A100', shape: 'SHAPE_HIGHMEM' },
        interval_sec: 15,
        account_id: 'bob@example.com',
      });
      assert.equal(snipe.ok, true);
      await new Promise((r) => setTimeout(r, 80));
      const stAfter429 = await call('/state', 'GET');
      assert.equal(stAfter429.state.sniper.account_id, 'bob@example.com');
      assert.equal(stAfter429.state.sniper.rate_limit_streak, 1);
      assert.ok(stAfter429.state.sniper.backoff_sec > 15);
      await call('/sniper/stop');

      // One-shot create-runtime succeeds
      sniperMode = 'ok';
      const created = await call('/runtimes/create', 'POST', {
        spec: { variant: 'VARIANT_GPU', accelerator: 'NVIDIA_L4', shape: 'SHAPE_STANDARD' },
        account_id: 'bob@example.com',
      });
      assert.equal(created.ok, true);
      assert.equal(created.account_id, 'bob@example.com');

      // Cross-account delete targets bob's token
      const del = await call('/runtimes/delete', 'POST', {
        name: 'runtimes/rt-l4-bob',
        account_id: 'bob@example.com',
      });
      assert.equal(del.ok, true);
      assert.deepEqual(deletedCalls, [{ name: 'runtimes/rt-l4-bob', isBob: true }]);

      // Rename & proxy config
      const ren = await call('/accounts/rename', 'POST', { account: 'bob@example.com', label: 'Secondary' });
      assert.equal(ren.ok, true);
      assert.equal(ren.account.label, 'Secondary');

      const cfgRes = await call('/config', 'POST', { proxy_enabled: true, proxy_url: 'http://127.0.0.1:7897' });
      assert.equal(cfgRes.ok, true);
      assert.equal(cfgRes.config.proxy_enabled, true);
      assert.equal(cfgRes.config.proxy_url, 'http://127.0.0.1:7897');

      // Security: verify persisted state.json contains no raw secret sentinels
      const rawStateText = fs.readFileSync(store.paths.statePath, 'utf8');
      assert.equal(rawStateText.includes('alice-secret-tok'), false);
      assert.equal(rawStateText.includes('bob-secret-tok'), false);
      assert.equal(rawStateText.includes('alice-token'), false);
      assert.equal(rawStateText.includes('bob-token'), false);

      // Regression: proxy test must target configured self proxy (effective.proxyUrl), never silently fall back to direct
      const pxTest = await call('/proxy/test', 'POST', { url: 'http://127.0.0.1:1' });
      assert.equal(pxTest.mode, 'custom');
      assert.equal(pxTest.url, 'http://127.0.0.1:1');
      assert.equal(pxTest.ok, false);
    } finally {
      daemon.stop();
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('MCP servers (official bridge & sniper MCP) handle initialize, tools/list, execute_code normalization, and daemon calls', async () => {
  const dataDir = makeTmpDir('tern-colab-mcp-');
  try {
    const store = createStore(dataDir);
    store.upsertAccount({
      id: 'mcp@example.com',
      email: 'mcp@example.com',
      label: 'mcp',
      access_token: 'mcp-tok',
      refresh_token: 'mcp-ref',
      quota_project_id: 'proj-mcp',
      expiry_date: Date.now() + 3600_000,
    });

    // 1. Official Colab MCP bridge test
    let seenHeaders = null;
    let seenBody = null;
    const bridge = createOfficialBridge({
      dataDir,
      mcpUrl: 'https://colab.mcp.test/mcp',
      fetchImpl: async (_url, opts) => {
        seenHeaders = opts.headers;
        seenBody = JSON.parse(opts.body);
        const isList = seenBody.method === 'tools/list';
        const payload = isList
          ? {
              jsonrpc: '2.0',
              id: seenBody.id,
              result: {
                tools: [
                  {
                    name: 'execute_code',
                    inputSchema: {
                      type: 'object',
                      required: ['code', 'executionId'],
                      properties: { code: { type: 'string' }, executionId: { type: 'string' } },
                    },
                  },
                  {
                    name: 'create_runtime',
                    inputSchema: { type: 'object', properties: {} },
                  },
                ],
              },
            }
          : { jsonrpc: '2.0', id: seenBody.id, result: { ok: true, executionId: seenBody.params.arguments.executionId } };
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json', 'mcp-session-id': 'sess-1' }),
          text: async () => JSON.stringify(payload),
        };
      },
    });

    const out = [];
    await bridge.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, (m) => out.push(m));
    assert.equal(seenHeaders.Authorization, 'Bearer mcp-tok');
    assert.equal(seenHeaders['X-Goog-User-Project'], 'proj-mcp');
    // Overlapping management tool (create_runtime) filtered out; only execute_code remains
    assert.equal(out[0].result.tools.length, 1);
    assert.equal(out[0].result.tools[0].name, 'execute_code');
    assert.deepEqual(out[0].result.tools[0].inputSchema.required, ['code']);

    await bridge.handleMessage(
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'execute_code', arguments: { code: '1+1' } } },
      (m) => out.push(m)
    );
    assert.equal(seenHeaders['Mcp-Session-Id'], 'sess-1');
    assert.ok(typeof out[1].result.executionId === 'string' && out[1].result.executionId.length > 8);

    // 2. Sniper MCP server test (targeted account without global switch, keep_alive key, proxy status)
    const calls = [];
    const sniperMcp = createSniperMcpServer({
      daemonCall: async (endpoint, opts) => {
        calls.push({ endpoint, opts });
        if (endpoint === '/keepalive/trigger') {
          return { ok: true, pinged: 1, ws_summary: 'A100:execute_silent', state: { keep_alive: { enabled: true, runs: 2 } } };
        }
        if (endpoint === '/runtimes/create') {
          if (opts.body.spec.accelerator === 'H100') {
            return { ok: false, error: 'RESOURCE_EXHAUSTED: no capacity' };
          }
          return {
            ok: true,
            label: 'L4 Standard',
            account_id: 'bob@example.com',
            runtime: { name: 'runtimes/rt-l4-new', label: 'L4 Standard', state: 'RUNNING', region: 'us-central1-a' },
            state: { all_runtimes: [] },
          };
        }
        return { ok: true, state: { proxy: { effective_mode: 'direct' } } };
      },
    });

    const sniperOut = [];
    await sniperMcp.handleMessage({ jsonrpc: '2.0', id: 10, method: 'tools/list' }, (m) => sniperOut.push(m));
    const toolNames = sniperOut[0].result.tools.map((t) => t.name);
    assert.equal(toolNames.length, 8);
    assert.ok(toolNames.includes('colab_runtime_create'));
    assert.ok(toolNames.includes('colab_sniper'));
    assert.ok(toolNames.includes('colab_proxy_status'));

    await sniperMcp.handleMessage(
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'colab_runtime_create', arguments: { accelerator: 'L4', account: 'bob@example.com' } },
      },
      (m) => sniperOut.push(m)
    );
    assert.equal(calls[0].endpoint, '/runtimes/create');
    assert.equal(calls[0].opts.body.account_id, 'bob@example.com');
    const createdParsed = JSON.parse(sniperOut[1].result.content[0].text);
    assert.equal(createdParsed.runtime.name, 'runtimes/rt-l4-new');
    assert.match(createdParsed.next_action, /create_session/);

    // Actionable retryable hint on capacity error
    await sniperMcp.handleMessage(
      {
        jsonrpc: '2.0',
        id: 111,
        method: 'tools/call',
        params: { name: 'colab_runtime_create', arguments: { accelerator: 'H100' } },
      },
      (m) => sniperOut.push(m)
    );
    const errParsed = JSON.parse(sniperOut[2].result.content[0].text);
    assert.equal(errParsed.ok, false);
    assert.equal(errParsed.retryable, true);
    assert.match(errParsed.next_action, /colab_sniper/);

    await sniperMcp.handleMessage(
      {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'colab_runtime_keepalive', arguments: { account: 'bob@example.com', runtime_name: 'runtimes/r1' } },
      },
      (m) => sniperOut.push(m)
    );
    const kaParsed = JSON.parse(sniperOut[3].result.content[0].text);
    assert.equal(kaParsed.ok, true);
    assert.equal(kaParsed.keep_alive.runs, 2);

    // Regression: notification-only tools/call must NOT execute side effects
    const callsBefore = calls.length;
    await sniperMcp.handleMessage(
      { jsonrpc: '2.0', method: 'tools/call', params: { name: 'colab_runtime_delete', arguments: { name: 'runtimes/x' } } },
      (m) => sniperOut.push(m)
    );
    assert.equal(calls.length, callsBefore);

    // Regression: cross-account session isolation in official bridge
    store.upsertAccount({
      id: 'mcp2@example.com',
      email: 'mcp2@example.com',
      label: 'mcp2',
      access_token: 'mcp2-tok',
      refresh_token: 'mcp2-ref',
      expiry_date: Date.now() + 3600_000,
    });
    await bridge.handleMessage(
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'execute_code', arguments: { code: '2+2' } } },
      (m) => out.push(m)
    );
    assert.equal(seenHeaders.Authorization, 'Bearer mcp2-tok');
    assert.equal(seenHeaders['Mcp-Session-Id'], undefined);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
