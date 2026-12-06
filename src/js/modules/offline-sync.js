// =====================================================================
// Offline Sync Queue (renderer) — serializa operacoes por jogo e guarda
// finalizacoes que falharam sem internet pra reenviar quando a rede voltar.
// Modulo puro (sem dependencia de DOM/IPC): coberto em tests/unit/offline-sync.test.js.
// =====================================================================

function createCloudSyncQueue() {
  const chains = new Map();          // matchKey -> Promise (mantem ordem por jogo)
  const pendingFinalizes = new Map(); // matchKey -> payload de finalizacao pendente
  let draining = false;

  function enqueueMatchOp(matchKey, taskFn) {
    const key = String(matchKey || '_default');
    const prev = chains.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(() => taskFn());
    const tracked = next.finally(() => {
      if (chains.get(key) === tracked) chains.delete(key);
    });
    chains.set(key, tracked);
    return next;
  }

  function markPendingFinalize(matchKey, payload) {
    if (!matchKey || !payload) return;
    pendingFinalizes.set(String(matchKey), payload);
  }

  function clearPendingFinalize(matchKey) {
    if (!matchKey) return;
    pendingFinalizes.delete(String(matchKey));
  }

  async function drainPendingFinalizes(sendFn) {
    if (draining || !pendingFinalizes.size || typeof sendFn !== 'function') {
      return { sent: 0, remaining: pendingFinalizes.size };
    }
    draining = true;
    let sent = 0;
    try {
      const entries = [...pendingFinalizes.entries()];
      for (const [key, payload] of entries) {
        try {
          const ok = await sendFn(payload);
          if (ok) {
            // Remove apenas se o payload nao foi substituido por uma edicao mais nova
            if (pendingFinalizes.get(key) === payload) {
              pendingFinalizes.delete(key);
            }
            sent++;
          }
        } catch (_e) {
          // Rede ainda fora: mantem na fila pra proxima tentativa
        }
      }
      return { sent, remaining: pendingFinalizes.size };
    } finally {
      draining = false;
    }
  }

  function pendingCount() {
    return pendingFinalizes.size;
  }

  function clearAll() {
    pendingFinalizes.clear();
  }

  return {
    enqueueMatchOp,
    markPendingFinalize,
    clearPendingFinalize,
    drainPendingFinalizes,
    pendingCount,
    clearAll,
  };
}
