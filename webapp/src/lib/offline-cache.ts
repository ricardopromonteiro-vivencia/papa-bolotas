/**
 * Pré-carrega os dados de que a app precisa para funcionar sem internet (menu e stock).
 * É chamado depois de iniciar sessão, para o primeiro uso offline já ter o menu no aparelho.
 */
import type { AuthSession } from '@/types';

export async function warmOfflineCache(_session?: AuthSession): Promise<void> {
  if (!navigator.onLine) return;
  try {
    const { menuService } = await import('@/services/menu.service');
    await menuService.getMenuItems();
  } catch (err) {
    console.warn('Não foi possível pré-carregar o menu para uso offline:', err);
  }
}