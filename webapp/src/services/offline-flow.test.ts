/**
 * Fluxo offline: sessão e pedido criados sem internet ficam na fila e são enviados ao voltar a ligação.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const upserts: Array<{ table: string; rows: unknown; options: unknown }> = [];
const updates: Array<{ table: string; patch: unknown; id: unknown }> = [];

vi.mock('@/lib/supabase', () => ({
  supabase: {
    from: (table: string) => ({
      upsert: (rows: unknown, options: unknown) => {
        upserts.push({ table, rows, options });
        return Promise.resolve({ error: null });
      },
      update: (patch: unknown) => ({
        eq: (_col: string, id: unknown) => {
          updates.push({ table, patch, id });
          return Promise.resolve({ error: null });
        },
      }),
      select: () => Promise.reject(new Error('não devia ir ao servidor')),
    }),
  },
}));

import { db } from '@/lib/db';
import { sessionService } from './session.service';
import { orderService } from './order.service';
import { syncService } from './sync.service';
import { syncQueueService } from './sync-queue.service';
import { Category } from '@/types';

function setOnline(value: boolean) {
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => value });
}

describe('funcionamento offline', () => {
  beforeEach(async () => {
    await db.clearAll();
    upserts.length = 0;
    updates.length = 0;
  });
  afterEach(() => setOnline(true));

  it('regista sessão e pedido sem internet e sincroniza depois', async () => {
    setOnline(false);

    await db.menuItems.add({
      id: 'm1', name: 'Ovos Rotos', category: Category.BATATAS, price: 9, stockLevel: 5, isActive: true,
      trackStock: true, isAvailable: true, createdAt: new Date(), updatedAt: new Date(), version: 1,
    } as never);

    const session = await sessionService.startSession('u1');
    expect(await sessionService.getActiveSession('u1')).toMatchObject({ id: session.id });

    // Preço alterado (desconto) para 7 €
    const draft = await orderService.createOrder(
      session.id,
      [{ menuItemId: 'm1', menuItemName: 'Ovos Rotos', quantity: 1, unitPrice: 7, subtotal: 7 }],
      undefined
    );
    const order = await orderService.registerOrder(draft);
    expect(order.orderNumber).toBe(1);

    const stats = await sessionService.getSessionStatistics(session.id);
    expect(stats.totalRevenue).toBe(7);
    expect((await db.menuItems.get('m1'))?.stockLevel).toBe(4);

    // Nada foi enviado e tudo ficou na fila
    expect(upserts).toHaveLength(0);
    const pending = await syncQueueService.getPendingItems();
    expect(pending.map(p => p.entityType)).toEqual(expect.arrayContaining(['sessions', 'orders', 'menu_items']));

    // Fecho de caixa também funciona offline
    const closed = await sessionService.endSession(session.id, 3, 4);
    expect(closed).toMatchObject({ isActive: false, expectedCash: 3, discrepancy: 0 });

    // A ligação volta: tudo é enviado, pela ordem certa
    setOnline(true);
    await syncService.syncNow();

    const tables = upserts.map(u => u.table);
    expect(tables.indexOf('sessions')).toBeLessThan(tables.indexOf('orders'));
    expect(tables).toContain('order_items');
    expect(updates.some(u => u.table === 'menu_items' && (u.patch as { stock_level: number }).stock_level === 4)).toBe(true);
    // A última versão da sessão enviada é a fechada
    const sessionUpserts = upserts.filter(u => u.table === 'sessions');
    expect((sessionUpserts[sessionUpserts.length - 1].rows as { is_active: boolean }).is_active).toBe(false);
    expect(await syncQueueService.hasUnsyncedItems()).toBe(false);
  });
});