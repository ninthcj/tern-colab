import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDataDir, getPaths, readJsonSafe } from './store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function probeDaemon(info) {
  if (!info?.port || !info?.token) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/health`, {
      headers: { Authorization: `Bearer ${info.token}` },
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function ensureDaemon(dataDir = getDataDir()) {
  const paths = getPaths(dataDir);
  const existing = readJsonSafe(paths.daemonPath, null);
  if (await probeDaemon(existing)) {
    return existing;
  }

  const daemonScript = path.join(__dirname, 'daemon.mjs');
  const child = spawn(process.execPath, [daemonScript], {
    detached: true,
    stdio: 'ignore',
    env: { NODE_USE_ENV_PROXY: '1', ...process.env, TERN_COLAB_DATA_DIR: dataDir },
  });
  child.unref();

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    await sleep(150);
    const info = readJsonSafe(paths.daemonPath, null);
    if (info && info.pid === child.pid && (await probeDaemon(info))) {
      return info;
    }
    if (info && (await probeDaemon(info))) {
      return info;
    }
  }
  throw new Error('Timed out starting tern-colab daemon');
}

export async function callDaemon(endpoint, { method = 'POST', body = null, dataDir = getDataDir(), timeoutMs = 20_000 } = {}) {
  const info = await ensureDaemon(dataDir);
  const res = await fetch(`http://127.0.0.1:${info.port}${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${info.token}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  return json;
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  let out;
  switch (cmd) {
    case 'ensure-daemon': {
      const info = await ensureDaemon();
      out = { ok: true, pid: info.pid, port: info.port };
      break;
    }
    case 'status':
      out = await callDaemon('/state', { method: 'GET' });
      break;
    case 'refresh':
      out = await callDaemon('/refresh', { timeoutMs: 30_000 });
      break;
    case 'switch-account':
      out = await callDaemon('/accounts/switch', { body: { account: args[0] || '' }, timeoutMs: 30_000 });
      break;
    case 'remove-account':
      out = await callDaemon('/accounts/remove', { body: { account: args[0] || '' }, timeoutMs: 30_000 });
      break;
    case 'rename-account':
      out = await callDaemon('/accounts/rename', { body: { account: args[0] || '', label: args.slice(1).join(' ') } });
      break;
    case 'import-agy':
      out = await callDaemon('/accounts/import-agy', { timeoutMs: 30_000 });
      break;
    case 'oauth-login':
      out = await callDaemon('/accounts/oauth-login', {
        body: args[0] ? { account: args[0] } : {},
        timeoutMs: 190_000,
      });
      break;
    case 'import-client-secret':
      out = await callDaemon('/config/client-secret', {
        body: { path: args[0] || '', account: args[1] || null },
      });
      break;
    case 'create-runtime': {
      const [variant, accelerator, shape, account] = args;
      out = await callDaemon('/runtimes/create', {
        body: {
          spec: { variant, accelerator, shape },
          account_id: account || null,
        },
        timeoutMs: 190_000,
      });
      break;
    }
    case 'sniper-start': {
      const [variant, accelerator, shape, interval, account] = args;
      const intervalNum = interval && interval !== '-' ? Number(interval) : undefined;
      out = await callDaemon('/sniper/start', {
        body: {
          spec: { variant, accelerator, shape },
          interval_sec: Number.isFinite(intervalNum) ? intervalNum : undefined,
          account_id: account || null,
        },
      });
      break;
    }
    case 'sniper-stop':
      out = await callDaemon('/sniper/stop');
      break;
    case 'keepalive':
      out = await callDaemon('/keepalive/trigger', {
        body: {
          account_id: args[0] && args[0] !== '-' ? args[0] : null,
          runtime_name: args[1] || null,
        },
        timeoutMs: 35_000,
      });
      break;
    case 'delete-runtime':
      out = await callDaemon('/runtimes/delete', {
        body: { name: args[0] || '', account_id: args[1] || null },
        timeoutMs: 30_000,
      });
      break;
    case 'proxy-detect':
      out = await callDaemon('/proxy/detect', {
        body: { apply: args[0] === 'apply' || args[0] === 'true' },
        timeoutMs: 15_000,
      });
      break;
    case 'proxy-test':
      out = await callDaemon('/proxy/test', {
        body: { url: args[0] || '' },
        timeoutMs: 15_000,
      });
      break;
    case 'set-config': {
      const [key, ...rest] = args;
      const value = rest.join(' ');
      const parsed =
        value === 'true'
          ? true
          : value === 'false'
            ? false
            : value !== '' && Number.isFinite(Number(value))
              ? Number(value)
              : value;
      out = await callDaemon('/config', { body: { [key]: parsed } });
      break;
    }
    case 'stop-daemon':
      out = await callDaemon('/shutdown');
      break;
    default:
      out = { ok: false, error: `Unknown command: ${cmd || '(none)'}` };
      process.exitCode = 1;
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    process.stdout.write(`${JSON.stringify({ ok: false, error: err?.message || String(err) })}\n`);
    process.exit(1);
  });
}
