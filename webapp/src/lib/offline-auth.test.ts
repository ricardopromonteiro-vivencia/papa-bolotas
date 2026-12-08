import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  saveOfflineCredentials, verifyOfflineCredentials, saveOfflineSession, loadOfflineSession, clearOfflineSession, isNetworkError,
} from './offline-auth';
import { UserRole } from '@/types';

const user = { id: 'u1', username: 'admin@papabolotas.pt', role: UserRole.ADMIN, createdAt: new Date(), updatedAt: new Date() };

// O localStorage do ambiente de testes pode estar incompleto: usa uma versão simples em memória
function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    clear: () => data.clear(),
    entries: () => Array.from(data.entries()),
  };
}

describe('offline-auth', () => {
  let store = memoryStorage();
  beforeEach(() => {
    store = memoryStorage();
    vi.stubGlobal('localStorage', store);
  });

  it('accepts the saved credentials and rejects wrong ones', async () => {
    await saveOfflineCredentials('Admin@PapaBolotas.pt', 'segredo123', user);
    expect((await verifyOfflineCredentials('admin@papabolotas.pt', 'segredo123')).ok).toBe(true);
    expect(await verifyOfflineCredentials('admin@papabolotas.pt', 'errada123')).toEqual({ ok: false, reason: 'wrong-credentials' });
    expect(await verifyOfflineCredentials('outro@x.pt', 'segredo123')).toEqual({ ok: false, reason: 'wrong-credentials' });
  });

  it('never stores the password in clear text', async () => {
    await saveOfflineCredentials('admin@papabolotas.pt', 'segredo123', user);
    const all = JSON.stringify(store.entries());
    expect(all).not.toContain('segredo123');
  });

  it('reports no credentials on a fresh device', async () => {
    expect(await verifyOfflineCredentials('a@b.pt', 'xxxxxxxx')).toEqual({ ok: false, reason: 'no-credentials' });
  });

  it('keeps and clears the offline session', () => {
    saveOfflineSession(user);
    expect(loadOfflineSession()?.user.id).toBe('u1');
    clearOfflineSession();
    expect(loadOfflineSession()).toBeNull();
  });

  it('recognises network errors', () => {
    expect(isNetworkError(new TypeError('Failed to fetch'))).toBe(true);
    expect(isNetworkError({ name: 'AuthRetryableFetchError', message: 'x' })).toBe(true);
    expect(isNetworkError({ message: 'Invalid login credentials', status: 400 })).toBe(false);
  });
});