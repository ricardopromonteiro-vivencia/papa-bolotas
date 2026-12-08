/**
 * OrderPanel Component
 * 
 * Main order creation interface for the POS system.
 * Allows adding items, managing the current order, and registering
 * regular or complimentary orders.
 * 
 * Requirements:
 * - 5.1: Add items to order
 * - 5.2: Display order items with prices
 * - 5.3: Calculate and display total
 * - 5.4: Add observations
 * - 5.5: Remove items from order
 * - 5.6: Clear all items
 * - 5.7: Register order with sequential number
 * - 5.8: Record timestamp
 * - 5.9: Decrement stock
 * - 6.1: Register complimentary orders
 * - 6.2: Decrement stock for complimentary
 */

import { useState, useEffect, forwardRef, useImperativeHandle } from 'react';
import { Order, OrderItem, MenuItem, isItemAvailable, tracksStock } from '@/types';
import { orderService } from '@/services';
import { printOrderTickets } from '@/lib/print-receipt';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Gift, Pencil, Printer, Trash2, X } from 'lucide-react';

/** Linha do pedido em curso: guarda o preço de tabela para mostrar o desconto e poder repô-lo */
type DraftItem = Omit<OrderItem, 'id' | 'orderId'> & { originalPrice: number };

/** Remove o campo só usado no ecrã antes de enviar para o serviço de pedidos */
const toOrderItems = (items: DraftItem[]): Omit<OrderItem, 'id' | 'orderId'>[] =>
  items.map(({ originalPrice: _originalPrice, ...item }) => item);

const round2 = (n: number) => Math.round(n * 100) / 100;

// O pedido em curso fica guardado neste aparelho (por sessão), para sobreviver a atualizar a página
const draftKey = (sessionId: string) => `papa-bolotas.orderDraft.${sessionId}`;

interface StoredDraft {
  items: DraftItem[];
  observations: string;
}

const isDraftItem = (i: unknown): i is DraftItem => {
  const d = i as Partial<DraftItem> | null;
  return (
    !!d &&
    typeof d.menuItemId === 'string' &&
    typeof d.menuItemName === 'string' &&
    typeof d.quantity === 'number' &&
    typeof d.unitPrice === 'number' &&
    typeof d.subtotal === 'number' &&
    typeof d.originalPrice === 'number'
  );
};

function loadDraft(sessionId: string): StoredDraft {
  try {
    const raw = localStorage.getItem(draftKey(sessionId));
    if (!raw) return { items: [], observations: '' };
    const parsed = JSON.parse(raw) as Partial<StoredDraft>;
    return {
      items: Array.isArray(parsed.items) ? parsed.items.filter(isDraftItem) : [],
      observations: typeof parsed.observations === 'string' ? parsed.observations : '',
    };
  } catch {
    return { items: [], observations: '' };
  }
}

function saveDraft(sessionId: string, draft: StoredDraft) {
  try {
    if (draft.items.length === 0 && !draft.observations) localStorage.removeItem(draftKey(sessionId));
    else localStorage.setItem(draftKey(sessionId), JSON.stringify(draft));
  } catch { /* armazenamento indisponível: o pedido só fica em memória */ }
}

interface OrderPanelProps {
  /** Current session ID */
  sessionId: string;
  /** Callback when order is successfully registered */
  onOrderRegistered?: (order: Order) => void;
  /** Optional: Available menu items for selection (task 8.2 will add this) */
  menuItems?: MenuItem[];
}

export interface OrderPanelRef {
  addItem: (menuItem: MenuItem, quantity?: number) => void;
  clearOrder: () => void;
}

