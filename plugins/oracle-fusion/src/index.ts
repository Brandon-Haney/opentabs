import type { ConfigSchema, ToolDefinition } from '@opentabs-dev/plugin-sdk';
import { getPageGlobal, OpenTabsPlugin, waitUntil } from '@opentabs-dev/plugin-sdk';
import { INVENTORY_WORK_AREA_SETTING, INVENTORY_WORK_AREA_SETTING_LABEL } from './inventory.js';
import { PURCHASE_ORDERS_WORK_AREA_SETTING, PURCHASE_ORDERS_WORK_AREA_SETTING_LABEL } from './procurement.js';
import { PRODUCT_WORK_AREA_SETTING, PRODUCT_WORK_AREA_SETTING_LABEL } from './product-information.js';
import { KEEP_SESSION_ALIVE_SETTING, startSessionKeepAlive } from './session-keep-alive.js';
import { closeMovementRequest } from './tools/close-movement-request.js';
import { closeMovementRequestLines } from './tools/close-movement-request-lines.js';
import { closePoLines } from './tools/close-po-lines.js';
import { createInventoryAdjustment } from './tools/create-inventory-adjustment.js';
import { createSubinventoryTransfer } from './tools/create-subinventory-transfer.js';
import { findItemsByGtin } from './tools/find-items-by-gtin.js';
import { findRgnsForReturn } from './tools/find-rgns-for-return.js';
import { getInventoryAdjustmentOptions } from './tools/get-inventory-adjustment-options.js';
import { getItemGtins } from './tools/get-item-gtins.js';
import { getItemQuantities } from './tools/get-item-quantities.js';
import { getRgn } from './tools/get-rgn.js';
import { getRgnDashboard } from './tools/get-rgn-dashboard.js';
import { searchCompletedTransactions } from './tools/search-completed-transactions.js';
import { searchExpectedShipments } from './tools/search-expected-shipments.js';
import { searchMovementRequests } from './tools/search-movement-requests.js';
import { searchPendingTransactions } from './tools/search-pending-transactions.js';
import { searchPurchaseOrders } from './tools/search-purchase-orders.js';
import { searchReturnBank } from './tools/search-return-bank.js';
import { searchRgns } from './tools/search-rgns.js';
import { searchUnidentifiedCredits } from './tools/search-unidentified-credits.js';

/**
 * A classic Fusion page boots the ADF client only for a signed-in session — the sign-in
 * form is served by a separate identity host — so its presence marks a usable tab.
 */
const isSignedIn = (): boolean => getPageGlobal('AdfPage.PAGE') !== undefined;

class OracleFusionPlugin extends OpenTabsPlugin {
  readonly name = 'oracle-fusion';
  readonly description = 'OpenTabs plugin for Oracle Fusion Cloud Applications';
  override readonly displayName = 'Oracle Fusion';
  readonly urlPatterns = ['*://*.oraclecloud.com/fscmUI/*'];
  override readonly configSchema: ConfigSchema = {
    instanceUrl: {
      type: 'url' as const,
      label: 'Instance URL',
      description:
        'The URL of your Oracle Fusion instance if it uses a custom domain (e.g., https://erp.example.com). ' +
        'Leave empty for standard *.oraclecloud.com instances.',
      required: false,
      placeholder: 'https://erp.example.com',
    },
    [INVENTORY_WORK_AREA_SETTING]: {
      type: 'string' as const,
      label: INVENTORY_WORK_AREA_SETTING_LABEL,
      description:
        'Label of the home page tile that opens the Inventory Management work area. Set this when your ' +
        'organization has renamed the tile. Defaults to Inventory Management.',
      required: false,
      placeholder: 'Inventory Management',
    },
    [PURCHASE_ORDERS_WORK_AREA_SETTING]: {
      type: 'string' as const,
      label: PURCHASE_ORDERS_WORK_AREA_SETTING_LABEL,
      description:
        'Label of the home page tile that opens the Purchase Orders work area. Set this when your organization ' +
        'has renamed the tile. Defaults to Purchase Orders.',
      required: false,
      placeholder: 'Purchase Orders',
    },
    [PRODUCT_WORK_AREA_SETTING]: {
      type: 'string' as const,
      label: PRODUCT_WORK_AREA_SETTING_LABEL,
      description:
        'Label of the home page tile that opens the Product Information Management work area, where items and ' +
        'their GTINs are managed. Set this when your organization has renamed the tile. Defaults to Product ' +
        'Information Management.',
      required: false,
      placeholder: 'Product Information Management',
    },
    [KEEP_SESSION_ALIVE_SETTING]: {
      type: 'boolean' as const,
      label: 'Keep the session alive',
      description:
        'Extend the Fusion session from each open Fusion page shortly before it would time out, the way the page ' +
        'does when you click in it, so an idle page stays signed in. It cannot outlast the longest session your ' +
        'identity provider allows. Off by default.',
      required: false,
    },
  };
  readonly tools: ToolDefinition[] = [
    closeMovementRequest,
    closeMovementRequestLines,
    closePoLines,
    createInventoryAdjustment,
    createSubinventoryTransfer,
    findItemsByGtin,
    findRgnsForReturn,
    getInventoryAdjustmentOptions,
    getItemGtins,
    getItemQuantities,
    getRgn,
    getRgnDashboard,
    searchCompletedTransactions,
    searchExpectedShipments,
    searchMovementRequests,
    searchPendingTransactions,
    searchPurchaseOrders,
    searchReturnBank,
    searchRgns,
    searchUnidentifiedCredits,
  ];

  /**
   * Stops the keep-alive started in onActivate. An ES private field, because the
   * platform freezes the plugin object once the adapter has loaded: a frozen
   * object rejects writes to its properties, but not to its private fields.
   */
  #stopSessionKeepAlive: (() => void) | undefined;

  override onActivate(): void {
    this.#stopSessionKeepAlive = startSessionKeepAlive();
  }

  override onDeactivate(): void {
    this.#stopSessionKeepAlive?.();
    this.#stopSessionKeepAlive = undefined;
  }

  async isReady(): Promise<boolean> {
    if (isSignedIn()) return true;
    try {
      await waitUntil(isSignedIn, { interval: 500, timeout: 5000 });
      return true;
    } catch {
      return false;
    }
  }
}

export default new OracleFusionPlugin();
