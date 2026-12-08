/**
 * Envio das alterações guardadas offline para o Supabase.
 *
 * Cada item da fila (`syncQueue`) tem um tipo de entidade, uma operação e os dados tal como a app
 * os guardou (camelCase). Aqui convertem-se para as colunas do Supabase (snake_case).
 * Todas as escritas são idempotentes (upsert / update por id), por isso repetir um item que já
 * tinha chegado ao servidor não duplica nada.
 */
import { supabase } from '@/lib/supabase';
import { isNetworkError } from '@/lib/offline-auth';
import type { SyncQueueItem } from '@/types';

/** Erro de envio; `retryable` indica falha de rede ou de sessão (não conta como erro do item). */
export class SyncPushError extends Error {
  constructor(message: string, public readonly retryable: boolean, public readonly code?: string) {
    super(message);
    this.name = 'SyncPushError';
  }
}

type Row = Record<string, unknown>;
type PgError = { message: string; code?: string; status?: number } | null;

const iso = (value: unknown): string | null => {
  if (value === undefined || value === null || value === '') return null;
  const d = value instanceof Date ? value : new Date(value as string | number);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

const num = (value: unknown, fallback = 0): number => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

/** Nomes antigos/alternativos usados na fila */
const ENTITY_ALIASES: Record<string, string> = {
  order: 'orders',
  orders: 'orders',
  orderItem: 'order_items',
  order_items: 'order_items',
  menuItem: 'menu_items',
  menu_items: 'menu_items',
  session: 'sessions',
  sessions: 'sessions',
  stockAdjustment: 'stock_adjustments',
  stock_adjustments: 'stock_adjustments',
  auditLog: 'audit_logs',
  audit_logs: 'audit_logs',
};

function check(error: PgError) {
  if (!error) return;
  const status = error.status;
  const jwt = /jwt|token|not authenticated/i.test(error.message) || error.code === 'PGRST301' || error.code === '42501';
  const retryable = isNetworkError(error) || status === 401 || status === 403 || jwt || status === 429 || (status !== undefined && status >= 500);
  throw new SyncPushError(error.message, retryable, error.code);
}

// ── Mapeamentos ──

export function sessionRow(s: Row): Row {
  return {
    id: s.id,
    user_id: s.userId,
    started_at: iso(s.startedAt),
    ended_at: iso(s.endedAt),
    expected_cash: s.expectedCash ?? null,
    actual_cash: s.actualCash ?? null,
    discrepancy: s.discrepancy ?? null,
    is_active: s.isActive,
    version: s.version ?? 1,
  };
}

export function orderRow(o: Row): Row {
  return {
    id: o.id,
    order_number: o.orderNumber,
    session_id: o.sessionId,
    total: num(o.total),
    is_complimentary: !!o.isComplimentary,
    is_cancelled: !!o.isCancelled,
    observations: o.observations ?? null,
    created_by: o.createdBy ?? null,
    created_at: iso(o.createdAt),
    cancelled_at: iso(o.cancelledAt),
    cancelled_by: o.cancelledBy ?? null,
    version: o.version ?? 1,
  };
}

export function orderItemRow(i: Row, orderId: unknown): Row {
  return {
    id: i.id,
    order_id: i.orderId || orderId,
    menu_item_id: i.menuItemId,
    menu_item_name: i.menuItemName,
    quantity: i.quantity,
    unit_price: num(i.unitPrice),
    subtotal: num(i.subtotal),
  };
}

/** Só as colunas presentes nos dados (as atualizações de stock trazem apenas `stockLevel`). */
export function menuItemColumns(m: Row): Row {
  const out: Row = {};
  if (m.name !== undefined) out.name = m.name;
  if (m.category !== undefined) out.category = m.category;
  if (m.price !== undefined) out.price = num(m.price);
  // A coluna não aceita negativos; o stock local pode ter ficado negativo se se vendeu acima do stock
  if (m.stockLevel !== undefined) out.stock_level = Math.max(0, Math.trunc(num(m.stockLevel)));
  if (m.isActive !== undefined) out.is_active = m.isActive;
  if (m.trackStock !== undefined) out.track_stock = m.trackStock !== false;
  if (m.isAvailable !== undefined) out.is_available = m.isAvailable !== false;
  if (m.lastModifiedBy) out.last_modified_by = m.lastModifiedBy;
  return out;
}

export function stockAdjustmentRow(a: Row): Row {
  return {
    id: a.id,
    menu_item_id: a.menuItemId,
    adjustment_type: a.adjustmentType,
    quantity_change: a.quantityChange,
    previous_level: a.previousLevel,
    new_level: a.newLevel,
    reason: a.reason ?? null,
    created_by: a.createdBy ?? null,
    created_at: iso(a.createdAt),
  };
}

// ── Envio ──

async function upsert(table: string, rows: Row | Row[], ignoreDuplicates = false) {
  const { error } = await supabase.from(table).upsert(rows as never, { onConflict: 'id', ignoreDuplicates });
  check(error);
}

async function update(table: string, id: unknown, patch: Row) {
  if (Object.keys(patch).length === 0) return;
  const { error } = await supabase.from(table).update(patch as never).eq('id', id as string);
  check(error);
}

/** Envia um item da fila para o Supabase. Lança SyncPushError em caso de falha. */
export async function pushQueueItem(item: SyncQueueItem): Promise<void> {
  const entity = ENTITY_ALIASES[item.entityType];
  if (!entity) throw new SyncPushError(`Tipo de entidade desconhecido: ${item.entityType}`, false, 'UNKNOWN_ENTITY');
  const data = (item.data ?? {}) as Row;
  const id = data.id ?? item.entityId;
  const op = String(item.operation);

  try {
    switch (entity) {
      case 'sessions':
        // A sessão guardada é sempre o estado completo mais recente
        if (op === 'delete') await supabase.from('sessions').delete().eq('id', id as string);
        else await upsert('sessions', sessionRow({ ...data, id }));
        return;

      case 'orders': {
        if (op === 'create') {
          // Se o pedido já existe no servidor, não o sobrepõe (pode já ter sido cancelado lá)
          await upsert('orders', orderRow({ ...data, id }), true);
          const items = Array.isArray(data.items) ? (data.items as Row[]) : [];
          if (items.length > 0) {
            await upsert('order_items', items.map(i => orderItemRow(i, id)), true);
          }
        } else if (op === 'update') {
          const patch: Row = {};
          if (data.isCancelled !== undefined) patch.is_cancelled = data.isCancelled;
          if (data.total !== undefined) patch.total = num(data.total);
          if (data.cancelledAt !== undefined) patch.cancelled_at = iso(data.cancelledAt);
          if (data.cancelledBy !== undefined) patch.cancelled_by = data.cancelledBy ?? null;
          if (data.observations !== undefined) patch.observations = data.observations ?? null;
          await update('orders', id, patch);
        } else {
          await supabase.from('orders').delete().eq('id', id as string);
        }
        return;
      }

      case 'order_items':
        if (op === 'delete') await supabase.from('order_items').delete().eq('id', id as string);
        else await upsert('order_items', orderItemRow({ ...data, id }, data.orderId), true);
        return;

      case 'menu_items': {
        if (op === 'create') {
          await upsert('menu_items', { id, ...menuItemColumns(data) }, true);
        } else if (op === 'update') {
          await update('menu_items', id, menuItemColumns(data));
        } else {
          await update('menu_items', id, { is_active: false });
        }
        return;
      }

      case 'stock_adjustments':
        await upsert('stock_adjustments', stockAdjustmentRow({ ...data, id }), true);
        return;

      case 'audit_logs':
        // Os registos de auditoria são locais; o servidor cria os seus através de triggers
        return;
    }
  } catch (err) {
    if (err instanceof SyncPushError) throw err;
    throw new SyncPushError((err as Error)?.message || 'Erro desconhecido', isNetworkError(err));
  }
}
