/**
 * Sync Service
 * 
 * Orchestrates synchronization between local IndexedDB and remote Supabase.
 * Coordinates online/offline operations and manages sync state.
 * 
 * Requirements:
 * - 3.4: Automatic sync on connection restore
 * - 14.4: Queue offline changes for sync
 * - 14.5: Process sync queue on reconnection
 */

import { syncQueueService } from './sync-queue.service';
import { SyncQueueItem, SyncState } from '@/types';
import { pushQueueItem, SyncPushError } from './sync-push';

/**
 * Sync event types
 */
export enum SyncEventType {
  SYNC_STARTED = 'sync_started',
  SYNC_COMPLETED = 'sync_completed',
  SYNC_FAILED = 'sync_failed',
  SYNC_PROGRESS = 'sync_progress',
  STATE_CHANGED = 'state_changed'
}

/**
 * Sync event data
 */
export interface SyncEvent {
  type: SyncEventType;
  timestamp: Date;
  data?: any;
}

/**
 * Sync event listener
 */
export type SyncEventListener = (event: SyncEvent) => void;

/**
 * Custom error class for sync service failures
 */
export class SyncServiceError extends Error {
  constructor(
    message: string,
    public readonly code?: string
  ) {
    super(message);
    this.name = 'SyncServiceError';
  }
}

/**
 * Sync Service
 * 
 * Orchestrates synchronization between local and remote data stores.
 */
export class SyncService {
  private syncState: SyncState = SyncState.OFFLINE;
  private isSyncing: boolean = false;
  private listeners: Map<SyncEventType, Set<SyncEventListener>> = new Map();
  private autoSyncEnabled: boolean = true;

  constructor() {
    // Initialize event listener map
    Object.values(SyncEventType).forEach(type => {
      this.listeners.set(type, new Set());
    });

    // Monitor connection status
    this.initializeConnectionMonitoring();
  }

  /**
   * Initialize connection monitoring
   * 
   * Requirement 3.4: Auto-sync on connection restore
   */
  private initializeConnectionMonitoring(): void {
    // Listen for online event
    window.addEventListener('online', () => {
      this.handleConnectionRestored();
    });

    // Listen for offline event
    window.addEventListener('offline', () => {
      this.handleConnectionLost();
    });

    // Set initial state
    this.updateSyncState(navigator.onLine ? SyncState.ONLINE : SyncState.OFFLINE);
  }

  /**
   * Handle connection restored event
   * 
   * Requirement 3.4: Automatic sync on connection restore
   */
  private async handleConnectionRestored(): Promise<void> {
    if (import.meta.env.DEV) {
      console.log('Connection restored, initiating sync...');
    }

    this.updateSyncState(SyncState.ONLINE);

    // Auto-sync if enabled
    if (this.autoSyncEnabled) {
      await this.syncNow();
    }
  }

  /**
   * Handle connection lost event
   */
  private handleConnectionLost(): void {
    if (import.meta.env.DEV) {
      console.log('Connection lost');
    }

    this.updateSyncState(SyncState.OFFLINE);
  }

  /**
   * Update sync state and notify listeners
   */
  private updateSyncState(newState: SyncState): void {
    if (this.syncState !== newState) {
      this.syncState = newState;
      
      this.emitEvent({
        type: SyncEventType.STATE_CHANGED,
        timestamp: new Date(),
        data: { state: newState }
      });
    }
  }

  /**
   * Get current sync state
   */
  getSyncState(): SyncState {
    return this.syncState;
  }

  /**
   * Check if currently syncing
   */
  getIsSyncing(): boolean {
    return this.isSyncing;
  }

