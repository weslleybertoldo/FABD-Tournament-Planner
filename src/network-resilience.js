'use strict';

const fs = require('fs');
const path = require('path');

const NETWORK_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  'EPIPE',
  'ABORT_ERR',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const NETWORK_ERROR_PATTERNS = [
  'fetch failed',
  'failed to fetch',
  'network',
  'timeout',
  'timed out',
  'aborted',
  'econnreset',
  'econnrefused',
  'enotfound',
  'etimedout',
  'ehostunreach',
  'enetunreach',
  'eai_again',
  'socket',
  'und_err',
  '<!doctype',
  '<html',
  'cloudflare',
  'bad gateway',
  'service unavailable',
  'temporariamente indisponivel',
  'error 521',
  'http 52',
  'http 502',
  'http 503',
  'http 504',
  'http 500',
];

function isNetworkError(err) {
  if (!err) return false;
  if (typeof err === 'object') {
    const name = String(err.name || '');
    if (name === 'AbortError' || name === 'TimeoutError') return true;
    const code = String(err.code || err.cause?.code || '').toUpperCase();
    if (code && NETWORK_ERROR_CODES.has(code)) return true;
  }
  const msg = String(err?.message || err?.cause?.message || err || '').toLowerCase();
  return NETWORK_ERROR_PATTERNS.some(p => msg.includes(p));
}

function createTimeoutFetch(baseFetch, timeoutMs = 8000, opts = {}) {
  const treatServerErrorsAsNetwork = Boolean(opts?.treatServerErrorsAsNetwork);
  return async function timedFetch(input, init) {
    const controller = new AbortController();
    const externalSignal = init?.signal;
    const onExternalAbort = () => controller.abort(externalSignal?.reason);

    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      const err = new Error(`Timeout de rede apos ${timeoutMs}ms`);
      err.name = 'TimeoutError';
      controller.abort(err);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    try {
      const nextInit = { ...(init || {}), signal: controller.signal };
      const res = await baseFetch(input, nextInit);
      if (treatServerErrorsAsNetwork && res && typeof res.status === 'number') {
        const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
        // Erro 5xx (incluindo Cloudflare 520-530 e 500), 429 ou pagina HTML inesperada
        // (Cloudflare/portal cativo): converte em TypeError de rede pra o cliente de
        // autenticacao tratar como erro transitorio e NUNCA derrubar a sessao (SIGNED_OUT).
        if (res.status >= 500 || res.status === 429 || ct.includes('text/html')) {
          try { res.body?.cancel?.(); } catch (_e) {}
          throw new TypeError(`Servidor temporariamente indisponivel (HTTP ${res.status})`);
        }
      }
      return res;
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  };
}

function createSingleFlight(fn) {
  let inFlight = false;
  return async function singleFlightWrapper(...args) {
    if (inFlight) return undefined;
    inFlight = true;
    try {
      return await fn(...args);
    } finally {
      inFlight = false;
    }
  };
}

function withTimeout(promise, timeoutMs, fallbackValue) {
  let timer = null;
  const timeoutPromise = new Promise(resolve => {
    timer = setTimeout(() => resolve(fallbackValue), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([
    Promise.resolve(promise).finally(() => { if (timer) clearTimeout(timer); }),
    timeoutPromise,
  ]);
}

function hasPersistedAuthSession(sessionFilePath) {
  try {
    if (!fs.existsSync(sessionFilePath)) return false;
    const data = JSON.parse(fs.readFileSync(sessionFilePath, 'utf-8'));
    if (!data || typeof data !== 'object') return false;
    return Object.entries(data).some(([k, v]) => {
      if (!k.endsWith('-auth-token') || !v) return false;
      try {
        const parsed = typeof v === 'string' ? JSON.parse(v) : v;
        return Boolean(parsed?.user?.email && (parsed?.access_token || parsed?.refresh_token));
      } catch (_e) {
        return false;
      }
    });
  } catch (_e) {
    return false;
  }
}

function readOfflineAuthCache(cacheFilePath) {
  try {
    if (!fs.existsSync(cacheFilePath)) return null;
    const data = JSON.parse(fs.readFileSync(cacheFilePath, 'utf-8'));
    if (!data?.user?.email || !data?.organizer?.email || data.organizer.active !== true || !data?.federation?.id) {
      return null;
    }
    return {
      user: { id: data.user.id || '', email: String(data.user.email) },
      organizer: {
        email: String(data.organizer.email),
        name: String(data.organizer.name || ''),
        role: String(data.organizer.role || 'organizer'),
        active: true,
        federation_id: data.organizer.federation_id || null,
      },
      federation: {
        id: data.federation.id,
        slug: String(data.federation.slug || ''),
        name: String(data.federation.name || ''),
        short_name: String(data.federation.short_name || ''),
        logo_url: data.federation.logo_url || null,
        primary_color: data.federation.primary_color || null,
      },
      cachedAt: data.cachedAt || 0,
    };
  } catch (_e) {
    return null;
  }
}

function writeOfflineAuthCache(cacheFilePath, payload) {
  try {
    if (!payload?.user?.email || !payload?.organizer?.active || !payload?.federation?.id) return false;
    const dir = path.dirname(cacheFilePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const safe = {
      user: { id: payload.user.id || '', email: payload.user.email },
      organizer: {
        email: payload.organizer.email,
        name: payload.organizer.name || '',
        role: payload.organizer.role || 'organizer',
        active: true,
        federation_id: payload.organizer.federation_id || null,
      },
      federation: {
        id: payload.federation.id,
        slug: payload.federation.slug || '',
        name: payload.federation.name || '',
        short_name: payload.federation.short_name || '',
        logo_url: payload.federation.logo_url || null,
        primary_color: payload.federation.primary_color || null,
      },
      cachedAt: Date.now(),
    };
    const tmpPath = cacheFilePath + '.tmp';
    fs.writeFileSync(tmpPath, JSON.stringify(safe), { mode: 0o600 });
    fs.renameSync(tmpPath, cacheFilePath);
    return true;
  } catch (_e) {
    return false;
  }
}

function clearOfflineAuthCache(cacheFilePath) {
  try {
    if (fs.existsSync(cacheFilePath)) fs.unlinkSync(cacheFilePath);
    return true;
  } catch (_e) {
    return false;
  }
}

function resolveOrganizerRefreshResult({ cached, queryData, queryError, thrownError }) {
  const hasValidCache = Boolean(cached?.organizer?.active && cached?.federation?.id);
  if (thrownError) {
    return {
      status: isNetworkError(thrownError) ? 'network-error' : 'error',
      keepCache: hasValidCache,
      organizer: hasValidCache ? cached.organizer : null,
      federation: hasValidCache ? cached.federation : null,
    };
  }
  if (queryError) {
    const net = isNetworkError(queryError);
    return {
      status: net ? 'network-error' : 'query-error',
      keepCache: hasValidCache,
      organizer: hasValidCache ? cached.organizer : null,
      federation: hasValidCache ? cached.federation : null,
    };
  }
  if (!queryData || !queryData.active) {
    return {
      status: 'unauthorized',
      keepCache: false,
      organizer: null,
      federation: null,
    };
  }
  return {
    status: 'authorized',
    keepCache: true,
    organizer: queryData,
    federation: hasValidCache ? cached.federation : null,
  };
}

module.exports = {
  isNetworkError,
  createTimeoutFetch,
  createSingleFlight,
  withTimeout,
  hasPersistedAuthSession,
  readOfflineAuthCache,
  writeOfflineAuthCache,
  clearOfflineAuthCache,
  resolveOrganizerRefreshResult,
};
