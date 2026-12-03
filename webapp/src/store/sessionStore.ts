import { create } from 'zustand';

/**
 * Sessão de trabalho ativa. A página de Vendas define-a; o menu lateral usa-a
 * para mostrar o estado da sessão em qualquer página.
 */
interface SessionState {
  sessionId: string | null;
  setSessionId: (id: string | null) => void;
}

export const useSessionStore = create<SessionState>(set => ({
  sessionId: null,
  setSessionId: id => set({ sessionId: id }),
}));
