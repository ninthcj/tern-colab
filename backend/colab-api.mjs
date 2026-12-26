import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import { createColabProxyFetcher, openColabWebSocket } from './proxy.mjs';
import { decodeJwtEmail, deriveAccountLabel, hasUsableToken, OAUTH_SCOPE } from './store.mjs';

export const COLAB_API_BASE = 'https://colaboratory.googleapis.com';
export const COLAB_CCU_INFO_URL = 'https://colab.research.google.com/tun/m/ccu-info?authuser=0';
export const OAUTH_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const COLAB_IDLE_TIMEOUT_SEC = 90 * 60;

export function extractRuntimeRegion(proxyUrl = '', runtimeName = '') {
  const hay = `${proxyUrl || ''} ${runtimeName || ''}`;
  const m = hay.match(/\b((?:us|europe|asia|northamerica|southamerica|australia|me|africa)-[a-z]+[0-9]+(?:-[a-z])?)\b/i);
  return m ? m[1].toLowerCase() : '';
}

export function resolveLiveRuntimeRate({ accountHourlyRate = null, sameAccountRuntimeCount = 0, assignmentsCount = null } = {}) {
  const liveRate = accountHourlyRate == null ? NaN : Number(accountHourlyRate);
  const assignCount = assignmentsCount == null ? null : Number(assignmentsCount);
  const singleActive =
    Number(sameAccountRuntimeCount) === 1 &&
    (assignCount == null || !Number.isFinite(assignCount) || assignCount <= 1);
  if (singleActive && Number.isFinite(liveRate) && liveRate > 0) {
    return { cuPerHour: liveRate, isLive: true };
  }
  return { cuPerHour: null, isLive: false };
}

export function normalizeSpec(item = {}) {
  const inner = item.key || item.spec || item.runtimeSpec || item;
  return {
    variant: String(inner.variant || item.variant || 'VARIANT_GPU'),
    accelerator: String(inner.accelerator || item.accelerator || 'NONE'),
    shape: String(inner.shape || item.shape || 'SHAPE_STANDARD'),
    eligible: item.eligible !== undefined ? Boolean(item.eligible) : true,
  };
}

export function specKeyOf(spec) {
  return `${spec.variant}:${spec.accelerator}:${spec.shape}`;
}

export function formatSpecLabel(spec) {
  const accel = String(spec?.accelerator || 'CPU')
    .replace(/^ACCELERATOR_/, '')
    .replace(/^NVIDIA_/, '');
  const shape = String(spec?.shape || 'STANDARD').replace(/^SHAPE_/, '');
  const shapeTag = shape === 'HIGHMEM' ? 'High-RAM' : 'Std';
  return `${accel === 'NONE' ? 'CPU' : accel} (${shapeTag})`;
}

