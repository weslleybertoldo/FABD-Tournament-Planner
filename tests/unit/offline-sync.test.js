import { describe, it, expect } from 'vitest';
import { loadModule } from './_loader.js';

const { createCloudSyncQueue } = loadModule('src/js/modules/offline-sync.js');

describe('createCloudSyncQueue', () => {
  it('mantem ordem das operacoes no mesmo jogo sem travar jogos diferentes', async () => {
    const q = createCloudSyncQueue();
    const order = [];
    let releaseFirst;

    const p1 = q.enqueueMatchOp('jogo-1', async () => {
      order.push('j1-start');
      await new Promise(r => { releaseFirst = r; });
      order.push('j1-end');
    });
    const p2 = q.enqueueMatchOp('jogo-1', async () => {
      order.push('j1-second');
    });
    const pOther = q.enqueueMatchOp('jogo-2', async () => {
      order.push('j2-parallel');
    });

    await pOther;
    expect(order).toEqual(['j1-start', 'j2-parallel']);

    releaseFirst();
    await Promise.all([p1, p2]);
    expect(order).toEqual(['j1-start', 'j2-parallel', 'j1-end', 'j1-second']);
  });

  it('guarda finalizacoes offline e drena quando o servidor volta', async () => {
    const q = createCloudSyncQueue();
    q.markPendingFinalize('m1', { id: 'm1', score: '21-10 / 21-12' });
    q.markPendingFinalize('m2', { id: 'm2', score: 'W.O.' });
    expect(q.pendingCount()).toBe(2);

    // Tentativa ainda offline: nada removido
    const r1 = await q.drainPendingFinalizes(async () => false);
    expect(r1).toEqual({ sent: 0, remaining: 2 });
    expect(q.pendingCount()).toBe(2);

    // Rede voltou: m1 passa, m2 falha
    const r2 = await q.drainPendingFinalizes(async (p) => p.id === 'm1');
    expect(r2).toEqual({ sent: 1, remaining: 1 });
    expect(q.pendingCount()).toBe(1);

    // m2 passa agora
    const r3 = await q.drainPendingFinalizes(async () => true);
    expect(r3).toEqual({ sent: 1, remaining: 0 });
    expect(q.pendingCount()).toBe(0);
  });

  it('clearPendingFinalize remove jogo resetado antes de reenviar', async () => {
    const q = createCloudSyncQueue();
    q.markPendingFinalize('m1', { id: 'm1' });
    q.clearPendingFinalize('m1');
    expect(q.pendingCount()).toBe(0);
  });
});
