import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_PROXY_BYPASS, normalizeProxyBypass, normalizeProxyUrl } from './proxy.mjs';

let tmpSeq = 0;

export const OAUTH_SCOPE = [
  'openid',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/colaboratory',
].join(' ');

export function getDataDir() {
  if (process.env.TERN_COLAB_DATA_DIR) return process.env.TERN_COLAB_DATA_DIR;
  return path.join(os.homedir(), '.config', 'tern-colab');
}

export function getAgyColabDataDirs() {
  return [
    process.env.AGY_COLAB_DATA_DIR,
    path.join(os.homedir(), '.gemini', 'antigravity', 'sidecar_data', 'agy-colab-panel', 'colab', 'data'),
    path.join(os.homedir(), '.gemini', 'antigravity-cli', 'sidecar_data', 'agy-colab-panel', 'colab', 'data'),
    path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-colab-panel'),
  ].filter(Boolean);
}

export function getAgyColabDataDir() {
  const dirs = getAgyColabDataDirs();
  for (const dir of dirs) {
    if (fs.existsSync(path.join(dir, 'accounts.json')) || fs.existsSync(path.join(dir, 'config.json'))) {
      return dir;
    }
  }
  return dirs[0];
}

export function getPaths(dataDir = getDataDir()) {
  return {
    dataDir,
    configPath: path.join(dataDir, 'config.json'),
    accountsPath: path.join(dataDir, 'accounts.json'),
    statePath: path.join(dataDir, 'state.json'),
    daemonPath: path.join(dataDir, 'daemon.json'),
    clientSecretPath: path.join(dataDir, 'client_secret.json'),
  };
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJsonSafe(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const payload = JSON.stringify(obj, null, 2);
  const nonce = `${process.pid}.${Date.now()}.${++tmpSeq}.${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = `${filePath}.${nonce}.tmp`;
  try {
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

export function deriveAccountLabel(email = '') {
  const lower = String(email || '').trim().toLowerCase();
  if (!lower) return 'Colab Account';
  const at = lower.indexOf('@');
  return at > 0 ? lower.slice(0, at) : lower;
}

export function decodeJwtEmail(idToken) {
  try {
    const parts = String(idToken || '').split('.');
    if (parts.length < 2) return '';
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 2 ? '==' : b64.length % 4 === 3 ? '=' : '';
    const payload = JSON.parse(Buffer.from(b64 + pad, 'base64').toString('utf8'));
    return typeof payload?.email === 'string' ? payload.email.trim().toLowerCase() : '';
  } catch {
    return '';
  }
}

export function normalizeAccountEntry(raw = {}) {
  const email = String(raw.email || '').trim().toLowerCase();
  const id = String(raw.id || email || 'default').trim().toLowerCase();
  const label = String(raw.label || '').trim() || deriveAccountLabel(email || id);
  return {
    id,
    email,
    label,
    access_token: String(raw.access_token || ''),
    refresh_token: String(raw.refresh_token || ''),
    token_type: String(raw.token_type || 'Bearer'),
    scope: String(raw.scope || OAUTH_SCOPE),
    expiry_date: Number(raw.expiry_date || 0),
    client_id: String(raw.client_id || '').trim(),
    client_secret: String(raw.client_secret || '').trim(),
    quota_project_id: String(raw.quota_project_id || '').trim(),
    added_at: String(raw.added_at || new Date().toISOString()),
  };
}

export function hasUsableToken(acc, now = Date.now()) {
  return Boolean(acc?.access_token && (acc.refresh_token || (acc.expiry_date && now < acc.expiry_date)));
}

export function parseClientSecretJson(rawObj) {
  if (!rawObj || typeof rawObj !== 'object') return null;
  const section = rawObj.installed || rawObj.web || rawObj;
  if (!section.client_id) return null;
  return {
    client_id: String(section.client_id || '').trim(),
    client_secret: String(section.client_secret || '').trim(),
    quota_project_id: String(section.project_id || '').trim(),
  };
}

export function createStore(dataDir = getDataDir()) {
  const paths = getPaths(dataDir);
  fs.mkdirSync(paths.dataDir, { recursive: true });

  function loadConfig() {
    const saved = readJsonSafe(paths.configPath, {}) || {};
    const intervalRaw = Number(saved.interval_sec);
    const cfg = {
      client_id: String(saved.client_id || '').trim(),
      client_secret: String(saved.client_secret || '').trim(),
      quota_project_id: String(saved.quota_project_id || '').trim(),
      keep_alive_enabled: saved.keep_alive_enabled !== undefined ? Boolean(saved.keep_alive_enabled) : true,
      interval_sec: Number.isFinite(intervalRaw) ? Math.max(15, Math.min(300, Math.round(intervalRaw))) : 30,
      selected_spec_key: typeof saved.selected_spec_key === 'string' ? saved.selected_spec_key : '',
      proxy_enabled: Boolean(saved.proxy_enabled),
      proxy_url: typeof saved.proxy_url === 'string' ? (normalizeProxyUrl(saved.proxy_url) || '') : '',
      proxy_bypass: typeof saved.proxy_bypass === 'string' ? normalizeProxyBypass(saved.proxy_bypass) : DEFAULT_PROXY_BYPASS,
      bootstrapped: Boolean(saved.bootstrapped),
    };

    if (!cfg.client_id) {
      const parsed = parseClientSecretJson(readJsonSafe(paths.clientSecretPath));
      if (parsed?.client_id) {
        cfg.client_id = parsed.client_id;
        cfg.client_secret = parsed.client_secret;
        if (!cfg.quota_project_id && parsed.quota_project_id) {
          cfg.quota_project_id = parsed.quota_project_id;
        }
        writeJsonSafe(paths.configPath, cfg);
      }
    }
    return cfg;
  }

  function saveConfig(partial = {}) {
    const cur = loadConfig();
    const intervalRaw = partial.interval_sec !== undefined ? Number(partial.interval_sec) : cur.interval_sec;
    const nextProxyUrl =
      partial.proxy_url !== undefined
        ? String(partial.proxy_url || '').trim() === ''
          ? ''
          : normalizeProxyUrl(String(partial.proxy_url || '')) || ''
        : cur.proxy_url;
    const next = {
      client_id: partial.client_id !== undefined ? String(partial.client_id || '').trim() : cur.client_id,
      client_secret: partial.client_secret !== undefined ? String(partial.client_secret || '').trim() : cur.client_secret,
      quota_project_id: partial.quota_project_id !== undefined ? String(partial.quota_project_id || '').trim() : cur.quota_project_id,
      keep_alive_enabled: partial.keep_alive_enabled !== undefined ? Boolean(partial.keep_alive_enabled) : cur.keep_alive_enabled,
      interval_sec: Number.isFinite(intervalRaw) ? Math.max(15, Math.min(300, Math.round(intervalRaw))) : cur.interval_sec,
      selected_spec_key: partial.selected_spec_key !== undefined ? String(partial.selected_spec_key || '') : cur.selected_spec_key,
      proxy_enabled: partial.proxy_enabled !== undefined ? Boolean(partial.proxy_enabled) : cur.proxy_enabled,
      proxy_url: nextProxyUrl,
      proxy_bypass:
        partial.proxy_bypass !== undefined
          ? normalizeProxyBypass(String(partial.proxy_bypass || ''))
          : cur.proxy_bypass,
      bootstrapped: partial.bootstrapped !== undefined ? Boolean(partial.bootstrapped) : cur.bootstrapped,
    };
    writeJsonSafe(paths.configPath, next);
    return next;
  }

  function loadAccounts() {
    const raw = readJsonSafe(paths.accountsPath, null);
    if (!raw || !Array.isArray(raw.accounts)) {
      return { active_id: '', accounts: [] };
    }
    const accounts = raw.accounts.map(normalizeAccountEntry);
    let activeId = String(raw.active_id || '').trim().toLowerCase();
    if (!accounts.some((a) => a.id === activeId)) {
      activeId = accounts[0]?.id || '';
    }
    return { active_id: activeId, accounts };
  }

  function saveAccounts(store) {
    const normalized = {
      active_id: String(store.active_id || '').trim().toLowerCase(),
      accounts: (store.accounts || []).map(normalizeAccountEntry),
    };
    if (!normalized.accounts.some((a) => a.id === normalized.active_id)) {
      normalized.active_id = normalized.accounts[0]?.id || '';
    }
    writeJsonSafe(paths.accountsPath, normalized);
    return normalized;
  }

  function resolveAccount(accountId = null) {
    const store = loadAccounts();
    if (store.accounts.length === 0) return null;
    if (accountId !== null && accountId !== undefined && String(accountId).trim() !== '') {
      const q = String(accountId).trim().toLowerCase();
      return store.accounts.find((a) => a.id === q || a.email === q || a.label.toLowerCase() === q) || null;
    }
    return store.accounts.find((a) => a.id === store.active_id) || store.accounts[0] || null;
  }

  function upsertAccount(entry, { setActive = true } = {}) {
    const store = loadAccounts();
    const norm = normalizeAccountEntry(entry);
    const idx = store.accounts.findIndex((a) => a.id === norm.id || (norm.email && a.email === norm.email));
    if (idx >= 0) {
      store.accounts[idx] = {
        ...store.accounts[idx],
        ...norm,
        refresh_token: norm.refresh_token || store.accounts[idx].refresh_token,
        client_id: norm.client_id || store.accounts[idx].client_id,
        client_secret: norm.client_secret || store.accounts[idx].client_secret,
        quota_project_id: norm.quota_project_id || store.accounts[idx].quota_project_id,
      };
    } else {
      store.accounts.push(norm);
    }
    if (setActive || !store.active_id) {
      store.active_id = norm.id;
    }
    return saveAccounts(store);
  }

  function switchAccount(accountId) {
    const store = loadAccounts();
    const q = String(accountId || '').trim().toLowerCase();
    const hit = store.accounts.find((a) => a.id === q || a.email === q || a.label.toLowerCase() === q);
    if (!hit) return null;
    store.active_id = hit.id;
    saveAccounts(store);
    return hit;
  }

  function renameAccount(accountId, newLabel) {
    const store = loadAccounts();
    const q = String(accountId || '').trim().toLowerCase();
    const label = String(newLabel || '').trim();
    if (!label) return null;
    const hit = store.accounts.find((a) => a.id === q || a.email === q);
    if (!hit) return null;
    hit.label = label.slice(0, 48);
    saveAccounts(store);
    return hit;
  }

  function importClientSecretFile(filePath, accountId = null) {
    const expanded = String(filePath || '').trim().replace(/^~(?=\/|$)/, os.homedir());
    if (!expanded || !fs.existsSync(expanded)) {
      throw new Error(`client_secret.json not found: ${expanded || '(empty path)'}`);
    }
    const parsed = parseClientSecretJson(readJsonSafe(expanded, null));
    if (!parsed?.client_id) {
      throw new Error('Invalid OAuth client_secret.json (missing client_id)');
    }
    if (accountId) {
      const store = loadAccounts();
      const q = String(accountId).trim().toLowerCase();
      const hit = store.accounts.find((a) => a.id === q || a.email === q);
      if (!hit) throw new Error(`Account not found: ${accountId}`);
      hit.client_id = parsed.client_id;
      hit.client_secret = parsed.client_secret;
      if (parsed.quota_project_id) hit.quota_project_id = parsed.quota_project_id;
      saveAccounts(store);
      return {
        scope: 'account',
        account_id: hit.id,
        client_id_set: true,
        quota_project_id: parsed.quota_project_id || '',
      };
    }
    saveConfig({
      client_id: parsed.client_id,
      client_secret: parsed.client_secret,
      quota_project_id: parsed.quota_project_id || loadConfig().quota_project_id,
    });
    return {
      scope: 'global',
      client_id_set: true,
      quota_project_id: parsed.quota_project_id || '',
    };
  }

  function removeAccount(accountId) {
    const store = loadAccounts();
    const q = String(accountId || '').trim().toLowerCase();
    const next = store.accounts.filter((a) => a.id !== q && a.email !== q);
    if (next.length === store.accounts.length) return false;
    store.accounts = next;
    saveAccounts(store);
    return true;
  }

  /**
   * Read-only import of existing credentials/OAuth client from agy-colab-panel if present.
   * Never modifies agy-colab-panel files.
   */
  function importFromAgy(agyDir = getAgyColabDataDir()) {
    const agyAccountsPath = path.join(agyDir, 'accounts.json');
    const agyConfigPath = path.join(agyDir, 'config.json');
    const agyCfg = readJsonSafe(agyConfigPath, null);
    const agyAcc = readJsonSafe(agyAccountsPath, null);
    let importedCount = 0;

    if (agyCfg && typeof agyCfg === 'object') {
      const curCfg = loadConfig();
      const patch = {};
      if (!curCfg.client_id && agyCfg.client_id) {
        patch.client_id = agyCfg.client_id;
        patch.client_secret = agyCfg.client_secret || '';
        patch.quota_project_id = agyCfg.quota_project_id || curCfg.quota_project_id;
      }
      if (!curCfg.proxy_url && agyCfg.proxy_url) {
        patch.proxy_url = agyCfg.proxy_url;
        patch.proxy_enabled = Boolean(agyCfg.proxy_enabled);
        if (agyCfg.proxy_bypass) patch.proxy_bypass = agyCfg.proxy_bypass;
      }
      if (Object.keys(patch).length > 0) saveConfig(patch);
    }

    if (agyAcc && Array.isArray(agyAcc.accounts) && agyAcc.accounts.length > 0) {
      const agyActiveId = String(agyAcc.active_account_id || agyAcc.active_id || '').trim().toLowerCase();
      const current = loadAccounts();
      const hadActive = Boolean(current.active_id);
      for (const raw of agyAcc.accounts) {
        if (!hasUsableToken(raw)) continue;
        const existing = current.accounts.find((a) => a.id === String(raw.id || raw.email || '').trim().toLowerCase());
        // Skip overwriting a fresher local token with an older AGY copy
        if (existing && Number(existing.expiry_date || 0) > Number(raw.expiry_date || 0)) {
          continue;
        }
        upsertAccount(
          {
            ...raw,
            client_id: raw.client_id || agyCfg?.client_id || '',
            client_secret: raw.client_secret || agyCfg?.client_secret || '',
            quota_project_id: raw.quota_project_id || agyCfg?.quota_project_id || '',
          },
          { setActive: !hadActive && String(raw.id || '').trim().toLowerCase() === agyActiveId }
        );
        importedCount += 1;
      }
      if (!hadActive && agyActiveId) {
        switchAccount(agyActiveId);
      }
    }

    return { imported: importedCount, source: agyDir };
  }

  function bootstrapIfEmpty() {
    const cfg = loadConfig();
    if (cfg.bootstrapped) {
      return { imported: 0, source: '' };
    }
    const cur = loadAccounts();
    saveConfig({ bootstrapped: true });
    if (cur.accounts.length === 0) {
      return importFromAgy();
    }
    return { imported: 0, source: '' };
  }

  function writeState(state) {
    writeJsonSafe(paths.statePath, state);
  }

  function readState() {
    return readJsonSafe(paths.statePath, null);
  }

  return {
    paths,
    loadConfig,
    saveConfig,
    loadAccounts,
    saveAccounts,
    resolveAccount,
    upsertAccount,
    switchAccount,
    renameAccount,
    importClientSecretFile,
    removeAccount,
    importFromAgy,
    bootstrapIfEmpty,
    writeState,
    readState,
  };
}
