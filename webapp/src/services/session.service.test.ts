/**
 * Session Service Tests
 *
 * O serviço é offline-first: a sessão e os pedidos ficam na base de dados local (IndexedDB) e o
 * envio para o Supabase passa pela fila de sincronização. Estes testes correm sem internet.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('@/lib/supabase', () => ({
  supabase: {
    from: () => {
      throw new Error('Sem internet: não devia ir ao servidor');
    },
  },
}));

import { SessionService, SessionError } from './session.service';
import { db } from '@/lib/db';
import { syncQueueService } from './sync-queue.service';
import type { Order } from '@/types';

function setOnline(value: boolean) {
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => value });
}

const baseOrder = (over: Partial<Order>): Order => ({
  id: crypto.randomUUID(),
  orderNumber: 1,
  sessionId: 's',
  total: 0,
  isComplimentary: false,
  isCancelled: false,
  items: [],
  createdAt: new Date(),
  version: 1,
  ...over,
});

async function addOrder(order: Order) {
  const { items, ...row } = order;
  await db.orders.add({ ...row, items: [] } as Order);
  for (const item of items) await db.orderItems.add(item);
}

describe('SessionService (offline-first)', () => {
  let service: SessionService;

  beforeEach(async () => {
    setOnline(false);
    await db.clearAll();
    service = new SessionService();
  });

  afterEach(() => setOnline(true));

  describe('startSession', () => {
    it('creates an active session locally and queues it for sync', async () => {
      const session = await service.startSession('user-1');
      expect(session).toMatchObject({ userId: 'user-1', isActive: true, version: 1 });
      expect(session.startedAt).toBeInstanceOf(Date);
      expect(await db.sessions.get(session.id)).toBeTruthy();
      const queued = await syncQueueService.getPendingItems();
      expect(queued).toHaveLength(1);
      expect(queued[0]).toMatchObject({ entityType: 'sessions', entityId: session.id, operation: 'create' });
    });

    it('returns the existing active session instead of creating another', async () => {
      const first = await service.startSession('user-1');
      const second = await service.startSession('user-1');
      expect(second.id).toBe(first.id);
      expect(await db.sessions.count()).toBe(1);
    });

    it('requires a user id', async () => {
      await expect(service.startSession('')).rejects.toThrow(SessionError);
    });
  });

  describe('endSession', () => {
    it('closes the session and reconciles cash', async () => {
      const session = await service.startSession('user-1');
      await addOrder(baseOrder({ sessionId: session.id, total: 10 }));
      await addOrder(baseOrder({ sessionId: session.id, orderNumber: 2, total: 5 }));

      const closed = await service.endSession(session.id, 12);
      expect(closed).toMatchObject({ isActive: false, expectedCash: 15, actualCash: 12, discrepancy: -3, version: 2 });
      expect(closed.endedAt).toBeInstanceOf(Date);
      expect((await db.sessions.get(session.id))?.isActive).toBe(false);
      const ops = (await syncQueueService.getPendingItems()).map(i => i.operation);
      expect(ops).toEqual(['create', 'update']);
    });

    it('subtracts the card (Multibanco) total from the expected cash', async () => {
      const session = await service.startSession('user-1');
      await addOrder(baseOrder({ sessionId: session.id, total: 20 }));
      const closed = await service.endSession(session.id, 8, 12);
      expect(closed).toMatchObject({ expectedCash: 8, actualCash: 8, discrepancy: 0 });
    });

    it('ignores cancelled and complimentary orders in the expected cash', async () => {
      const session = await service.startSession('user-1');
      await addOrder(baseOrder({ sessionId: session.id, total: 10 }));
      await addOrder(baseOrder({ sessionId: session.id, orderNumber: 2, total: 0, isComplimentary: true }));
      await addOrder(baseOrder({ sessionId: session.id, orderNumber: 3, total: 0, isCancelled: true }));
      const closed = await service.endSession(session.id, 10);
      expect(closed.expectedCash).toBe(10);
    });

    it('rejects invalid cash, invalid card total and closed sessions', async () => {
      const session = await service.startSession('user-1');
      await expect(service.endSession(session.id, -1)).rejects.toMatchObject({ code: 'INVALID_CASH' });
      await expect(service.endSession(session.id, 0, -5)).rejects.toMatchObject({ code: 'INVALID_CARD_TOTAL' });
      await expect(service.endSession(session.id, 0, 5)).rejects.toMatchObject({ code: 'CARD_TOTAL_TOO_HIGH' });
      await service.endSession(session.id, 0);
      await expect(service.endSession(session.id, 0)).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    });
  });

  describe('getSession / getActiveSession / getUserSessions', () => {
    it('reads sessions from the local database', async () => {
      const session = await service.startSession('user-1');
      expect(await service.getSession(session.id)).toMatchObject({ id: session.id });
      expect(await service.getActiveSession('user-1')).toMatchObject({ id: session.id });
      expect(await service.getActiveSession('other-user')).toBeNull();
      expect(await service.getUserSessions('user-1')).toHaveLength(1);
    });

    it('does not find a closed session as active', async () => {
      const session = await service.startSession('user-1');
      await service.endSession(session.id, 0);
      expect(await service.getActiveSession('user-1')).toBeNull();
      const [closed] = await service.getUserSessions('user-1');
      expect(closed.isActive).toBe(false);
    });

    it('throws NOT_FOUND for an unknown session while offline', async () => {
      await expect(service.getSession('nope')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('returns the most recent sessions first, up to the limit', async () => {
      const older = await service.startSession('user-1');
      await service.endSession(older.id, 0);
      await new Promise(r => setTimeout(r, 5));
      const newer = await service.startSession('user-1');
      const list = await service.getUserSessions('user-1', 1);
      expect(list.map(s => s.id)).toEqual([newer.id]);
    });
  });

  describe('getSessionStatistics / getSessionOrderDetails', () => {
    it('calculates revenue, counts and items sold from local orders', async () => {
      const session = await service.startSession('user-1');
      const item = (n: string, q: number, p: number) => ({
        id: crypto.randomUUID(), orderId: '', menuItemId: 'm', menuItemName: n, quantity: q, unitPrice: p, subtotal: q * p,
      });
      const o1 = baseOrder({ sessionId: session.id, total: 9 });
      o1.items = [{ ...item('Ovos Rotos', 1, 9), orderId: o1.id }];
      const o2 = baseOrder({ sessionId: session.id, orderNumber: 2, total: 2 });
      o2.items = [{ ...item('Água', 2, 1), orderId: o2.id }];
      const o3 = baseOrder({ sessionId: session.id, orderNumber: 3, total: 0, isComplimentary: true });
      o3.items = [{ ...item('Água', 1, 1), orderId: o3.id }];
      const o4 = baseOrder({ sessionId: session.id, orderNumber: 4, total: 0, isCancelled: true });
      o4.items = [{ ...item('Café', 1, 1), orderId: o4.id }];
      for (const o of [o1, o2, o3, o4]) await addOrder(o);

      const stats = await service.getSessionStatistics(session.id);
      expect(stats).toMatchObject({ totalRevenue: 11, completedOrders: 2, complimentaryOrders: 1, cancelledOrders: 1 });
      expect(stats.itemsSold).toEqual(
        expect.arrayContaining([
          { itemName: 'Ovos Rotos', quantity: 1, subtotal: 9 },
          { itemName: 'Água', quantity: 3, subtotal: 3 },
        ])
      );
      expect(stats.itemsSold.find(i => i.itemName === 'Café')).toBeUndefined();

      const details = await service.getSessionOrderDetails(session.id);
      expect(details.map(o => o.orderNumber)).toEqual([1, 2, 3, 4]);
      expect(details[0].items).toHaveLength(1);
    });

    it('returns zeros for a session without orders', async () => {
      const session = await service.startSession('user-1');
      expect(await service.getSessionStatistics(session.id)).toMatchObject({
        totalRevenue: 0, completedOrders: 0, complimentaryOrders: 0, cancelledOrders: 0, itemsSold: [],
      });
    });
  });
});