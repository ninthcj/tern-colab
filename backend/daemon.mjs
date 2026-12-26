import crypto from 'node:crypto';
import http from 'node:http';
import { createColabClient, formatSpecLabel, normalizeSpec, specKeyOf } from './colab-api.mjs';
import {
  inspectColabProxyState,
  maskProxyUrl,
  probeProxyConnectivity,
  resolveEffectiveColabProxy,
} from './proxy.mjs';
import { detectLocalProxies } from './proxy-detect.mjs';
import { createStore, getDataDir, hasUsableToken, writeJsonSafe } from './store.mjs';

const REFRESH_ACTIVE_MS = 15_000;
const REFRESH_IDLE_MS = 60_000;
const KEEPALIVE_INTERVAL_MS = 4 * 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isRateLimitError(err, message = '') {
  const status = Number(err?.status || 0);
  if (status === 429) return true;
  const text = String(message || err?.message || '');
  // Colab returns gRPC resource_exhausted inside LRO op.error for normal out-of-stock GPUs;
  // only back off on genuine HTTP 429 / rate-limit throttling.
  if (/CreateAssignment:|assignWithRetry:/i.test(text)) return false;
  return /\b429\b|RATE_LIMIT|rateLimitExceeded|Too Many Requests/i.test(text);
}

function sanitizeRuntime(rt) {
  return {
    name: rt.name,
    state: rt.state,
    variant: rt.variant,
    accelerator: rt.accelerator,
    shape: rt.shape,
    label: rt.label,
    create_time: rt.create_time,
    cu_per_hour: rt.cu_per_hour,
    rate_is_live: rt.rate_is_live,
    region: rt.region || '',
    proxy_url: rt.proxy_url || '',
    account_id: rt.account_id || '',
    account_label: rt.account_label || '',
    account_email: rt.account_email || '',
    metrics: rt.metrics || null,
  };
}

