import { describe, it, expect } from 'vitest';
import { sessionRow, orderRow, orderItemRow, menuItemColumns, stockAdjustmentRow } from './sync-push';

describe('sync-push mappers', () => {
  it('maps a session to Supabase columns', () => {
    const row = sessionRow({
      id: 's1', userId: 'u1', startedAt: new Date('2025-01-01T10:00:00Z'), endedAt: undefined,
      isActive: true, version: 2,
    });
    expect(row).toMatchObject({ id: 's1', user_id: 'u1', started_at: '2025-01-01T10:00:00.000Z', ended_at: null, is_active: true });
  });

  it('maps an order and its items (price override kept)', () => {
    const order = { id: 'o1', orderNumber: 3, sessionId: 's1', total: 7, isCancelled: false, createdAt: new Date('2025-01-01T10:05:00Z') };
    expect(orderRow(order)).toMatchObject({ id: 'o1', order_number: 3, session_id: 's1', total: 7, is_complimentary: false });
    const item = orderItemRow({ id: 'i1', orderId: 'o1', menuItemId: 'm1', menuItemName: 'Ovos Rotos', quantity: 1, unitPrice: 7, subtotal: 7 }, 'o1');
    expect(item).toMatchObject({ order_id: 'o1', menu_item_id: 'm1', unit_price: 7, subtotal: 7 });
  });

  it('maps only the present menu item columns and never sends negative stock', () => {
    expect(menuItemColumns({ stockLevel: 4 })).toEqual({ stock_level: 4 });
    expect(menuItemColumns({ stockLevel: -2 })).toEqual({ stock_level: 0 });
    expect(menuItemColumns({ name: 'X', price: '3.5', isActive: false })).toEqual({ name: 'X', price: 3.5, is_active: false });
  });

  it('maps a stock adjustment', () => {
    expect(
      stockAdjustmentRow({ id: 'a1', menuItemId: 'm1', adjustmentType: 'order', quantityChange: -1, previousLevel: 5, newLevel: 4, createdAt: new Date('2025-01-01T10:00:00Z') })
    ).toMatchObject({ id: 'a1', menu_item_id: 'm1', adjustment_type: 'order', quantity_change: -1, new_level: 4, reason: null });
  });
});