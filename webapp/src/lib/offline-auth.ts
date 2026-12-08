/**
 * Autenticação offline
 *
 * Depois de um início de sessão com internet, guarda neste aparelho:
 * - uma "impressão" da palavra-passe (PBKDF2 com sal; a palavra-passe nunca é guardada), para
 *   permitir iniciar sessão sem internet com as mesmas credenciais;
 * - a última sessão válida, para a app abrir sem internet sem pedir login outra vez.
 *
 * Nada disto substitui a autenticação do Supabase: sem internet só dá acesso aos dados que já
 * estão neste aparelho, e a sincronização exige sempre uma sessão Supabase válida.
 */
import { User, UserRole } from '@/types';

const CRED_KEY = 'papa-bolotas.offlineAuth.credentials';
const SESSION_KEY = 'papa-bolotas.offlineAuth.session';
const ITERATIONS = 150_000;

/** Quanto tempo uma sessão guardada continua válida sem ter sido confirmada com internet */
export const OFFLINE_SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

interface StoredUser {
  id: string;
  username: string;
  createdAt: string;
  updatedAt: string;
}

interface StoredCredentials {
  username: string;
  salt: string;
  hash: string;
  iterations: number;
  user: StoredUser;
}

interface StoredSession {
  user: StoredUser;
  savedAt: number;
  /** true quando a sessão foi criada por um login offline (não existe sessão Supabase) */
  offlineOnly: boolean;
}

const storage = {
  get(key: string): string | null {
    try { return globalThis.localStorage?.getItem(key) ?? null; } catch { return null; }
  },
  set(key: string, value: string) {
    try { globalThis.localStorage?.setItem(key, value); } catch { /* ignorar */ }
  },
  remove(key: string) {
    try { globalThis.localStorage?.removeItem(key); } catch { /* ignorar */ }
  },
};

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text: string) => Uint8Array.from(atob(text), c => c.charCodeAt(0));

async function derive(password: string, salt: Uint8Array, iterations: number): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations },
    key,
    256
  );
  return toBase64(new Uint8Array(bits));
}

const normalize = (username: string) => username.trim().toLowerCase();

const serializeUser = (user: User): StoredUser => ({
  id: user.id,
  username: user.username,
  createdAt: new Date(user.createdAt).toISOString(),
  updatedAt: new Date(user.updatedAt).toISOString(),
});

const deserializeUser = (u: StoredUser): User => ({
  id: u.id,
  username: u.username,
  role: UserRole.ADMIN,
  createdAt: new Date(u.createdAt),
  updatedAt: new Date(u.updatedAt),
});

/** Guarda as credenciais para login offline (chamar depois de um login online com sucesso). */
export async function saveOfflineCredentials(username: string, password: string, user: User): Promise<void> {
  try {
    if (!globalThis.crypto?.subtle) return;
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const credentials: StoredCredentials = {
      username: normalize(username),
      salt: toBase64(salt),
      hash: await derive(password, salt, ITERATIONS),
      iterations: ITERATIONS,
      user: serializeUser(user),
    };
    storage.set(CRED_KEY, JSON.stringify(credentials));
  } catch (err) {
    console.warn('Não foi possível guardar as credenciais para uso offline:', err);
  }
}

export type OfflineLoginResult =
  | { ok: true; user: User }
  | { ok: false; reason: 'no-credentials' | 'wrong-credentials' };

/** Confirma utilizador e palavra-passe contra o que ficou guardado neste aparelho. */
export async function verifyOfflineCredentials(username: string, password: string): Promise<OfflineLoginResult> {
  try {
    const raw = storage.get(CRED_KEY);
    if (!raw || !globalThis.crypto?.subtle) return { ok: false, reason: 'no-credentials' };
    const stored = JSON.parse(raw) as StoredCredentials;
    if (stored.username !== normalize(username)) return { ok: false, reason: 'wrong-credentials' };
    const hash = await derive(password, fromBase64(stored.salt), stored.iterations);
    if (hash !== stored.hash) return { ok: false, reason: 'wrong-credentials' };
    return { ok: true, user: deserializeUser(stored.user) };
  } catch {
    return { ok: false, reason: 'no-credentials' };
  }
}

/** Guarda (ou renova) a última sessão válida. */
export function saveOfflineSession(user: User, offlineOnly = false): void {
  const session: StoredSession = { user: serializeUser(user), savedAt: Date.now(), offlineOnly };
  storage.set(SESSION_KEY, JSON.stringify(session));
}

export function loadOfflineSession(): { user: User; offlineOnly: boolean } | null {
  try {
    const raw = storage.get(SESSION_KEY);
    if (!raw) return null;
    const stored = JSON.parse(raw) as StoredSession;
    if (Date.now() - stored.savedAt > OFFLINE_SESSION_MAX_AGE_MS) return null;
    return { user: deserializeUser(stored.user), offlineOnly: stored.offlineOnly };
  } catch {
    return null;
  }
}

/** Termina a sessão guardada. As credenciais ficam, para se poder entrar offline outra vez. */
export function clearOfflineSession(): void {
  storage.remove(SESSION_KEY);
}

/** Erros de rede (sem ligação, servidor inalcançável), por oposição a erros de credenciais. */
export function isNetworkError(error: unknown): boolean {
  if (!error) return false;
  const e = error as { name?: string; message?: string; status?: number };
  if (e.name === 'AuthRetryableFetchError' || e.name === 'TypeError') return true;
  if (e.status === 0) return true;
  return /failed to fetch|networkerror|network request failed|load failed|fetch failed|timeout|timed out/i.test(
    e.message ?? ''
  );
}