export const OrderPanel = forwardRef<OrderPanelRef, OrderPanelProps>(
  ({ sessionId, onOrderRegistered }, ref) => {
  // Current order state
  const [currentItems, setCurrentItems] = useState<DraftItem[]>(() => loadDraft(sessionId).items);
  // Linha cujo preço está a ser alterado (índice) e valor escrito na janela
  const [priceEditIndex, setPriceEditIndex] = useState<number | null>(null);
  const [priceInput, setPriceInput] = useState('');
  const [observations, setObservations] = useState(() => loadDraft(sessionId).observations);

  // Guarda o pedido em curso sempre que muda
  useEffect(() => {
    saveDraft(sessionId, { items: currentItems, observations });
  }, [sessionId, currentItems, observations]);
  
  // UI state
  const [isRegistering, setIsRegistering] = useState(false);
  // Botão que está a registar (para mostrar "A registar..." só nesse botão)
  const [pendingAction, setPendingAction] = useState<'order' | 'print' | 'offer' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  /**
   * Calculate order total
   * Requirement: 5.3 - Calculate and display order total
   */
  const calculateTotal = (): number => {
    return currentItems.reduce((sum, item) => sum + item.subtotal, 0);
  };

  /**
   * Add item to order
   * Requirement: 5.1 - Add items to order
   */
  const addItem = (menuItem: MenuItem, quantity: number = 1) => {
    // Artigo bloqueado à mão: não entra no pedido
    if (!isItemAvailable(menuItem)) {
      setSuccess(null);
      setError(`"${menuItem.name}" está esgotado. Pode desbloqueá-lo em Definições.`);
      return;
    }

    // Artigo com controlo de stock: não deixa passar do stock que existe
    if (tracksStock(menuItem)) {
      const inOrder = currentItems
        .filter(i => i.menuItemId === menuItem.id)
        .reduce((sum, i) => sum + i.quantity, 0);
      if (menuItem.stockLevel <= 0) {
        setSuccess(null);
        setError(`"${menuItem.name}" está esgotado (stock 0). Reponha o stock na página Stock.`);
        return;
      }
      if (inOrder + quantity > menuItem.stockLevel) {
        setSuccess(null);
        setError(`Só há ${menuItem.stockLevel} de "${menuItem.name}" em stock.`);
        return;
      }
    }

    const subtotal = menuItem.price * quantity;
    
    const newItem: DraftItem = {
      menuItemId: menuItem.id,
      menuItemName: menuItem.name,
      quantity,
      unitPrice: menuItem.price,
      subtotal,
      originalPrice: menuItem.price,
    };

    setCurrentItems(prev => [...prev, newItem]);
    setError(null);
    setSuccess(null);
  };

  /**
   * Remove item from order
   * Requirement: 5.5 - Remove items from order
   */
  const openPriceEditor = (index: number) => {
    if (isRegistering) return;
    setPriceEditIndex(index);
    setPriceInput(currentItems[index]?.unitPrice.toFixed(2) ?? '');
  };

  const parsedPrice = parseFloat(priceInput.replace(',', '.'));
  const priceIsValid = Number.isFinite(parsedPrice) && parsedPrice >= 0;

  /** Aplica o novo preço unitário à linha e recalcula o subtotal (e, por isso, o total) */
  const applyPrice = (value: number) => {
    if (priceEditIndex === null || !Number.isFinite(value) || value < 0) return;
    const unitPrice = round2(value);
    setCurrentItems(prev =>
      prev.map((item, i) =>
        i === priceEditIndex ? { ...item, unitPrice, subtotal: round2(unitPrice * item.quantity) } : item
      )
    );
    setPriceEditIndex(null);
  };

  const removeItem = (index: number) => {
    setCurrentItems(prev => prev.filter((_, i) => i !== index));
    setError(null);
    setSuccess(null);
  };

  /**
   * Clear all items from order
   * Requirement: 5.6 - Clear all items
   */
  const clearOrder = () => {
    setCurrentItems([]);
    setObservations('');
    setError(null);
    setSuccess(null);
  };

  /**
   * Register regular order
   * Requirements:
   * - 5.7: Assign sequential order number
   * - 5.8: Record timestamp
   * - 5.9: Decrement stock quantities
   */
  const handleRegisterOrder = async (print = false) => {
    if (currentItems.length === 0) {
      setError('Não é possível registar um pedido vazio');
      return;
    }

    setIsRegistering(true);
    setPendingAction(print ? 'print' : 'order');
    setError(null);
    setSuccess(null);

    try {
      // Create order
      const order = await orderService.createOrder(
        sessionId,
        toOrderItems(currentItems),
        observations || undefined
      );

      // Register order (assigns number, timestamp, decrements stock)
      const registeredOrder = await orderService.registerOrder(order);

      // Clear order panel
      clearOrder();
      
      // Show success message
      setSuccess(`Pedido #${registeredOrder.orderNumber} registado com sucesso`);

      // Imprimir depois de registar; uma falha na impressão não anula o pedido
      if (print) {
        try {
          // Talão do cliente + talão da cozinha (uma ou duas impressoras)
          const outcome = await printOrderTickets(registeredOrder);
          if (outcome.note) {
            setSuccess(`Pedido #${registeredOrder.orderNumber} registado. ${outcome.note}`);
          }
        } catch (printErr) {
          console.error('Failed to print receipt:', printErr);
          setError(
            `O pedido #${registeredOrder.orderNumber} foi registado, mas a impressão falhou. ` +
            'Pode imprimi-lo no Histórico.'
          );
        }
      }
      
      // Notify parent component
      if (onOrderRegistered) {
        onOrderRegistered(registeredOrder);
      }

      // Clear success message after 3 seconds
      setTimeout(() => setSuccess(null), 3000);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Falha ao registar o pedido';
      setError(message);
    } finally {
      setIsRegistering(false);
      setPendingAction(null);
    }
  };

  /**
   * Register complimentary order
   * Requirements:
   * - 6.1: Register complimentary with total = 0
   * - 6.2: Decrement stock for complimentary
   */
  const handleRegisterComplimentary = async () => {
    if (currentItems.length === 0) {
      setError('Não é possível registar um pedido vazio');
      return;
    }

    setIsRegistering(true);
    setPendingAction('offer');
    setError(null);
    setSuccess(null);

    try {
      // Create order
      const order = await orderService.createOrder(
        sessionId,
        toOrderItems(currentItems),
        observations || undefined
      );

      // Register as complimentary (sets total to 0, decrements stock)
      const registeredOrder = await orderService.registerComplimentary(order);

      // Clear order panel
      clearOrder();
      
      // Show success message
      setSuccess(`Pedido de oferta #${registeredOrder.orderNumber} registado`);
      
      // Notify parent component
      if (onOrderRegistered) {
        onOrderRegistered(registeredOrder);
      }

      // Clear success message after 3 seconds
      setTimeout(() => setSuccess(null), 3000);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Falha ao registar o pedido de oferta';
      setError(message);
    } finally {
      setIsRegistering(false);
      setPendingAction(null);
    }
  };

  const total = calculateTotal();
  const hasItems = currentItems.length > 0;

  // Expose methods to parent component via ref
  useImperativeHandle(ref, () => ({
    addItem,
    clearOrder,
  }));

  return (
    <div className="@container bg-white flex flex-col flex-1 min-h-0">
      {/* Zona com scroll: cabeçalho, artigos e observações */}
      <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-2xl font-bold">Pedido Atual</h2>
        {hasItems && (
          <Button
            variant="ghost"
            size="sm"
            onClick={clearOrder}
            disabled={isRegistering}
          >
            <X className="h-4 w-4 mr-1" />
            Limpar
          </Button>
        )}
      </div>

      {/* Order Items List */}
      <div className="space-y-2 min-h-[96px] md:min-h-[200px]">
        {currentItems.length === 0 ? (
          <div className="flex items-center justify-center h-24 md:h-[200px] text-gray-400">
            <p>Sem artigos no pedido</p>
          </div>
        ) : (
          currentItems.map((item, index) => (
            <div
              key={index}
              className="flex items-center justify-between p-3 bg-gray-50 rounded"
            >
              <button
                type="button"
                onClick={() => openPriceEditor(index)}
                disabled={isRegistering}
                className="flex-1 min-w-0 text-left rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
                title="Tocar para alterar o preço"
                aria-label={`Alterar o preço de ${item.menuItemName}`}
              >
                <p className="font-medium flex items-center gap-1.5">
                  <span className="truncate">{item.menuItemName}</span>
                  <Pencil className="h-3 w-3 shrink-0 text-gray-400" aria-hidden="true" />
                </p>
                <p className="text-sm text-gray-600">
                  {item.quantity} x{' '}
                  {item.unitPrice !== item.originalPrice ? (
                    <>
                      <span className="line-through text-gray-400">€{item.originalPrice.toFixed(2)}</span>{' '}
                      <span className="font-medium text-orange-600">€{item.unitPrice.toFixed(2)}</span>
                    </>
                  ) : (
                    <>€{item.unitPrice.toFixed(2)}</>
                  )}
                </p>
              </button>
              <div className="flex items-center gap-3">
                <p className="font-semibold">€{item.subtotal.toFixed(2)}</p>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-11 w-11"
                  onClick={() => removeItem(index)}
                  disabled={isRegistering}
                >
                  <Trash2 className="h-4 w-4 text-red-500" />
                </Button>
              </div>
            </div>
          ))
        )}
      </div>

      {/* Observations */}
      <div>
        <label className="block text-sm font-medium mb-1">
          Observações (opcional)
        </label>
        <Textarea
          value={observations}
          onChange={(e) => setObservations(e.target.value)}
          placeholder="Adicione instruções especiais ou notas..."
          disabled={isRegistering}
          rows={2}
        />
      </div>

      </div>

      {/* Rodapé fixo: total e botões de registo ficam sempre visíveis */}
      <div className="shrink-0 border-t bg-white p-4 space-y-3 shadow-[0_-4px_8px_-4px_rgba(0,0,0,0.12)]">
      {/* Total */}
      <div>
        <div className="flex justify-between items-center text-xl font-bold">
          <span>Total:</span>
          <span>€{total.toFixed(2)}</span>
        </div>
      </div>

      {/* Error/Success Messages */}
      {error && (
        <div className="bg-red-50 border border-red-200 rounded p-3 text-red-700 text-sm">
          {error}
        </div>
      )}
      
      {success && (
        <div className="bg-green-50 border border-green-200 rounded p-3 text-green-700 text-sm">
          {success}
        </div>
      )}

      {/* Botões: empilhados quando o painel é estreito, lado a lado quando há espaço
          (container query: depende da largura do painel, não do ecrã) */}
      <div className="grid grid-cols-3 md:grid-cols-2 gap-2">
        <Button
          onClick={() => handleRegisterOrder(false)}
          disabled={!hasItems || isRegistering}
          size="lg"
          className="md:col-span-2 md:text-base w-full h-auto min-h-11 py-2 px-2 text-xs md:text-sm whitespace-normal leading-tight"
        >
          {pendingAction === 'order' ? 'A registar...' : 'Registar Pedido'}
        </Button>

        <Button
          onClick={() => handleRegisterOrder(true)}
          disabled={!hasItems || isRegistering}
          variant="secondary"
          size="lg"
          className="w-full h-auto min-h-11 py-2 px-2 text-xs md:text-sm whitespace-normal leading-tight"
        >
          <Printer className="hidden md:block h-4 w-4 mr-2 shrink-0" />
          {pendingAction === 'print' ? 'A registar...' : 'Registar e Imprimir'}
        </Button>

        <Button
          onClick={handleRegisterComplimentary}
          disabled={!hasItems || isRegistering}
          variant="outline"
          size="lg"
          className="w-full h-auto min-h-11 py-2 px-2 text-xs md:text-sm whitespace-normal leading-tight"
        >
          <Gift className="hidden md:block h-4 w-4 mr-2 shrink-0" />
          {pendingAction === 'offer' ? 'A registar...' : 'Registar Oferta'}
        </Button>
      </div>
      </div>

      {/* Janela para alterar o preço de um artigo do pedido */}
      <Dialog open={priceEditIndex !== null} onOpenChange={open => { if (!open) setPriceEditIndex(null); }}>
        <DialogContent className="max-w-sm">
          {priceEditIndex !== null && currentItems[priceEditIndex] && (() => {
            const item = currentItems[priceEditIndex];
            return (
              <form
                onSubmit={e => { e.preventDefault(); if (priceIsValid) applyPrice(parsedPrice); }}
                className="space-y-4"
              >
                <DialogHeader>
                  <DialogTitle>Preço de {item.menuItemName}</DialogTitle>
                  <DialogDescription>
                    Preço normal: €{item.originalPrice.toFixed(2)}. O total do pedido é recalculado.
                  </DialogDescription>
                </DialogHeader>
                <div className="space-y-2">
                  <Label htmlFor="item-price">Preço (€)</Label>
                  <Input
                    id="item-price"
                    type="number"
                    inputMode="decimal"
                    step="0.01"
                    min="0"
                    autoFocus
                    onFocus={e => e.target.select()}
                    value={priceInput}
                    onChange={e => setPriceInput(e.target.value)}
                    className="text-xl font-semibold"
                  />
                  {!priceIsValid && priceInput !== '' && (
                    <p className="text-xs text-red-600">Introduza um valor igual ou superior a 0.</p>
                  )}
                </div>
                <div className="grid grid-cols-4 gap-2">
                  {[10, 20, 50].map(pct => (
                    <Button
                      key={pct}
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setPriceInput((item.originalPrice * (1 - pct / 100)).toFixed(2))}
                    >
                      −{pct}%
                    </Button>
                  ))}
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setPriceInput(item.originalPrice.toFixed(2))}
                  >
                    Normal
                  </Button>
                </div>
                <DialogFooter className="gap-2">
                  <Button type="button" variant="outline" onClick={() => setPriceEditIndex(null)}>
                    Cancelar
                  </Button>
                  <Button type="submit" disabled={!priceIsValid}>
                    Aplicar
                  </Button>
                </DialogFooter>
              </form>
            );
          })()}
        </DialogContent>
      </Dialog>
    </div>
  );
});

OrderPanel.displayName = 'OrderPanel';
