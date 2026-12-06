import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const {
  isNetworkError,
  createTimeoutFetch,
  createSingleFlight,
  withTimeout,
  hasPersistedAuthSession,
  readOfflineAuthCache,
  writeOfflineAuthCache,
  clearOfflineAuthCache,
  resolveOrganizerRefreshResult,
} = require('../../src/network-resilience.js');

const tmpDirs = [];
function makeTmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fabd-net-test-'));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

describe('isNetworkError', () => {
  it('reconhece erros de rede, timeout, abort e paginas 5xx/521 do Cloudflare', () => {
    expect(isNetworkError(new TypeError('fetch failed'))).toBe(true);
    expect(isNetworkError({ name: 'AbortError', message: 'aborted' })).toBe(true);
    expect(isNetworkError({ name: 'TimeoutError', message: 'timeout' })).toBe(true);
    expect(isNetworkError({ code: 'ECONNREFUSED', message: 'connect refused' })).toBe(true);
    expect(isNetworkError({ cause: { code: 'UND_ERR_CONNECT_TIMEOUT' }, message: 'err' })).toBe(true);
    expect(isNetworkError({ message: '<!DOCTYPE html><html>Cloudflare Error 521</html>' })).toBe(true);
    expect(isNetworkError({ message: 'Servidor temporariamente indisponivel (HTTP 521)' })).toBe(true);
  });

  it('nao classifica erro de permissao/negocio como erro de rede', () => {
    expect(isNetworkError(null)).toBe(false);
    expect(isNetworkError({ message: 'new row violates row-level security policy' })).toBe(false);
    expect(isNetworkError({ message: 'JWT invalid' })).toBe(false);
    expect(isNetworkError({ message: 'duplicate key value violates unique constraint' })).toBe(false);
  });
});

describe('createTimeoutFetch', () => {
  it('aborta requisicao pendurada apos timeoutMs', async () => {
    const hangingFetch = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason || new Error('aborted')));
    });
    const timed = createTimeoutFetch(hangingFetch, 35);
    await expect(timed('http://example.test')).rejects.toThrow(/Timeout de rede/i);
  });

  it('converte 500, 521 e text/html em TypeError quando treatServerErrorsAsNetwork esta ativo', async () => {
    const makeRes = (status, ct = 'application/json') => ({
      status,
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? ct : null) },
      body: { cancel: () => {} },
    });

    const f521 = createTimeoutFetch(async () => makeRes(521, 'text/html'), 1000, { treatServerErrorsAsNetwork: true });
    await expect(f521('http://supa.test/auth/v1/token')).rejects.toThrow(/HTTP 521/);

    const f500 = createTimeoutFetch(async () => makeRes(500, 'application/json'), 1000, { treatServerErrorsAsNetwork: true });
    await expect(f500('http://supa.test/auth/v1/token')).rejects.toThrow(/HTTP 500/);

    const fHtml200 = createTimeoutFetch(async () => makeRes(200, 'text/html; charset=utf-8'), 1000, { treatServerErrorsAsNetwork: true });
    await expect(fHtml200('http://supa.test/rest/v1/tournaments')).rejects.toThrow(/HTTP 200/);

    // 401/403 reais passam intactos (nao mascara revogacao real)
    const f401 = createTimeoutFetch(async () => makeRes(401, 'application/json'), 1000, { treatServerErrorsAsNetwork: true });
    const res401 = await f401('http://supa.test/auth/v1/token');
    expect(res401.status).toBe(401);
  });
});

describe('createSingleFlight e withTimeout', () => {
  it('ignora disparos sobrepostos enquanto execucao anterior esta em andamento', async () => {
    let calls = 0;
    let release;
    const wrapped = createSingleFlight(async () => {
      calls++;
      await new Promise(r => { release = r; });
      return calls;
    });

    const p1 = wrapped();
    const p2 = wrapped();
    const p3 = wrapped();
    expect(await p2).toBeUndefined();
    expect(await p3).toBeUndefined();
    expect(calls).toBe(1);

    release();
    expect(await p1).toBe(1);

    const p4 = wrapped();
    release();
    expect(await p4).toBe(2);
  });

  it('withTimeout retorna fallback se estourar o prazo', async () => {
    const slow = new Promise(r => setTimeout(() => r('tarde'), 200));
    expect(await withTimeout(slow, 25, 'timeout')).toBe('timeout');
    expect(await withTimeout(Promise.resolve('rapido'), 200, 'timeout')).toBe('rapido');
  });
});

describe('cache offline de sessao e resolveOrganizerRefreshResult', () => {
  const sample = {
    user: { id: 'u1', email: 'org@fabd.com.br', access_token: 'SEGREDO_NAO_SALVAR' },
    organizer: { email: 'org@fabd.com.br', name: 'Org', role: 'super_admin', active: true, federation_id: 'f1' },
    federation: { id: 'f1', slug: 'fabd', name: 'FABD', short_name: 'FABD', logo_url: null, primary_color: '#003399' },
  };

  it('grava e le cache sem persistir tokens, e limpa no signOut', () => {
    const dir = makeTmpDir();
    const cacheFile = path.join(dir, 'auth-cache.json');
    expect(writeOfflineAuthCache(cacheFile, sample)).toBe(true);

    const rawText = fs.readFileSync(cacheFile, 'utf-8');
    expect(rawText).not.toContain('SEGREDO_NAO_SALVAR');

    const loaded = readOfflineAuthCache(cacheFile);
    expect(loaded.user.email).toBe('org@fabd.com.br');
    expect(loaded.organizer.active).toBe(true);
    expect(loaded.federation.slug).toBe('fabd');

    clearOfflineAuthCache(cacheFile);
    expect(readOfflineAuthCache(cacheFile)).toBeNull();
  });

  it('hasPersistedAuthSession detecta sessao valida no auth-session.json', () => {
    const dir = makeTmpDir();
    const sessFile = path.join(dir, 'auth-session.json');
    expect(hasPersistedAuthSession(sessFile)).toBe(false);

    fs.writeFileSync(sessFile, JSON.stringify({
      'sb-zwjg-auth-token': JSON.stringify({ access_token: 'a', refresh_token: 'r', user: { email: 'org@fabd.com.br' } })
    }));
    expect(hasPersistedAuthSession(sessFile)).toBe(true);
  });

  it('mantem cache em erro de rede/521 e revoga apenas quando servidor responde inativo/ausente', () => {
    const netRes = resolveOrganizerRefreshResult({ cached: sample, queryError: { message: 'TypeError: fetch failed' } });
    expect(netRes.status).toBe('network-error');
    expect(netRes.keepCache).toBe(true);
    expect(netRes.organizer.email).toBe('org@fabd.com.br');
    expect(netRes.federation.id).toBe('f1');

    const cf521 = resolveOrganizerRefreshResult({ cached: sample, thrownError: new TypeError('Servidor temporariamente indisponivel (HTTP 521)') });
    expect(cf521.keepCache).toBe(true);
    expect(cf521.organizer.active).toBe(true);

    const revoked = resolveOrganizerRefreshResult({ cached: sample, queryData: { ...sample.organizer, active: false }, queryError: null });
    expect(revoked.status).toBe('unauthorized');
    expect(revoked.keepCache).toBe(false);
    expect(revoked.organizer).toBeNull();

    const removed = resolveOrganizerRefreshResult({ cached: sample, queryData: null, queryError: null });
    expect(removed.status).toBe('unauthorized');
    expect(removed.keepCache).toBe(false);
  });
});