export function openExternalUrl(url) {
  try {
    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
    const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function createColabClient(store, { fetchImpl = null, openWsImpl = null } = {}) {
  const proxyFetch = fetchImpl || createColabProxyFetcher({ getConfig: () => store.loadConfig() });
  const refreshInflight = new Map();
  const hwCache = new Map();

  async function openKernelWs(wsUrl, token, timeoutMs = 6000) {
    if (openWsImpl) return await openWsImpl(wsUrl, token, timeoutMs);
    return await openColabWebSocket(wsUrl, {
      headers: { 'X-Colab-Runtime-Proxy-Token': token },
      timeoutMs,
      getConfig: () => store.loadConfig(),
    });
  }

  async function touchKernelViaWebSocket(base, proxyToken, kernel) {
    const kernelId = kernel?.id;
    if (!kernelId) return { ok: false, mode: 'none', error: 'no_kernel_id' };
    const isIdle = kernel?.execution_state === 'idle';
    const mode = isIdle ? 'execute_silent' : 'kernel_info';
    const sessionId = crypto.randomUUID();
    const msgId = crypto.randomUUID();
    const wsUrl = `${base.replace(/^http/, 'ws')}/api/kernels/${encodeURIComponent(kernelId)}/channels?session_id=${sessionId}`;

    let socket;
    try {
      socket = await openKernelWs(wsUrl, proxyToken, 5000);
    } catch (err) {
      return { ok: false, mode, error: err?.message || 'ws_init_failed' };
    }

    return await new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          socket?.close();
        } catch {}
        resolve(result);
      };
      const timer = setTimeout(() => finish({ ok: false, mode, error: 'ws_timeout' }), 5000);

      socket.addEventListener('open', () => {
        try {
          const msg = isIdle
            ? {
                header: {
                  msg_id: msgId,
                  session: sessionId,
                  username: 'tern-colab',
                  date: new Date().toISOString(),
                  msg_type: 'execute_request',
                  version: '5.3',
                },
                parent_header: {},
                metadata: {},
                content: {
                  code: '_tern_keepalive = 1',
                  silent: true,
                  store_history: false,
                  user_expressions: {},
                  allow_stdin: false,
                  stop_on_error: false,
                },
                channel: 'shell',
              }
            : {
                header: {
                  msg_id: msgId,
                  session: sessionId,
                  username: 'tern-colab',
                  date: new Date().toISOString(),
                  msg_type: 'kernel_info_request',
                  version: '5.3',
                },
                parent_header: {},
                metadata: {},
                content: {},
                channel: 'shell',
              };
          socket.send(JSON.stringify(msg));
        } catch (err) {
          finish({ ok: false, mode, error: err?.message || 'ws_send_failed' });
        }
      });

      socket.addEventListener('message', (ev) => {
        try {
          const payload = JSON.parse(String(ev.data || '{}'));
          const replyType = payload?.msg_type || payload?.header?.msg_type;
          if (
            payload?.parent_header?.msg_id === msgId &&
            (replyType === 'execute_reply' || replyType === 'kernel_info_reply')
          ) {
            finish({ ok: true, mode, status: payload?.content?.status || 'ok' });
          }
        } catch {}
      });
      socket.addEventListener('error', () => finish({ ok: false, mode, error: 'ws_error' }));
      socket.addEventListener('close', () => finish({ ok: false, mode, error: 'ws_closed' }));
    });
  }

  async function probeKernelHardware(base, token, kernelId) {
    if (!kernelId) return null;
    const session = crypto.randomUUID();
    const msgId = crypto.randomUUID();
    const wsUrl = `${base.replace(/^http/, 'ws')}/api/kernels/${encodeURIComponent(kernelId)}/channels?session_id=${session}`;
    const code = [
      'def __tc_probe():',
      '    import json, os, platform, shutil, subprocess, time',
      '    def _r():',
      '        with open("/proc/stat") as f:',
      '            p = [int(x) for x in f.readline().split()[1:]]',
      '        return sum(p), p[3] + (p[4] if len(p) > 4 else 0)',
      '    t1, i1 = _r(); time.sleep(0.15); t2, i2 = _r()',
      '    cpu_pct = round((1 - (i2 - i1) / max(1, t2 - t1)) * 100, 1)',
      '    model = ""',
      '    try:',
      '        with open("/proc/cpuinfo") as f:',
      '            for line in f:',
      '                if line.startswith("model name"):',
      '                    model = line.split(":", 1)[1].strip(); break',
      '    except Exception: pass',
      '    load = [round(x, 2) for x in os.getloadavg()] if hasattr(os, "getloadavg") else []',
      '    gpus = []',
      '    if shutil.which("nvidia-smi"):',
      '        try:',
      '            out = subprocess.check_output(["nvidia-smi", "--query-gpu=name,driver_version,temperature.gpu,power.draw,power.limit,utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"], timeout=2, text=True)',
      '            def _f(v):',
      '                try: return float(v)',
      '                except Exception: return None',
      '            for row in out.strip().splitlines():',
      '                c = [x.strip() for x in row.split(",")]',
      '                if len(c) >= 8:',
      '                    mu, mt = _f(c[6]), _f(c[7])',
      '                    gpus.append({"name": c[0], "driver": c[1], "temp_c": _f(c[2]), "power_w": _f(c[3]), "power_cap_w": _f(c[4]), "util_pct": _f(c[5]), "mem_used_gb": round(mu/1024, 2) if mu is not None else None, "mem_total_gb": round(mt/1024, 2) if mt is not None else None})',
      '        except Exception: pass',
      '    print("__TERN_COLAB_PROBE__" + json.dumps({"cpu_model": model, "cpu_cores": os.cpu_count(), "cpu_pct": cpu_pct, "load": load, "python": platform.python_version(), "gpus": gpus}))',
      '__tc_probe()',
      'del __tc_probe',
    ].join('\n');

      let ws;
      try {
        ws = await openKernelWs(wsUrl, token, 7000);
      } catch {
        return null;
      }
      return await new Promise((resolve) => {
        let settled = false;
        let result = null;
        const done = (val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try {
            ws.close();
          } catch {}
          resolve(val);
        };
        const timer = setTimeout(() => done(result), 8000);
      ws.addEventListener('open', () => {
        try {
          ws.send(
            JSON.stringify({
              header: {
                msg_id: msgId,
                msg_type: 'execute_request',
                username: 'tern-colab',
                session,
                date: new Date().toISOString(),
                version: '5.3',
              },
              parent_header: {},
              metadata: {},
              content: { code, silent: false, store_history: false, user_expressions: {}, allow_stdin: false, stop_on_error: true },
              channel: 'shell',
            })
          );
        } catch {
          done(null);
        }
      });
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (msg.parent_header?.msg_id !== msgId) return;
          const msgType = msg.msg_type || msg.header?.msg_type;
          if (msgType === 'stream' && typeof msg.content?.text === 'string' && msg.content.text.includes('__TERN_COLAB_PROBE__')) {
            const payload = msg.content.text.split('__TERN_COLAB_PROBE__')[1].trim().split('\n')[0];
            result = JSON.parse(payload);
            done(result);
          } else if (msgType === 'execute_reply') {
            done(result);
          }
        } catch {}
      });
      ws.addEventListener('error', () => done(result));
      ws.addEventListener('close', () => done(result));
    });
  }

  async function refreshAccessToken(acc) {
    const cfg = store.loadConfig();
    const clientId = acc.client_id || cfg.client_id;
    const clientSecret = acc.client_secret || cfg.client_secret;
    if (!acc.refresh_token || !clientId) return null;

    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: acc.refresh_token,
      client_id: clientId,
    });
    if (clientSecret) params.set('client_secret', clientSecret);

    const res = await proxyFetch(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data?.access_token) return null;

    const expiryDate = Date.now() + Math.max(60, Number(data.expires_in || 3600) - 60) * 1000;
    const latest = store.resolveAccount(acc.id);
    if (!latest) return null; // Account was removed while token refresh was in flight
    const updated = {
      ...latest,
      access_token: data.access_token,
      expiry_date: expiryDate,
      scope: data.scope || latest.scope,
      token_type: data.token_type || latest.token_type || 'Bearer',
    };
    store.upsertAccount(updated, { setActive: false });
    return updated.access_token;
  }

  async function getValidAccessToken(accountId, { forceRefresh = false } = {}) {
    const acc = store.resolveAccount(accountId);
    if (!acc) return null;
    const stillValid = !forceRefresh && acc.access_token && acc.expiry_date && Date.now() < acc.expiry_date - 30_000;
    if (stillValid) return acc.access_token;
    if (!acc.refresh_token) return acc.access_token || null;

    if (refreshInflight.has(acc.id)) {
      return await refreshInflight.get(acc.id);
    }
    const promise = refreshAccessToken(acc).finally(() => refreshInflight.delete(acc.id));
    refreshInflight.set(acc.id, promise);
    const refreshed = await promise;
    return refreshed || (stillValid ? acc.access_token : null);
  }

  async function colabRequest(method, apiPath, body = null, { accountId = null, allowRefreshRetry = true } = {}) {
    const acc = store.resolveAccount(accountId);
    if (!acc) {
      const err = new Error('No Colab account signed in');
      err.status = 401;
      throw err;
    }
    const token = await getValidAccessToken(acc.id);
    if (!token) {
      const err = new Error(`Account ${acc.label || acc.email} token expired; please sign in again`);
      err.status = 401;
      throw err;
    }

    const cfg = store.loadConfig();
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };
    const projId = acc.quota_project_id || cfg.quota_project_id;
    if (projId) headers['X-Goog-User-Project'] = projId;

    const res = await proxyFetch(`${COLAB_API_BASE}${apiPath}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });

    if ((res.status === 401 || res.status === 403) && allowRefreshRetry) {
      const nextToken = await getValidAccessToken(acc.id, { forceRefresh: true });
      if (nextToken && nextToken !== token) {
        return await colabRequest(method, apiPath, body, { accountId: acc.id, allowRefreshRetry: false });
      }
    }

    const text = await res.text();
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    if (!res.ok) {
      const apiErr = json.error || {};
      const err = new Error(`[${apiErr.status || res.status}] ${apiErr.message || text || `HTTP ${res.status}`}`);
      err.status = res.status;
      throw err;
    }
    return json;
  }

  async function fetchCcuInfo(accountId = null, { allowRefreshRetry = true } = {}) {
    const acc = store.resolveAccount(accountId);
    if (!acc) return { ok: false, error: 'Not signed in' };
    const token = await getValidAccessToken(acc.id);
    if (!token) return { ok: false, error: 'Token expired' };

    try {
      const res = await proxyFetch(COLAB_CCU_INFO_URL, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          'X-Colab-Client-Agent': 'colab-cli',
          'X-Colab-Tunnel': 'Google',
        },
        signal: AbortSignal.timeout(8_000),
      });
      if ((res.status === 401 || res.status === 403) && allowRefreshRetry) {
        const nextToken = await getValidAccessToken(acc.id, { forceRefresh: true });
        if (nextToken && nextToken !== token) {
          return await fetchCcuInfo(acc.id, { allowRefreshRetry: false });
        }
      }
      const raw = await res.text();
      if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` };
      const json = JSON.parse(raw.replace(/^\)\]\}'\s*/, ''));
      const balanceRaw = json.currentBalance ?? json.paidComputeUnitsBalance ?? json.paidBalance;
      const balance = Number.isFinite(Number(balanceRaw)) ? Number(balanceRaw) : null;
      const hourlyRate = Number.isFinite(Number(json.consumptionRateHourly)) ? Number(json.consumptionRateHourly) : null;
      const assignmentsCount = Number.isFinite(Number(json.assignmentsCount)) ? Number(json.assignmentsCount) : null;
      return { ok: true, balance, hourly_rate: hourlyRate, assignments_count: assignmentsCount };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async function fetchRuntimeMetrics(conn, runtimeKey = '') {
    if (!conn?.url || !conn?.token) return null;
    const base = String(conn.url).replace(/\/$/, '');
    const headers = { 'X-Colab-Runtime-Proxy-Token': conn.token };
    const [stRes, resRes, kRes] = await Promise.allSettled([
      proxyFetch(`${base}/api/status`, { headers, signal: AbortSignal.timeout(6_000) }),
      proxyFetch(`${base}/api/colab/resources`, { headers, signal: AbortSignal.timeout(6_000) }),
      proxyFetch(`${base}/api/kernels`, { headers, signal: AbortSignal.timeout(5_000) }),
    ]);

    let status = null;
    if (stRes.status === 'fulfilled' && stRes.value.ok) {
      status = await stRes.value.json().catch(() => null);
    }

    let resources = null;
    if (resRes.status === 'fulfilled' && resRes.value.ok) {
      try {
        const raw = await resRes.value.text();
        resources = JSON.parse(raw.replace(/^\)\]\}'\s*/, ''));
      } catch {}
    }

    let kernelsList = [];
    if (kRes.status === 'fulfilled' && kRes.value.ok) {
      const parsed = await kRes.value.json().catch(() => []);
      if (Array.isArray(parsed)) kernelsList = parsed;
    }

    const idleKernel = kernelsList.find((k) => k?.execution_state === 'idle');
    const busyCount = kernelsList.filter((k) => k?.execution_state === 'busy').length;
    let probe = null;
    if (idleKernel?.id) {
      probe = await probeKernelHardware(base, conn.token, idleKernel.id).catch(() => null);
      if (probe && runtimeKey) hwCache.set(runtimeKey, probe);
    }
    const cachedHw = runtimeKey ? hwCache.get(runtimeKey) : null;
    const hw = probe || cachedHw || null;

    if (!status && !resources && !hw) return null;

    const toGb = (bytes) => Math.round((Number(bytes || 0) / (1024 ** 3)) * 100) / 100;
    const mem = resources?.memory;
    let ram = null;
    if (mem && Number(mem.totalBytes) > 0) {
      const total = Number(mem.totalBytes);
      const used = Math.max(0, total - Number(mem.freeBytes || 0));
      ram = { used_gb: toGb(used), total_gb: toGb(total), pct: Math.min(100, Math.round((used / total) * 1000) / 10) };
    }

    const fsDisk = Array.isArray(resources?.disks) ? resources.disks[0]?.filesystem : null;
    let disk = null;
    if (fsDisk && Number(fsDisk.totalBytes) > 0) {
      const total = Number(fsDisk.totalBytes);
      const used = Number(fsDisk.usedBytes || 0);
      disk = { used_gb: toGb(used), total_gb: toGb(total), pct: Math.min(100, Math.round((used / total) * 1000) / 10) };
    }

    const resGpus = Array.isArray(resources?.gpus) ? resources.gpus : [];
    const probeGpus = Array.isArray(hw?.gpus) ? hw.gpus : [];
    const gpus = (probeGpus.length > 0 ? probeGpus : resGpus).map((g, idx) => {
      const rg = resGpus[idx] || {};
      const total = g.mem_total_gb ?? (Number(rg.memoryTotalBytes || rg.memory_total_bytes || 0) > 0 ? toGb(rg.memoryTotalBytes || rg.memory_total_bytes) : null);
      const used = g.mem_used_gb ?? (Number(rg.memoryUsedBytes || rg.memory_used_bytes || 0) > 0 ? toGb(rg.memoryUsedBytes || rg.memory_used_bytes) : null);
      const utilRaw = g.util_pct ?? rg.gpuUtilization ?? rg.gpu_utilization ?? rg.utilization;
      const utilPct = Number.isFinite(Number(utilRaw))
        ? Number(utilRaw) <= 1 && Number(utilRaw) > 0
          ? Math.round(Number(utilRaw) * 100)
          : Math.round(Number(utilRaw))
        : null;
      return {
        name: String(g.name || rg.name || 'GPU'),
        driver: g.driver || null,
        temp_c: g.temp_c ?? null,
        power_w: g.power_w ?? null,
        power_cap_w: g.power_cap_w ?? null,
        mem_used_gb: used,
        mem_total_gb: total,
        mem_pct: total && used != null ? Math.min(100, Math.round((used / total) * 1000) / 10) : null,
        util_pct: utilPct,
      };
    });

    const startedMs = status?.started ? Date.parse(status.started) : NaN;
    const lastActMs = status?.last_activity ? Date.parse(status.last_activity) : NaN;
    const now = Date.now();
    const idleSec = Number.isFinite(lastActMs) ? Math.max(0, Math.floor((now - lastActMs) / 1000)) : null;
    return {
      kernels: Number.isFinite(Number(status?.kernels)) ? Number(status.kernels) : kernelsList.length || null,
      busy_kernels: busyCount,
      connections: Number.isFinite(Number(status?.connections)) ? Number(status.connections) : null,
      started_at: String(status?.started || ''),
      last_activity_at: String(status?.last_activity || ''),
      uptime_sec: Number.isFinite(startedMs) ? Math.max(0, Math.floor((now - startedMs) / 1000)) : null,
      idle_sec: idleSec,
      idle_remaining_sec: idleSec != null ? Math.max(0, COLAB_IDLE_TIMEOUT_SEC - idleSec) : null,
      cpu_model: hw?.cpu_model || null,
      cpu_cores: hw?.cpu_cores ?? null,
      cpu_pct: probe?.cpu_pct ?? null,
      load: Array.isArray(probe?.load) ? probe.load : null,
      python: hw?.python || null,
      ram,
      disk,
      gpus,
    };
  }

  async function fetchOverview(accountId = null) {
    const acc = store.resolveAccount(accountId);
    if (!acc) return { ok: false, error: 'No account signed in' };

    const [subRes, rtRes, specRes, ccuInfo] = await Promise.all([
      colabRequest('GET', '/v1beta/subscription', null, { accountId: acc.id }).catch((e) => ({ _error: e.message })),
      colabRequest('GET', '/v1beta/runtimes', null, { accountId: acc.id }).catch((e) => ({ _error: e.message, runtimes: [] })),
      colabRequest('GET', '/v1beta/runtimespecs', null, { accountId: acc.id }).catch(() => ({ runtimeSpecs: [] })),
      fetchCcuInfo(acc.id),
    ]);

    const rawRuntimes = Array.isArray(rtRes?.runtimes) ? rtRes.runtimes : [];
    const hourlyRate = ccuInfo?.ok ? ccuInfo.hourly_rate : null;
    const assignmentsCount = ccuInfo?.ok ? ccuInfo.assignments_count : null;

    const runtimes = await Promise.all(
      rawRuntimes.map(async (rt) => {
        const rate = resolveLiveRuntimeRate({
          accountHourlyRate: hourlyRate,
          sameAccountRuntimeCount: rawRuntimes.length,
          assignmentsCount,
        });
        const spec = normalizeSpec(rt.runtimeSpec || rt);
        const conn = rt.connectionInfo || rt.proxyInfo || {};
        const metrics = await fetchRuntimeMetrics(conn, String(rt.name || '')).catch(() => null);
        return {
          name: String(rt.name || ''),
          state: String(rt.state || 'RUNNING'),
          variant: spec.variant,
          accelerator: spec.accelerator,
          shape: spec.shape,
          label: formatSpecLabel(spec),
          region: extractRuntimeRegion(conn.url, rt.name),
          account_id: acc.id,
          account_label: acc.label,
          account_email: acc.email,
          create_time: String(rt.createTime || metrics?.started_at || ''),
          cu_per_hour: rate.cuPerHour,
          rate_is_live: rate.isLive,
          proxy_url: conn.url || '',
          proxy_token: conn.token || '',
          metrics,
        };
      })
    );

    const rawSpecs = Array.isArray(specRes?.runtimeSpecs)
      ? specRes.runtimeSpecs
      : Array.isArray(specRes?.specs)
        ? specRes.specs
        : [];
    const specs = rawSpecs.map((item) => {
      const norm = normalizeSpec(item);
      return { ...norm, key: specKeyOf(norm), label: formatSpecLabel(norm) };
    });

    const tier = String(subRes?.subscriptionTier || subRes?.tier || 'SUBSCRIPTION_TIER_NONE')
      .replace(/^SUBSCRIPTION_TIER_/, '');

    return {
      ok: !rtRes?._error || Boolean(ccuInfo?.ok),
      error: rtRes?._error || subRes?._error || '',
      account: { id: acc.id, email: acc.email, label: acc.label },
      tier,
      ccu: ccuInfo,
      runtimes,
      specs,
      updated_at: new Date().toISOString(),
    };
  }

  async function fetchAllAccountsOverview() {
    const accStore = store.loadAccounts();
    if (!accStore.accounts.length) {
      return {
        ok: true,
        error: '',
        active_overview: null,
        accounts: [],
        all_runtimes: [],
        total_balance: null,
        total_hourly_rate: 0,
        updated_at: new Date().toISOString(),
      };
    }

    const activeId = accStore.active_id || accStore.accounts[0]?.id || '';
    const results = await Promise.all(
      accStore.accounts.map(async (acc) => {
        if (!hasUsableToken(acc)) {
          return {
            acc,
            overview: {
              ok: false,
              error: 'Needs sign-in',
              tier: 'NONE',
              ccu: { ok: false, balance: null, hourly_rate: null, assignments_count: null },
              runtimes: [],
              specs: [],
            },
          };
        }
        try {
          const ov = await fetchOverview(acc.id);
          return { acc, overview: ov };
        } catch (err) {
          return {
            acc,
            overview: {
              ok: false,
              error: err?.message || String(err),
              tier: 'NONE',
              ccu: { ok: false, balance: null, hourly_rate: null, assignments_count: null },
              runtimes: [],
              specs: [],
            },
          };
        }
      })
    );

    let activeOverview = null;
    let totalBalance = 0;
    let hasAnyBalance = false;
    let totalHourlyRate = 0;
    const allRuntimes = [];
    const accounts = [];

    for (const { acc, overview } of results) {
      if (acc.id === activeId) activeOverview = overview;
      const bal = overview.ccu?.ok && typeof overview.ccu.balance === 'number' ? overview.ccu.balance : null;
      const rate = overview.ccu?.ok && typeof overview.ccu.hourly_rate === 'number' ? overview.ccu.hourly_rate : null;
      if (bal != null) {
        totalBalance += bal;
        hasAnyBalance = true;
      }
      if (rate != null && rate > 0) totalHourlyRate += rate;
      for (const rt of overview.runtimes || []) {
        allRuntimes.push(rt);
      }
      accounts.push({
        id: acc.id,
        email: acc.email,
        label: acc.label,
        active: acc.id === activeId,
        usable: hasUsableToken(acc),
        has_custom_oauth: Boolean(acc.client_id),
        quota_project_id: acc.quota_project_id || '',
        tier: overview.tier || 'NONE',
        balance: bal,
        hourly_rate: rate,
        active_runtimes: (overview.runtimes || []).length,
        specs: overview.specs || [],
        error: overview.ok ? '' : overview.error || '',
      });
    }

    if (!activeOverview && results[0]) activeOverview = results[0].overview;

    return {
      ok: Boolean(activeOverview?.ok || allRuntimes.length > 0 || hasAnyBalance),
      error: activeOverview?.error || '',
      active_overview: activeOverview,
      tier: activeOverview?.tier || 'NONE',
      ccu: activeOverview?.ccu || { ok: false, balance: null, hourly_rate: null, assignments_count: null },
      runtimes: activeOverview?.runtimes || [],
      specs: activeOverview?.specs || [],
      accounts,
      all_runtimes: allRuntimes,
      total_balance: hasAnyBalance ? Math.round(totalBalance * 100) / 100 : null,
      total_hourly_rate: Math.round(totalHourlyRate * 100) / 100,
      updated_at: new Date().toISOString(),
    };
  }

  async function createRuntime(spec, accountId = null) {
    return await colabRequest(
      'POST',
      '/v1beta/runtimes',
      {
        runtimeSpec: {
          variant: spec.variant,
          accelerator: spec.accelerator,
          shape: spec.shape,
        },
      },
      { accountId }
    );
  }

  async function getOperation(opName, accountId = null) {
    const opPath = opName.startsWith('/') ? `/v1${opName}` : `/v1/${opName}`;
    return await colabRequest('GET', opPath, null, { accountId });
  }

  async function deleteRuntime(runtimeName, accountId = null) {
    const clean = String(runtimeName || '').replace(/^\/+/, '');
    const apiPath = clean.startsWith('runtimes/') ? `/v1beta/${clean}` : `/v1beta/runtimes/${clean}`;
    return await colabRequest('DELETE', apiPath, null, { accountId });
  }

  async function pingRuntimeKeepAlive(runtime) {
    if (!runtime?.proxy_url || !runtime?.proxy_token) {
      return { ok: false, error: 'Missing proxy info' };
    }
    const base = String(runtime.proxy_url).replace(/\/$/, '');
    const headers = {
      'X-Colab-Runtime-Proxy-Token': runtime.proxy_token,
      'Content-Type': 'application/json',
    };
    try {
      const kRes = await proxyFetch(`${base}/api/kernels`, { headers, signal: AbortSignal.timeout(7_000) });
      let kernels = kRes.ok ? await kRes.json().catch(() => []) : [];
      if (!Array.isArray(kernels)) kernels = [];
      if (kernels.length === 0) {
        const created = await proxyFetch(`${base}/api/kernels`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ name: 'python3' }),
          signal: AbortSignal.timeout(8_000),
        }).catch(() => null);
        if (created?.ok) {
          const k = await created.json().catch(() => null);
          if (k?.id) kernels = [k];
        }
      }
      const extraRes = await Promise.allSettled([
        proxyFetch(`${base}/api/colab/resources`, { headers, signal: AbortSignal.timeout(7_000) }),
        proxyFetch(`${base}/api/sessions`, { headers, signal: AbortSignal.timeout(7_000) }),
      ]);
      // Real WebSocket heartbeat: silent execute on idle kernel (resets 90m timer), kernel_info on busy kernel
      const targetKernel = kernels.find((k) => k?.execution_state === 'idle') || kernels[0];
      const wsResult = targetKernel?.id ? await touchKernelViaWebSocket(base, runtime.proxy_token, targetKernel) : null;

      const stRes = await proxyFetch(`${base}/api/status`, { headers, signal: AbortSignal.timeout(7_000) });
      const status = stRes.ok ? await stRes.json().catch(() => null) : null;
      const anyHttpOk =
        Boolean(kRes.ok) ||
        Boolean(stRes.ok) ||
        extraRes.some((r) => r.status === 'fulfilled' && r.value?.ok);
      const wsOk = Boolean(wsResult?.ok);
      if (!anyHttpOk && !wsOk) {
        return {
          ok: false,
          kernels: kernels.length,
          ws_mode: wsResult?.mode || 'none',
          ws_ok: false,
          error: wsResult?.error || `HTTP ${kRes.status || stRes.status || 'failed'}`,
        };
      }
      return {
        ok: true,
        kernels: kernels.length,
        ws_mode: wsResult?.mode || 'none',
        ws_ok: wsOk,
        last_activity: status?.last_activity || '',
      };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async function startOAuthLogin({ accountId = null, timeoutMs = 180_000 } = {}) {
    const cfg = store.loadConfig();
    const targetAcc = accountId ? store.resolveAccount(accountId) : null;
    const clientId = targetAcc?.client_id || cfg.client_id;
    const clientSecret = targetAcc?.client_secret || cfg.client_secret;
    const quotaProjectId = targetAcc?.quota_project_id || cfg.quota_project_id;
    if (!clientId) {
      throw new Error(
        `Missing OAuth client_id. Place your Google Desktop OAuth client_secret.json in ${store.paths.clientSecretPath}`
      );
    }
    const state = crypto.randomBytes(16).toString('hex');

    return await new Promise((resolve, reject) => {
      let settled = false;
      let redirectUri = '';
      const server = http.createServer(async (req, res) => {
        try {
          const u = new URL(req.url || '/', 'http://127.0.0.1');
          if (u.pathname !== '/callback') {
            res.writeHead(404);
            res.end('Not found');
            return;
          }
          if (u.searchParams.get('state') !== state) {
            res.writeHead(400);
            res.end('State mismatch');
            return;
          }
          const code = u.searchParams.get('code');
          const errParam = u.searchParams.get('error');
          if (errParam || !code) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<h3>Colab OAuth failed: ${errParam || 'missing code'}</h3>`);
            finish(new Error(errParam || 'OAuth cancelled'));
            return;
          }

          const tokenParams = new URLSearchParams({
            code,
            client_id: clientId,
            redirect_uri: redirectUri,
            grant_type: 'authorization_code',
          });
          if (clientSecret) tokenParams.set('client_secret', clientSecret);

          const tokenRes = await proxyFetch(OAUTH_TOKEN_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: tokenParams.toString(),
            signal: AbortSignal.timeout(15_000),
          });
          const tokenJson = await tokenRes.json();
          if (!tokenRes.ok || !tokenJson.access_token) {
            throw new Error(tokenJson.error_description || tokenJson.error || `HTTP ${tokenRes.status}`);
          }

          let email = decodeJwtEmail(tokenJson.id_token);
          if (!email) {
            const uiRes = await proxyFetch('https://www.googleapis.com/oauth2/v3/userinfo', {
              headers: { Authorization: `Bearer ${tokenJson.access_token}` },
              signal: AbortSignal.timeout(8_000),
            }).catch(() => null);
            const uiJson = uiRes?.ok ? await uiRes.json().catch(() => null) : null;
            email = String(uiJson?.email || '').trim().toLowerCase();
          }

          const expiryDate = Date.now() + Math.max(60, Number(tokenJson.expires_in || 3600) - 60) * 1000;
          const entry = {
            id: email || `account-${Date.now()}`,
            email,
            label: targetAcc?.label || deriveAccountLabel(email),
            access_token: tokenJson.access_token,
            refresh_token: tokenJson.refresh_token || '',
            token_type: tokenJson.token_type || 'Bearer',
            scope: tokenJson.scope || OAUTH_SCOPE,
            expiry_date: expiryDate,
            client_id: clientId,
            client_secret: clientSecret,
            quota_project_id: quotaProjectId,
          };
          store.upsertAccount(entry, { setActive: true });

          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<h2>Colab connected to Tern!</h2><p>You can close this tab and return to Tern.</p>');
          finish(null, entry);
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(`OAuth error: ${err?.message || err}`);
          finish(err);
        }
      });

      const timer = setTimeout(() => finish(new Error('OAuth login timed out')), timeoutMs);

      function finish(err, value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          server.close();
        } catch {}
        if (err) reject(err);
        else resolve(value);
      }

      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (!addr || typeof addr !== 'object') {
          finish(new Error('Failed to bind local OAuth callback port'));
          return;
        }
        redirectUri = `http://127.0.0.1:${addr.port}/callback`;
        const authUrl = new URL(OAUTH_AUTH_URL);
        authUrl.searchParams.set('client_id', clientId);
        authUrl.searchParams.set('redirect_uri', redirectUri);
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('scope', OAUTH_SCOPE);
        authUrl.searchParams.set('access_type', 'offline');
        authUrl.searchParams.set('prompt', 'consent select_account');
        if (targetAcc?.email) authUrl.searchParams.set('login_hint', targetAcc.email);
        authUrl.searchParams.set('state', state);
        openExternalUrl(authUrl.toString());
      });
    });
  }

  return {
    getValidAccessToken,
    colabRequest,
    fetchCcuInfo,
    fetchOverview,
    fetchAllAccountsOverview,
    createRuntime,
    getOperation,
    deleteRuntime,
    pingRuntimeKeepAlive,
    touchKernelViaWebSocket,
    startOAuthLogin,
  };
}