  /**
   * Sync all pending items in queue
   * 
   * Requirements 14.4, 14.5: Process sync queue
   * 
   * @returns Number of items successfully synced
   */
  async syncNow(): Promise<number> {
    // Prevent concurrent syncs
    if (this.isSyncing) {
      if (import.meta.env.DEV) {
        console.warn('Sync already in progress, skipping');
      }
      return 0;
    }

    // Check if online
    if (!navigator.onLine) {
      if (import.meta.env.DEV) {
        console.warn('Cannot sync while offline');
      }
      return 0;
    }

    try {
      this.isSyncing = true;
      this.updateSyncState(SyncState.SYNCING);

      this.emitEvent({
        type: SyncEventType.SYNC_STARTED,
        timestamp: new Date()
      });

      // Itens que ficaram a meio (a página fechou durante o envio) voltam a pendentes
      await syncQueueService.resetStuckSyncing();

      // Get all pending items
      const pendingItems = await syncQueueService.getPendingItems();
      
      // Get failed items that can be retried
      const failedItems = await syncQueueService.getFailedItems();
      const retryableItems = failedItems.filter(item => 
        syncQueueService.shouldRetry(item)
      );

      // Ordem cronológica: a sessão tem de chegar antes dos pedidos, os pedidos antes das alterações
      const allItems = [...pendingItems, ...retryableItems].sort(
        (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
      );

      if (allItems.length === 0) {
        if (import.meta.env.DEV) {
          console.log('No items to sync');
        }
        
        this.emitEvent({
          type: SyncEventType.SYNC_COMPLETED,
          timestamp: new Date(),
          data: { itemsSynced: 0 }
        });

        return 0;
      }

      if (import.meta.env.DEV) {
        console.log(`Syncing ${allItems.length} items...`);
      }

      let syncedCount = 0;

      // Process each item
      for (const item of allItems) {
        try {
          await this.syncItem(item);
          syncedCount++;

          this.emitEvent({
            type: SyncEventType.SYNC_PROGRESS,
            timestamp: new Date(),
            data: { 
              current: syncedCount, 
              total: allItems.length,
              itemId: item.id 
            }
          });
        } catch (error) {
          console.error(`Failed to sync item ${item.id}:`, error);
          // Sem rede ou sem sessão: não vale a pena continuar; tenta-se na próxima vez
          if (error instanceof SyncPushError && error.retryable) break;
        }
      }

      // Clean up synced items
      await syncQueueService.clearSyncedItems();

      this.emitEvent({
        type: SyncEventType.SYNC_COMPLETED,
        timestamp: new Date(),
        data: { itemsSynced: syncedCount }
      });

      if (import.meta.env.DEV) {
        console.log(`Sync completed: ${syncedCount}/${allItems.length} items synced`);
      }

      return syncedCount;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      
      console.error('Sync failed:', errorMessage);

      this.emitEvent({
        type: SyncEventType.SYNC_FAILED,
        timestamp: new Date(),
        data: { error: errorMessage }
      });

      throw new SyncServiceError(
        `Sync failed: ${errorMessage}`,
        'SYNC_FAILED'
      );
    } finally {
      this.isSyncing = false;
      this.updateSyncState(navigator.onLine ? SyncState.ONLINE : SyncState.OFFLINE);
    }
  }

  /**
   * Sync individual queue item
   *
   * @param item - Queue item to sync
   * @throws SyncPushError. `retryable` indica falha de rede/sessão: o item volta a pendente
   *         sem contar como tentativa falhada e a sincronização pára até haver ligação.
   */
  private async syncItem(item: SyncQueueItem): Promise<void> {
    try {
      await syncQueueService.markAsSyncing(item.id);
      await pushQueueItem(item);
      await syncQueueService.markAsSynced(item.id);
    } catch (error) {
      const retryable = error instanceof SyncPushError && error.retryable;
      if (retryable) {
        await syncQueueService.resetToPending(item.id);
      } else {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        await syncQueueService.markAsFailed(item.id, errorMessage);
      }
      throw error;
    }
  }


  /**
   * Envia já o que estiver na fila e espera (até `timeoutMs`). Se já houver uma sincronização a
   * decorrer, espera que termine e corre outra. Nunca falha: o que não chegar fica para depois.
   */
  async flush(timeoutMs = 8000): Promise<void> {
    if (!navigator.onLine) return;
    const deadline = Date.now() + timeoutMs;
    while (this.isSyncing && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (this.isSyncing) return;
    await Promise.race([
      this.syncNow().catch(() => 0),
      new Promise(resolve => setTimeout(resolve, Math.max(0, deadline - Date.now()))),
    ]);
  }
  private autoSyncTimer: ReturnType<typeof setInterval> | undefined;

  /** Pede uma sincronização sem esperar pelo resultado (ignora se offline ou já a sincronizar). */
  requestSync(): void {
    if (!navigator.onLine || this.isSyncing || !this.autoSyncEnabled) return;
    this.syncNow().catch(err => console.warn('Sync request failed:', err));
  }

  /**
   * Sincroniza ao arrancar, quando a ligação volta, quando a app volta a ficar visível
   * e de 20 em 20 segundos enquanto houver ligação.
   */
  startAutoSync(): void {
    if (this.autoSyncTimer) return;
    this.requestSync();
    this.autoSyncTimer = setInterval(() => this.requestSync(), 20000);
    window.addEventListener('online', () => this.requestSync());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.requestSync();
    });
  }
  /**
   * Enable or disable auto-sync
   */
  setAutoSyncEnabled(enabled: boolean): void {
    this.autoSyncEnabled = enabled;
    
    if (import.meta.env.DEV) {
      console.log(`Auto-sync ${enabled ? 'enabled' : 'disabled'}`);
    }
  }

  /**
   * Check if auto-sync is enabled
   */
  isAutoSyncEnabled(): boolean {
    return this.autoSyncEnabled;
  }

  /**
   * Add event listener
   */
  addEventListener(type: SyncEventType, listener: SyncEventListener): void {
    const listeners = this.listeners.get(type);
    if (listeners) {
      listeners.add(listener);
    }
  }

  /**
   * Remove event listener
   */
  removeEventListener(type: SyncEventType, listener: SyncEventListener): void {
    const listeners = this.listeners.get(type);
    if (listeners) {
      listeners.delete(listener);
    }
  }

  /**
   * Emit event to all listeners
   */
  private emitEvent(event: SyncEvent): void {
    const listeners = this.listeners.get(event.type);
    if (listeners) {
      listeners.forEach(listener => {
        try {
          listener(event);
        } catch (error) {
          console.error('Error in sync event listener:', error);
        }
      });
    }
  }

  /**
   * Get sync queue statistics
   */
  async getQueueStats() {
    return await syncQueueService.getQueueStats();
  }
}

/**
 * Global sync service instance
 */
export const syncService = new SyncService();

export default syncService;