export function startDaemon({
  dataDir = getDataDir(),
  fetchImpl = null,
  openWsImpl = null,
  enableTimers = true,
} = {}) {
  const store = createStore(dataDir);
  store.bootstrapIfEmpty();
  const client = createColabClient(store, { fetchImpl, openWsImpl });
  const authToken = crypto.randomBytes(24).toString('hex');

  let overview = null;
  let proxyState = null;
  let proxyLastDetect = null;
  let proxyLastTest = null;
  let lastError = '';
  let refreshPromise = null;
  let stateGeneration = 0;
  let keepAliveRunning = false;

  const keepAliveStats = {
    enabled: store.loadConfig().keep_alive_enabled,
    runs: 0,
    pinged_count: 0,
    last_run_at: '',
    last_ok_at: '',
    last_error: '',
    last_ws_summary: '',
    active_runtimes: 0,
  };

  const sniper = {
    running: false,
    run_id: 0,
    account_id: '',
    account_label: '',
    target: null,
    interval_sec: store.loadConfig().interval_sec,
    backoff_sec: 0,
    rate_limit_streak: 0,
    attempts: 0,
    status_text: 'Idle',
    last_error: '',
    last_acquired_at: '',
    last_acquired_label: '',
    logs: [],
  };

  function pushSniperLog(message, level = 'info') {
    const time = new Date().toTimeString().slice(0, 8);
    sniper.logs.unshift({ time, level, message });
    if (sniper.logs.length > 25) sniper.logs.length = 25;
    persistState();
  }

  async function refreshProxyState() {
    try {
      proxyState = await inspectColabProxyState({ config: store.loadConfig() });
    } catch {
      proxyState = null;
    }
    return proxyState;
  }

  function buildPublicState() {
    const cfg = store.loadConfig();
    const accStore = store.loadAccounts();
    const active = store.resolveAccount();
    const overviewAccountsById = new Map((overview?.accounts || []).map((a) => [a.id, a]));
    const safeRuntimes = (overview?.runtimes || []).map(sanitizeRuntime);
    const safeAllRuntimes = (overview?.all_runtimes || overview?.runtimes || []).map(sanitizeRuntime);

    return {
      version: 2,
      pid: process.pid,
      updated_at: new Date().toISOString(),
      refreshing: Boolean(refreshPromise),
      error: lastError || overview?.error || '',
      config: {
        has_oauth_client: Boolean(cfg.client_id),
        quota_project_id: cfg.quota_project_id || '',
        keep_alive_enabled: cfg.keep_alive_enabled,
        interval_sec: cfg.interval_sec,
        selected_spec_key: cfg.selected_spec_key,
        proxy_enabled: Boolean(cfg.proxy_enabled),
        proxy_url: maskProxyUrl(cfg.proxy_url || ''),
        proxy_bypass: cfg.proxy_bypass || '',
      },
      proxy: {
        ...(proxyState || {}),
        last_detect: proxyLastDetect,
        last_test: proxyLastTest,
      },
      active_account: active
        ? { id: active.id, email: active.email, label: active.label, usable: hasUsableToken(active) }
        : null,
      accounts: accStore.accounts.map((a) => {
        const snap = overviewAccountsById.get(a.id);
        return {
          id: a.id,
          email: a.email,
          label: a.label,
          active: a.id === accStore.active_id,
          usable: hasUsableToken(a),
          has_custom_oauth: Boolean(a.client_id),
          quota_project_id: a.quota_project_id || '',
          tier: snap?.tier || 'NONE',
          balance: typeof snap?.balance === 'number' ? snap.balance : null,
          hourly_rate: typeof snap?.hourly_rate === 'number' ? snap.hourly_rate : null,
          active_runtimes: typeof snap?.active_runtimes === 'number' ? snap.active_runtimes : 0,
          specs: Array.isArray(snap?.specs) ? snap.specs : [],
          error: snap?.error || '',
        };
      }),
      tier: overview?.tier || 'NONE',
      ccu: overview?.ccu || { ok: false, balance: null, hourly_rate: null, assignments_count: null },
      total_balance:
        typeof overview?.total_balance === 'number'
          ? overview.total_balance
          : typeof overview?.ccu?.balance === 'number'
            ? overview.ccu.balance
            : null,
      total_hourly_rate:
        typeof overview?.total_hourly_rate === 'number'
          ? overview.total_hourly_rate
          : typeof overview?.ccu?.hourly_rate === 'number'
            ? overview.ccu.hourly_rate
            : null,
      runtimes: safeRuntimes,
      all_runtimes: safeAllRuntimes,
      specs: overview?.specs || [],
      keep_alive: { ...keepAliveStats, enabled: cfg.keep_alive_enabled },
      sniper: {
        running: sniper.running,
        account_id: sniper.account_id,
        account_label: sniper.account_label,
        target: sniper.target,
        interval_sec: sniper.interval_sec,
        backoff_sec: sniper.backoff_sec,
        rate_limit_streak: sniper.rate_limit_streak,
        attempts: sniper.attempts,
        status_text: sniper.status_text,
        last_error: sniper.last_error,
        last_acquired_at: sniper.last_acquired_at,
        last_acquired_label: sniper.last_acquired_label,
        logs: sniper.logs.slice(0, 20),
      },
    };
  }

  function persistState() {
    store.writeState(buildPublicState());
  }

  async function refreshOverview({ force = false } = {}) {
    if (refreshPromise) {
      if (!force) return await refreshPromise;
      await refreshPromise.catch(() => {});
    }
    const gen = stateGeneration;
    refreshPromise = (async () => {
      persistState();
      try {
        await refreshProxyState();
        const active = store.resolveAccount();
        if (!active) {
          if (gen === stateGeneration) {
            overview = null;
            lastError = '';
            keepAliveStats.active_runtimes = 0;
          }
        } else {
          const next = await client.fetchAllAccountsOverview();
          if (gen === stateGeneration) {
            overview = next;
            lastError = next.ok ? '' : next.error || '';
            keepAliveStats.active_runtimes = (next.all_runtimes || next.runtimes || []).length;
          }
        }
      } catch (err) {
        if (gen === stateGeneration) {
          lastError = err?.message || String(err);
        }
      } finally {
        refreshPromise = null;
        persistState();
      }
      return buildPublicState();
    })();
    return await refreshPromise;
  }

  async function runKeepAliveOnce({ accountId = null, runtimeName = null } = {}) {
    if (keepAliveRunning) return { ok: true, skipped: true };
    const cfg = store.loadConfig();
    keepAliveRunning = true;
    keepAliveStats.runs += 1;
    keepAliveStats.last_run_at = new Date().toISOString();
    try {
      const active = store.resolveAccount();
      if (!active) {
        keepAliveStats.active_runtimes = 0;
        keepAliveStats.pinged_count = 0;
        keepAliveStats.last_ws_summary = '';
        return { ok: false, error: 'No signed-in account' };
      }
      let resolvedAccountId = null;
      if (accountId) {
        const targetAcc = store.resolveAccount(accountId);
        if (!targetAcc) {
          return { ok: false, error: `Account not found: ${accountId}` };
        }
        resolvedAccountId = targetAcc.id;
      }
      const next = await client.fetchAllAccountsOverview();
      overview = next;
      const allRuntimes = next.all_runtimes || next.runtimes || [];
      keepAliveStats.active_runtimes = allRuntimes.length;

      const targets = allRuntimes.filter((rt) => {
        if (resolvedAccountId && rt.account_id !== resolvedAccountId) return false;
        if (runtimeName && rt.name !== runtimeName) return false;
        return true;
      });

      const errors = [];
      const wsSummaries = [];
      for (const rt of targets) {
        const res = await client.pingRuntimeKeepAlive(rt);
        if (!res.ok) {
          errors.push(`${rt.label}: ${res.error}`);
        } else {
          const mode = res.ws_mode || (res.ws_ok ? 'ws' : 'http');
          wsSummaries.push(`${rt.label}:${mode}`);
        }
      }

      keepAliveStats.pinged_count = targets.length;
      keepAliveStats.last_ws_summary = wsSummaries.join(', ');
      if (errors.length === 0) {
        keepAliveStats.last_ok_at = new Date().toISOString();
        keepAliveStats.last_error = '';
      } else {
        keepAliveStats.last_error = errors.join(' | ');
      }
      keepAliveStats.enabled = cfg.keep_alive_enabled;
      persistState();
      return {
        ok: errors.length === 0,
        active_runtimes: allRuntimes.length,
        pinged: targets.length,
        ws_summary: keepAliveStats.last_ws_summary,
        error: keepAliveStats.last_error,
      };
    } catch (err) {
      keepAliveStats.last_error = err?.message || String(err);
      persistState();
      return { ok: false, error: keepAliveStats.last_error };
    } finally {
      keepAliveRunning = false;
    }
  }

  async function waitOperation(opName, accountId, { runId = null, timeoutMs = 180_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (runId !== null && (!sniper.running || sniper.run_id !== runId)) return { cancelled: true };
      const op = await client.getOperation(opName, accountId);
      if (op.done) return op;
      await sleep(2500);
    }
    throw new Error('Timed out waiting for Colab runtime allocation');
  }

  async function createRuntimeOnce(rawSpec, accountId = null) {
    const acc = store.resolveAccount(accountId);
    if (!acc) throw new Error('No Colab account signed in');
    const spec = normalizeSpec(rawSpec);
    const label = formatSpecLabel(spec);
    const beforeNames = new Set((overview?.all_runtimes || overview?.runtimes || []).map((r) => r.name));
    let op = await client.createRuntime(spec, acc.id);
    if (op.name && !op.done) {
      op = await waitOperation(op.name, acc.id);
    }
    if (op.error) {
      throw new Error(op.error.message || `Failed to create ${label}`);
    }
    const createdName = String(op.response?.name || '');
    const state = await refreshOverview({ force: true });
    const allRts = state.all_runtimes || state.runtimes || [];
    const createdRuntime =
      (createdName && allRts.find((r) => r.name === createdName)) ||
      allRts.find((r) => r.account_id === acc.id && !beforeNames.has(r.name)) ||
      (createdName ? { name: createdName, label, account_id: acc.id, state: 'RUNNING' } : null);
    return { ok: true, label, account_id: acc.id, runtime: createdRuntime, state };
  }

  async function startSniper(rawSpec, intervalSec, accountId = null) {
    const acc = store.resolveAccount(accountId);
    if (!acc) throw new Error('No Colab account signed in');

    const spec = normalizeSpec(rawSpec);
    const interval = Math.max(15, Math.min(300, Math.round(Number(intervalSec) || store.loadConfig().interval_sec || 30)));
    store.saveConfig({ selected_spec_key: specKeyOf(spec), interval_sec: interval });

    sniper.run_id += 1;
    const runId = sniper.run_id;
    sniper.running = true;
    sniper.account_id = acc.id;
    sniper.account_label = acc.label;
    sniper.target = { ...spec, key: specKeyOf(spec), label: formatSpecLabel(spec) };
    sniper.interval_sec = interval;
    sniper.backoff_sec = 0;
    sniper.rate_limit_streak = 0;
    sniper.attempts = 0;
    sniper.last_error = '';
    sniper.status_text = `Starting ${sniper.target.label}...`;
    pushSniperLog(`[${acc.label}] Queued ${sniper.target.label} (every ${interval}s)`);

    (async () => {
      while (sniper.running && sniper.run_id === runId) {
        if (!store.resolveAccount(acc.id)) {
          sniper.running = false;
          sniper.backoff_sec = 0;
          sniper.status_text = 'Stopped (target account removed)';
          pushSniperLog(`Stopped: target account ${acc.label} was removed`, 'warn');
          return;
        }
        sniper.attempts += 1;
        const attempt = sniper.attempts;
        sniper.status_text = `Attempt #${attempt} (${sniper.target.label})...`;
        persistState();
        let rateLimited = false;
        try {
          let op = await client.createRuntime(spec, acc.id);
          if (!sniper.running || sniper.run_id !== runId) return;
          if (op.name && !op.done) {
            sniper.status_text = `Attempt #${attempt}: allocating...`;
            persistState();
            op = await waitOperation(op.name, acc.id, { runId });
            if (op.cancelled || !sniper.running || sniper.run_id !== runId) return;
          }
          if (op.error) {
            const msg = op.error.message || 'No capacity available';
            sniper.last_error = msg;
            rateLimited = isRateLimitError(op.error, msg);
            pushSniperLog(`#${attempt} unavailable: ${msg}`, 'warn');
          } else {
            sniper.running = false;
            sniper.last_error = '';
            sniper.backoff_sec = 0;
            sniper.rate_limit_streak = 0;
            sniper.last_acquired_at = new Date().toISOString();
            sniper.last_acquired_label = `${sniper.target.label} (${acc.label})`;
            sniper.status_text = `Acquired ${sniper.target.label}`;
            pushSniperLog(`Acquired ${sniper.target.label} on attempt #${attempt}`, 'ok');
            await refreshOverview({ force: true });
            return;
          }
        } catch (err) {
          if (!sniper.running || sniper.run_id !== runId) return;
          const msg = err?.message || String(err);
          sniper.last_error = msg;
          rateLimited = isRateLimitError(err, msg);
          pushSniperLog(`#${attempt} error: ${msg}`, 'warn');
          if (err?.status === 401 || err?.status === 403) {
            sniper.running = false;
            sniper.backoff_sec = 0;
            sniper.status_text = 'Stopped (auth error)';
            persistState();
            return;
          }
        }
        if (!sniper.running || sniper.run_id !== runId) return;

        const curInterval = Math.max(15, Math.min(300, Number(sniper.interval_sec) || interval));
        let waitSec = curInterval;
        if (rateLimited) {
          sniper.rate_limit_streak += 1;
          waitSec = Math.min(300, Math.round(curInterval * Math.min(4, 1.5 ** sniper.rate_limit_streak)));
          sniper.backoff_sec = waitSec;
          sniper.status_text = `Rate limited — backoff ${waitSec}s (attempt #${attempt})...`;
          pushSniperLog(`429/quota backoff: waiting ${waitSec}s (streak ${sniper.rate_limit_streak})`, 'warn');
        } else {
          sniper.rate_limit_streak = 0;
          sniper.backoff_sec = 0;
          sniper.status_text = `Waiting ${waitSec}s (attempt #${attempt})...`;
          persistState();
        }

        const wakeAt = Date.now() + waitSec * 1000;
        while (Date.now() < wakeAt && sniper.running && sniper.run_id === runId) {
          await sleep(500);
        }
      }
    })();

    return buildPublicState();
  }

  function stopSniper() {
    if (sniper.running) {
      sniper.running = false;
      sniper.run_id += 1;
      sniper.backoff_sec = 0;
      sniper.rate_limit_streak = 0;
      sniper.status_text = 'Stopped';
      pushSniperLog('Stopped by user');
    }
    return buildPublicState();
  }

  async function testProxyConnectivity(rawUrl = '') {
    const cfg = store.loadConfig();
    const effective = resolveEffectiveColabProxy({ config: cfg });
    const targetProxy = String(rawUrl || '').trim() || effective.proxyUrl || '';
    const started = Date.now();
    let result;
    if (targetProxy) {
      const probe = await probeProxyConnectivity(targetProxy, { timeoutMs: 5000 });
      result = {
        at: new Date().toISOString(),
        ok: Boolean(probe.ok),
        mode: rawUrl ? 'custom' : effective.source,
        url: probe.url || maskProxyUrl(targetProxy),
        latency_ms: typeof probe.latencyMs === 'number' ? Math.round(probe.latencyMs) : Date.now() - started,
        error: probe.ok ? '' : probe.error || 'Proxy probe failed',
      };
    } else {
      try {
        const res = await (fetchImpl || globalThis.fetch)('https://colaboratory.googleapis.com/', {
          method: 'GET',
          signal: AbortSignal.timeout(5000),
        });
        result = {
          at: new Date().toISOString(),
          ok: true,
          mode: 'direct',
          url: '',
          latency_ms: Date.now() - started,
          status: res.status,
          error: '',
        };
      } catch (err) {
        result = {
          at: new Date().toISOString(),
          ok: false,
          mode: 'direct',
          url: '',
          latency_ms: Date.now() - started,
          error: err?.message || String(err),
        };
      }
    }
    proxyLastTest = result;
    await refreshProxyState();
    persistState();
    return result;
  }

  async function readJsonBody(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const text = Buffer.concat(chunks).toString('utf8');
    return text ? JSON.parse(text) : {};
  }

  const server = http.createServer(async (req, res) => {
    const send = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };

    if (req.headers.authorization !== `Bearer ${authToken}`) {
      send(401, { ok: false, error: 'Unauthorized' });
      return;
    }

    const u = new URL(req.url || '/', 'http://127.0.0.1');
    try {
      if (u.pathname === '/health') {
        send(200, { ok: true, pid: process.pid });
        return;
      }
      if (u.pathname === '/state') {
        if (!proxyState) await refreshProxyState();
        send(200, { ok: true, state: buildPublicState() });
        return;
      }
      if (u.pathname === '/refresh' && req.method === 'POST') {
        const state = await refreshOverview();
        send(200, { ok: true, state });
        return;
      }
      if (u.pathname === '/accounts/switch' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const hit = store.switchAccount(body.account);
        if (!hit) {
          send(404, { ok: false, error: `Account not found: ${body.account}` });
          return;
        }
        stateGeneration += 1;
        const state = await refreshOverview({ force: true });
        send(200, { ok: true, state });
        return;
      }
      if (u.pathname === '/accounts/remove' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const removed = store.removeAccount(body.account);
        if (!removed) {
          send(404, { ok: false, error: `Account not found: ${body.account}` });
          return;
        }
        stateGeneration += 1;
        const state = await refreshOverview({ force: true });
        send(200, { ok: true, state });
        return;
      }
      if (u.pathname === '/accounts/rename' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const renamed = store.renameAccount(body.account, body.label);
        if (!renamed) {
          send(404, { ok: false, error: `Account not found or empty label` });
          return;
        }
        persistState();
        send(200, { ok: true, account: { id: renamed.id, label: renamed.label }, state: buildPublicState() });
        return;
      }
      if (u.pathname === '/accounts/import-agy' && req.method === 'POST') {
        const resImport = store.importFromAgy();
        stateGeneration += 1;
        const state = await refreshOverview({ force: true });
        send(200, { ok: true, ...resImport, state });
        return;
      }
      if (u.pathname === '/accounts/oauth-login' && req.method === 'POST') {
        const body = await readJsonBody(req).catch(() => ({}));
        const entry = await client.startOAuthLogin({ accountId: body.account || null });
        stateGeneration += 1;
        const state = await refreshOverview({ force: true });
        send(200, { ok: true, account: { id: entry.id, email: entry.email, label: entry.label }, state });
        return;
      }
      if (u.pathname === '/config/client-secret' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const imported = store.importClientSecretFile(body.path, body.account || null);
        persistState();
        send(200, { ok: true, ...imported, state: buildPublicState() });
        return;
      }
      if (u.pathname === '/sniper/start' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const state = await startSniper(body.spec || body, body.interval_sec, body.account_id || body.account || null);
        send(200, { ok: true, state });
        return;
      }
      if (u.pathname === '/sniper/stop' && req.method === 'POST') {
        const state = stopSniper();
        send(200, { ok: true, state });
        return;
      }
      if (u.pathname === '/keepalive/trigger' && req.method === 'POST') {
        const body = await readJsonBody(req).catch(() => ({}));
        const result = await runKeepAliveOnce({
          accountId: body.account_id || body.account || null,
          runtimeName: body.runtime_name || body.name || null,
        });
        send(200, { ...result, state: buildPublicState() });
        return;
      }
      if (u.pathname === '/runtimes/create' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await createRuntimeOnce(body.spec || body, body.account_id || body.account || null);
        send(200, result);
        return;
      }
      if (u.pathname === '/runtimes/delete' && req.method === 'POST') {
        const body = await readJsonBody(req);
        await client.deleteRuntime(body.name, body.account_id || body.account || null);
        const state = await refreshOverview();
        send(200, { ok: true, state });
        return;
      }
      if (u.pathname === '/proxy/detect' && req.method === 'POST') {
        const body = await readJsonBody(req).catch(() => ({}));
        const detected = await detectLocalProxies({ timeoutMs: 5000 });
        proxyLastDetect = {
          at: new Date().toISOString(),
          recommended: detected.recommended
            ? { ...detected.recommended, url: maskProxyUrl(detected.recommended.url) }
            : null,
          candidates: (detected.candidates || []).map((c) => ({
            ...c,
            display_url: maskProxyUrl(c.url),
          })),
        };
        if (body.apply && detected.recommended?.url) {
          store.saveConfig({ proxy_enabled: true, proxy_url: detected.recommended.url });
        }
        await refreshProxyState();
        persistState();
        send(200, { ok: true, ...proxyLastDetect, state: buildPublicState() });
        return;
      }
      if (u.pathname === '/proxy/test' && req.method === 'POST') {
        const body = await readJsonBody(req).catch(() => ({}));
        const result = await testProxyConnectivity(body.url || '');
        send(200, { ...result, state: buildPublicState() });
        return;
      }
      if (u.pathname === '/config' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const cfg = store.saveConfig(body);
        keepAliveStats.enabled = cfg.keep_alive_enabled;
        sniper.interval_sec = cfg.interval_sec;
        await refreshProxyState();
        persistState();
        send(200, { ok: true, config: buildPublicState().config, state: buildPublicState() });
        return;
      }
      if (u.pathname === '/shutdown' && req.method === 'POST') {
        send(200, { ok: true });
        setTimeout(() => stop(), 50);
        return;
      }
      send(404, { ok: false, error: `Unknown route: ${u.pathname}` });
    } catch (err) {
      send(500, { ok: false, error: err?.message || String(err) });
    }
  });

  let refreshTimer = null;
  let keepAliveTimer = null;

  function stop() {
    sniper.running = false;
    if (refreshTimer) clearTimeout(refreshTimer);
    if (keepAliveTimer) clearInterval(keepAliveTimer);
    try {
      server.close();
    } catch {}
  }

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      writeJsonSafe(store.paths.daemonPath, {
        pid: process.pid,
        port,
        token: authToken,
        started_at: new Date().toISOString(),
      });
      refreshProxyState().finally(() => persistState());

      if (enableTimers) {
        let stopped = false;
        const origStop = stop;
        stop = () => {
          stopped = true;
          origStop();
        };
        const scheduleNextRefresh = () => {
          if (stopped) return;
          const totalRuntimes = (overview?.all_runtimes || overview?.runtimes || []).length;
          const delay = totalRuntimes > 0 || sniper.running ? REFRESH_ACTIVE_MS : REFRESH_IDLE_MS;
          refreshTimer = setTimeout(async () => {
            await refreshOverview().catch(() => {});
            scheduleNextRefresh();
          }, delay);
        };
        refreshOverview().catch(() => {}).finally(scheduleNextRefresh);
        keepAliveTimer = setInterval(() => {
          if (store.loadConfig().keep_alive_enabled) {
            runKeepAliveOnce().catch(() => {});
          }
        }, KEEPALIVE_INTERVAL_MS);
      }

      resolve({ port, token: authToken, store, stop, refreshOverview, runKeepAliveOnce, buildPublicState });
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startDaemon().catch((err) => {
    console.error('[tern-colab daemon] fatal:', err);
    process.exit(1);
  });
}
