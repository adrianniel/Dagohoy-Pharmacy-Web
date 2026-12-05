import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { CashierIcon } from '../cashier/CashierIcon';
import { ProductPicker } from '../ScanInput';
import { ExpiryInput, UNFINISHED_EXPIRY, UNFINISHED_EXPIRY_MESSAGE } from '../ExpiryInput';
import { getInventory, UNITS } from '../../data/inventoryStore';
import type { InventoryProduct } from '../../data/inventoryStore';
import {
  InventoryBatch,
  initialBatches,
  loadBatches,
  loadMovements,
  receivedNote,
} from '../../data/operationsStore';
import { syncAfterStockChange } from '../../data/serverSync';
import {
  adjustStock,
  fillLotDetails,
  getSupplierPaymentDefaults,
  receiveStock,
  updateProduct,
  type PaymentKind,
} from '../../services/storeApi';
import {
  PieceSaleFields,
  pieceSettingChanged,
  pieceSettingOf,
  readPieceSetting,
  type PieceSetting,
} from './PieceSaleFields';
import { useToast } from '../toast';
import { cleanBatch } from '../../data/batchCode';
import { lastLotCost } from '../../data/lotCost';
import { RestockOrder } from './RestockOrder';
import { ReturnStock } from './ReturnStock';

type PanelKey =
  | 'products'
  | 'health'
  | 'receive'
  | 'details'
  | 'expiry'
  | 'batches'
  | 'order'
  | 'return'
  | 'adjustments';

/** A delivery just saved, for the "Delivery received" popup. */
type Received = { product: string; units: string; notes: string[] };

/** Box → Boxes, Sachet → Sachets. */
const plural = (word: string) => (/(x|s|ch|sh)$/i.test(word) ? `${word}es` : `${word}s`);

/** Stock of a barcoded product received without its batch number (TBD- or NO-BATCH). */
const needsDetails = (batch: InventoryBatch) =>
  batch.stock > 0 &&
  batch.barcode !== '' &&
  !batch.barcode.startsWith('NB-') &&
  (batch.lot === 'NO-BATCH' || batch.lot.startsWith('TBD-'));

type StockControlCenterProps = {
  products: InventoryProduct[];
  /** Opens Receive stock with this product picked (from "already on the list" in New product). */
  receiveRequest?: { barcode: string; at: number } | null;
  threshold: number;
  restockCount: number;
  /** Called after a delivery, return or adjustment changes stock, so the product list reloads. */
  onStockChanged?: () => void;
  /** The product list: shown inside the card when the Product list tab is open. */
  children?: ReactNode;
};

/** Lots that expire within this many days are "sell first". */
const EXPIRY_SOON_DAYS = 30;
/** Lots inside this window are listed on the expiry check so they can be watched. */
const EXPIRY_WATCH_DAYS = 90;

const SUPPLIER_KEY = 'dagohoy_demo_suppliers';
const DEFAULT_SUPPLIERS: string[] = [];

function daysUntil(date: string) {
  return Math.ceil(
    (new Date(`${date}T00:00:00`).getTime() - new Date(new Date().toDateString()).getTime()) /
      86400000,
  );
}

// A batch may have no expiry: formatting an empty date would throw and blank the page.
const shortDate = (date: string) =>
  date
    ? new Intl.DateTimeFormat('en-PH', { dateStyle: 'medium' }).format(new Date(`${date}T12:00:00`))
    : 'No expiry';

const shortDateTime = (iso: string) =>
  new Intl.DateTimeFormat('en-PH', { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(iso),
  );

const isToday = (iso: string) => new Date(iso).toDateString() === new Date().toDateString();

/** Plain-language time left on a lot: "Expired 3 days ago", "Today", "12 days". */
function daysLeftLabel(days: number) {
  if (days < 0) return `Expired ${Math.abs(days)} day${days === -1 ? '' : 's'} ago`;
  if (days === 0) return 'Expires today';
  return `${days} day${days === 1 ? '' : 's'}`;
}

function lotState(days: number): 'expired' | 'soon' | 'watch' | 'ok' {
  if (days < 0) return 'expired';
  if (days <= EXPIRY_SOON_DAYS) return 'soon';
  if (days <= EXPIRY_WATCH_DAYS) return 'watch';
  return 'ok';
}

const LOT_LABEL = {
  expired: 'Expired',
  soon: 'Sell first',
  watch: 'Watch',
  ok: 'Good',
} as const;

const LOT_TONE = { expired: 'out', soon: 'low', watch: 'watch', ok: 'ok' } as const;

function loadSupplierNames(): string[] {
  try {
    const stored = JSON.parse(localStorage.getItem(SUPPLIER_KEY) ?? 'null') as Array<{
      name?: string;
      status?: string;
    }> | null;
    // Archived suppliers are not offered for new deliveries.
    const names = (stored ?? [])
      .filter((supplier) => supplier.status !== 'Inactive')
      .map((supplier) => supplier.name?.trim())
      .filter(Boolean);
    return names.length ? (names as string[]) : DEFAULT_SUPPLIERS;
  } catch {
    return DEFAULT_SUPPLIERS;
  }
}

export function StockControlCenter({
  products,
  receiveRequest,
  threshold,
  restockCount,
  onStockChanged,
  children,
}: StockControlCenterProps) {
  const [active, setActive] = useState<PanelKey>('products');
  const [receiveBarcode, setReceiveBarcode] = useState('');
  /** Receive stock opens as a popup form, on its own over the page. */
  const [receiveOpen, setReceiveOpen] = useState(false);
  useEffect(() => {
    if (active === 'receive') setReceiveOpen(true);
  }, [active]);
  useEffect(() => {
    if (!receiveRequest) return;
    setReceiveBarcode(receiveRequest.barcode);
    setActive('receive');
    setReceiveOpen(true);
    window.requestAnimationFrame(() =>
      document.getElementById('stock-index-panel')?.scrollIntoView({ behavior: 'smooth' }),
    );
  }, [receiveRequest]);
  /** Bumped after stock is saved so the counts and lists reload. */
  const [revision, setRevision] = useState(0);
  /** A lot picked from Expiry check or Return stocks, pre-filled in the return form. */
  const [returnLot, setReturnLot] = useState('');
  const { showSuccess } = useToast();

  const handleStockSaved = () => {
    setRevision((count) => count + 1);
    onStockChanged?.();
  };

  const openReturnFor = (batchId: string) => {
    setReturnLot(batchId);
    setActive('return');
  };

  const healthy = products.filter((product) => product.stock >= threshold).length;
  const low = products.filter((product) => product.stock > 0 && product.stock < threshold).length;
  const out = products.filter((product) => product.stock <= 0).length;
  const total = products.length || 1;
  const share = (count: number) => `${Math.round((count / total) * 100)}%`;
  const restockProducts = products
    .filter((product) => product.stock < threshold)
    .sort((a, b) => a.stock - b.stock);

  // Read on every change so each tab can show its live count, not only the open one.
  const data = useMemo(() => {
    const allBatches: InventoryBatch[] = loadBatches(initialBatches);
    const movements = loadMovements();
    const lots = allBatches
      .filter((batch) => batch.stock > 0)
      .map((batch) => ({ ...batch, days: daysUntil(batch.expiry) }))
      .sort((a, b) => a.expiry.localeCompare(b.expiry));
    const expired = lots.filter((lot) => lot.days < 0);
    const soon = lots.filter((lot) => lot.days >= 0 && lot.days <= EXPIRY_SOON_DAYS);
    const watch = lots.filter(
      (lot) => lot.days > EXPIRY_SOON_DAYS && lot.days <= EXPIRY_WATCH_DAYS,
    );
    // When a product has more than one good lot, the earliest-expiring one is sold first.
    const goodLots = new Map<string, number>();
    for (const lot of lots) {
      if (lot.days >= 0) goodLots.set(lot.barcode, (goodLots.get(lot.barcode) ?? 0) + 1);
    }
    const sellFirst = new Set<string>();
    const seen = new Set<string>();
    for (const lot of lots) {
      if (lot.days >= 0 && (goodLots.get(lot.barcode) ?? 0) > 1 && !seen.has(lot.barcode)) {
        seen.add(lot.barcode);
        sellFirst.add(lot.id);
      }
    }
    const received = movements.filter((movement) => movement.kind === 'Received');
    const returns = movements.filter((movement) => movement.kind === 'Return');
    const adjustments = movements.filter(
      (movement) =>
        movement.kind === 'Adjustment' ||
        movement.kind === 'Damaged' ||
        movement.kind === 'Customer return',
    );
    return {
      allBatches,
      needsDetails: allBatches.filter(needsDetails),
      lots,
      expired,
      soon,
      watch,
      sellFirst,
      received,
      receivedToday: received.filter((movement) => isToday(movement.date)),
      returns,
      adjustments,
      adjustmentsToday: adjustments.filter((movement) => isToday(movement.date)),
    };
    // products is a dependency so the lists refresh after the product list changes stock.
  }, [revision, products]);

  const tiles: Array<{
    key: PanelKey;
    icon: Parameters<typeof CashierIcon>[0]['name'];
    title: string;
    count: number;
    hint: string;
    /** Highlight the count when it is above zero: something needs doing. */
    alert?: boolean;
    about: string;
  }> = [
    {
      key: 'products',
      icon: 'products',
      title: 'Product list',
      count: products.length,
      hint: 'Search, add and edit',
      about: 'Every product on the shelf. Search, add a product, or edit its price and stock.',
    },
    {
      key: 'health',
      icon: 'reports',
      title: 'Stock health',
      count: low + out,
      hint: low + out > 0 ? 'Need attention' : 'All healthy',
      alert: low + out > 0,
      about: `Which products are low or already out. The reorder point is ${threshold} units.`,
    },
    {
      key: 'receive',
      icon: 'purchases',
      title: 'Receive stock',
      count: data.receivedToday.length,
      hint: 'Deliveries today',
      about:
        'Record a supplier delivery. Each delivery adds units to the shelf and saves its batch number and expiry date.',
    },
    {
      key: 'details',
      icon: 'batches',
      title: 'Needs details',
      count: data.needsDetails.length,
      hint: 'Batch number to fill in',
      alert: data.needsDetails.length > 0,
      about:
        'Stock received without its batch number. When you have time, copy the batch number and expiry date from the box.',
    },
    {
      key: 'expiry',
      icon: 'batches',
      title: 'Expiry check',
      count: data.expired.length + data.soon.length,
      hint: `Expired or due in ${EXPIRY_SOON_DAYS} days`,
      alert: data.expired.length + data.soon.length > 0,
      about: `Batches that are expired or expire within ${EXPIRY_WATCH_DAYS} days, soonest first. Sell the near ones first and return the expired ones.`,
    },
    {
      key: 'batches',
      icon: 'inventory',
      title: 'Stock batches',
      count: data.lots.length,
      hint: 'Batches on the shelf',
      about:
        'Every batch that still has units, grouped by product. Sell the batch marked "Sell first" before the others.',
    },
    {
      key: 'order',
      icon: 'suppliers',
      title: 'Order for restock',
      count: restockCount,
      hint: 'Below reorder point',
      alert: restockCount > 0,
      about:
        'Tick the low-stock products to order, set how many, then save the order list as a PDF.',
    },
    {
      key: 'return',
      icon: 'return',
      title: 'Return stocks',
      count: data.expired.length,
      hint: 'Expired batches to return',
      alert: data.expired.length > 0,
      about: 'Send expired, damaged or wrong items back to the supplier and keep the return slip.',
    },
    {
      key: 'adjustments',
      icon: 'adjustments',
      title: 'Adjustments',
      count: data.adjustmentsToday.length,
      hint: 'Corrected today',
      about:
        'Take out broken or missing units, or fix the count after a stock take, so the records match the shelf.',
    },
  ];

  const activeTile = tiles.find((tile) => tile.key === active);
  const productByBarcode = new Map(products.map((product) => [product.barcode, product]));

  return (
    <>
      <section className="stock-index" aria-labelledby="stock-index-title">
        <div className="stock-index__head">
          <div>
            <h3 id="stock-index-title">Stock control center</h3>
            <p>Pick a task. Its tools open in the card below.</p>
          </div>
          {restockCount > 0 && (
            <button className="stock-index__count" type="button" onClick={() => setActive('order')}>
              {restockCount} to restock
            </button>
          )}
        </div>

        <div className="stock-index__grid" role="tablist" aria-label="Stock tasks">
          {tiles.map((tile) => (
            <button
              key={tile.key}
              id={`stock-tab-${tile.key}`}
              className={`stock-index__tile${active === tile.key ? ' is-active' : ''}${
                tile.alert ? ' has-alert' : ''
              }`}
              data-task={tile.key}
              type="button"
              role="tab"
              aria-selected={active === tile.key}
              aria-controls="stock-index-panel"
              onClick={() => {
                setActive(tile.key);
                // On a phone the card opens below the tiles, out of sight: bring it up.
                if (window.matchMedia('(max-width: 640px)').matches) {
                  window.requestAnimationFrame(() =>
                    document
                      .getElementById('stock-index-panel')
                      ?.scrollIntoView({ behavior: 'smooth', block: 'start' }),
                  );
                }
              }}
            >
              <b
                className="stock-index__figure"
                aria-label={`${tile.count} ${tile.hint.toLowerCase()}`}
              >
                {tile.count}
              </b>
              <span className="stock-index__icon" aria-hidden="true">
                <CashierIcon name={tile.icon} />
              </span>
              <strong>{tile.title}</strong>
              <small>{tile.hint}</small>
            </button>
          ))}
        </div>
      </section>

      <section
        id="stock-index-panel"
        className="stock-index__panel"
        role="tabpanel"
        aria-labelledby={`stock-tab-${active}`}
        key={active}
      >
        <div className="stock-index__panel-head">
          <h4>{activeTile?.title}</h4>
          <p>{activeTile?.about}</p>
        </div>

        {active === 'products' && <div className="stock-index__products">{children}</div>}

        {active === 'health' && (
          <>
            <div className="stock-index__health">
              <div className="stock-index__stat stock-index__stat--ok">
                <span>Healthy</span>
                <strong>{healthy}</strong>
                <div className="stock-index__bar">
                  <i style={{ width: share(healthy) }} />
                </div>
              </div>
              <div className="stock-index__stat stock-index__stat--low">
                <span>Low stock</span>
                <strong>{low}</strong>
                <div className="stock-index__bar">
                  <i style={{ width: share(low) }} />
                </div>
              </div>
              <div className="stock-index__stat stock-index__stat--out">
                <span>Out of stock</span>
                <strong>{out}</strong>
                <div className="stock-index__bar">
                  <i style={{ width: share(out) }} />
                </div>
              </div>
            </div>
            {restockProducts.length === 0 ? (
              <p className="stock-index__empty">
                Every product is at or above the reorder point of {threshold} units.
              </p>
            ) : (
              <>
                <h5 className="stock-index__subhead">Needs attention</h5>
                <table className="stock-index__table">
                  <thead>
                    <tr>
                      <th>Product</th>
                      <th>On hand</th>
                      <th>Status</th>
                      <th>Short by</th>
                    </tr>
                  </thead>
                  <tbody>
                    {restockProducts.map((product) => (
                      <tr key={product.barcode}>
                        <td>
                          <strong>{product.product}</strong>
                          <small className="stock-index__sub">{product.detail}</small>
                        </td>
                        <td>
                          {product.stock} {product.unit.toLowerCase()}
                          {product.stock === 1 ? '' : 's'}
                        </td>
                        <td>
                          <span
                            className={`stock-index__status stock-index__status--${
                              product.stock <= 0 ? 'out' : 'low'
                            }`}
                          >
                            {product.stock <= 0 ? 'Out of stock' : 'Low stock'}
                          </span>
                        </td>
                        <td>{threshold - product.stock} to reorder point</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <div className="stock-index__actions">
                  <button
                    className="stock-index__action"
                    type="button"
                    onClick={() => setActive('order')}
                  >
                    See restock order
                  </button>
                </div>
              </>
            )}
          </>
        )}

        {active === 'receive' && (
          <>
            <button
              className="stock-index__action receive-open"
              type="button"
              onClick={() => setReceiveOpen(true)}
            >
              + Receive a delivery
            </button>
            <h5 className="stock-index__subhead">Recent deliveries</h5>
            {data.received.length === 0 ? (
              <p className="stock-index__empty">
                No deliveries recorded yet. Tap Receive a delivery when a supplier delivery arrives.
              </p>
            ) : (
              <table className="stock-index__table">
                <thead>
                  <tr>
                    <th>Received</th>
                    <th>Product</th>
                    <th>Units</th>
                    <th>Details</th>
                    <th>Cost/unit</th>
                    <th>Total cost</th>
                    <th>Delivery receipt no.</th>
                    <th>By</th>
                  </tr>
                </thead>
                <tbody>
                  {data.received.slice(0, 8).map((movement) => (
                    <tr key={movement.id}>
                      <td className="stock-index__mono">{shortDateTime(movement.date)}</td>
                      <td>
                        <strong>{movement.product}</strong>
                      </td>
                      <td className="movement-positive">+{movement.change}</td>
                      <td>{movement.reason}</td>
                      <td>{movement.unitCost !== undefined ? peso(movement.unitCost) : '—'}</td>
                      <td>
                        {movement.unitCost !== undefined
                          ? peso(movement.unitCost * movement.change)
                          : '—'}
                      </td>
                      <td className="stock-index__mono">{movement.reference}</td>
                      <td>{movement.staff}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}

        {active === 'details' && (
          <NeedsDetails batches={data.needsDetails} onSaved={handleStockSaved} />
        )}

        {active === 'expiry' && (
          <>
            <div className="stock-index__chips">
              <span className={data.expired.length ? 'is-out' : undefined}>
                Expired <b>{data.expired.length}</b>
              </span>
              <span className={data.soon.length ? 'is-low' : undefined}>
                Within {EXPIRY_SOON_DAYS} days <b>{data.soon.length}</b>
              </span>
              <span>
                {EXPIRY_SOON_DAYS + 1}–{EXPIRY_WATCH_DAYS} days <b>{data.watch.length}</b>
              </span>
            </div>
            {data.expired.length + data.soon.length + data.watch.length === 0 ? (
              <p className="stock-index__empty">
                No batch expires in the next {EXPIRY_WATCH_DAYS} days.
              </p>
            ) : (
              <table className="stock-index__table">
                <thead>
                  <tr>
                    <th>Product</th>
                    <th>Batch</th>
                    <th>Expiry</th>
                    <th>Time left</th>
                    <th>Units</th>
                    <th>What to do</th>
                  </tr>
                </thead>
                <tbody>
                  {[...data.expired, ...data.soon, ...data.watch].map((lot) => {
                    const state = lotState(lot.days);
                    return (
                      <tr key={lot.id}>
                        <td>
                          <strong>{lot.product}</strong>
                        </td>
                        <td className="stock-index__mono">
                          {lot.lot}
                          <small>{receivedNote(lot).replace(' · ', ' ')}</small>
                        </td>
                        <td>{shortDate(lot.expiry)}</td>
                        <td>
                          <span
                            className={`stock-index__status stock-index__status--${LOT_TONE[state]}`}
                          >
                            {daysLeftLabel(lot.days)}
                          </span>
                        </td>
                        <td>{lot.stock}</td>
                        <td>
                          {state === 'expired' ? (
                            <button
                              className="stock-index__link"
                              type="button"
                              onClick={() => openReturnFor(lot.id)}
                            >
                              Return to supplier
                            </button>
                          ) : state === 'soon' ? (
                            'Sell this batch first'
                          ) : (
                            'Keep an eye on it'
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </>
        )}

        {active === 'batches' && (
          <>
            <div className="stock-index__chips">
              <span>
                Batches on the shelf <b>{data.lots.length}</b>
              </span>
              <span>
                Units in these lots <b>{data.lots.reduce((sum, lot) => sum + lot.stock, 0)}</b>
              </span>
              <span>
                Products with lots <b>{new Set(data.lots.map((lot) => lot.barcode)).size}</b>
              </span>
              <span>
                Stock value at cost{' '}
                <b>
                  {peso(data.lots.reduce((sum, lot) => sum + lot.stock * (lot.unitCost ?? 0), 0))}
                </b>
              </span>
            </div>
            {data.lots.length === 0 ? (
              <p className="stock-index__empty">
                No batches on the shelf yet. Batches are added when you receive a delivery.
              </p>
            ) : (
              <table className="stock-index__table">
                <thead>
                  <tr>
                    <th>Batch</th>
                    <th>Product</th>
                    <th>Expiry</th>
                    <th>Units</th>
                    <th>Cost/unit</th>
                    <th>Stock value</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {[...data.lots]
                    .sort(
                      (a, b) =>
                        a.product.localeCompare(b.product) || a.expiry.localeCompare(b.expiry),
                    )
                    .map((lot) => {
                      const state = lotState(lot.days);
                      return (
                        <tr key={lot.id}>
                          <td className="stock-index__mono">
                            <strong>{lot.lot}</strong>
                            <small>{receivedNote(lot).replace(' · ', ' ')}</small>
                          </td>
                          <td>
                            <strong>{lot.product}</strong>
                            {productByBarcode.get(lot.barcode) && (
                              <small className="stock-index__sub">
                                {productByBarcode.get(lot.barcode)?.detail}
                              </small>
                            )}
                          </td>
                          <td>{shortDate(lot.expiry)}</td>
                          <td>{lot.stock}</td>
                          <td>{lot.unitCost !== undefined ? peso(lot.unitCost) : '—'}</td>
                          <td>
                            {lot.unitCost !== undefined ? peso(lot.unitCost * lot.stock) : '—'}
                          </td>
                          <td>
                            <span
                              className={`stock-index__status stock-index__status--${LOT_TONE[state]}`}
                            >
                              {LOT_LABEL[state]}
                            </span>
                            {data.sellFirst.has(lot.id) && state !== 'soon' && (
                              <span className="stock-index__tag">Sell first</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            )}
          </>
        )}

        {active === 'order' && (
          <RestockOrder
            products={restockProducts}
            threshold={threshold}
            batches={data.allBatches}
          />
        )}

        {active === 'return' && (
          <ReturnStock
            key={`return-${returnLot}-${revision}`}
            batches={data.allBatches}
            returns={data.returns}
            initialBatchId={returnLot}
            onSaved={() => {
              setReturnLot('');
              handleStockSaved();
            }}
          />
        )}

        {active === 'adjustments' && (
          <>
            <StockWriteOffForm
              mode="adjustment"
              batches={data.allBatches}
              onSaved={handleStockSaved}
            />
            <h5 className="stock-index__subhead">Recent adjustments</h5>
            {data.adjustments.length === 0 ? (
              <p className="stock-index__empty">No adjustments recorded yet.</p>
            ) : (
              <table className="stock-index__table">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Product</th>
                    <th>Type</th>
                    <th>Change</th>
                    <th>Reason</th>
                    <th>By</th>
                  </tr>
                </thead>
                <tbody>
                  {data.adjustments.slice(0, 8).map((movement) => (
                    <tr key={movement.id}>
                      <td className="stock-index__mono">{shortDateTime(movement.date)}</td>
                      <td>
                        <strong>{movement.product}</strong>
                      </td>
                      <td>{movement.kind === 'Adjustment' ? 'Count correction' : movement.kind}</td>
                      <td
                        className={movement.change > 0 ? 'movement-positive' : 'movement-negative'}
                      >
                        {movement.change > 0 ? '+' : ''}
                        {movement.change}
                      </td>
                      <td>{movement.reason}</td>
                      <td>{movement.staff}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </section>
      {receiveOpen && (
        <div
          className="pos-modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setReceiveOpen(false);
          }}
        >
          <div
            className="pos-payment-modal inventory-form receive-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="receive-modal-title"
          >
            <button
              className="pos-modal-close"
              type="button"
              onClick={() => setReceiveOpen(false)}
              aria-label="Close Receive stock"
            >
              ×
            </button>
            <p className="eyebrow">Products &amp; Stock</p>
            <h2 id="receive-modal-title">Receive a delivery</h2>
            <ReceiveForm
              key={`receive-${receiveBarcode}`}
              batches={data.allBatches}
              products={products}
              initialBarcode={receiveBarcode}
              onSaved={(done) => {
                setReceiveBarcode('');
                setReceiveOpen(false);
                handleStockSaved();
                showSuccess({
                  title: 'Delivery received',
                  message: (
                    <>
                      <b>{done.units}</b> of <b>{done.product}</b> added to the shelf.
                    </>
                  ),
                  notes: done.notes,
                });
              }}
            />
          </div>
        </div>
      )}
    </>
  );
}

/** "₱5.50" → 5.5 */
const priceValue = (price: string | undefined) => Number((price ?? '').replace(/[₱,]/g, '')) || 0;

const peso = (amount: number) =>
  new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP' }).format(amount);

/**
 * Needs details: stock received without its batch number. Fill in copies the batch number and
 * expiry from the box; the server keeps the ledger as it is.
 */
function NeedsDetails({ batches, onSaved }: { batches: InventoryBatch[]; onSaved: () => void }) {
  const { showToast, showSuccess } = useToast();
  const [open, setOpen] = useState<InventoryBatch | null>(null);
  const [lot, setLot] = useState('');
  const [expiry, setExpiry] = useState('');
  const [saving, setSaving] = useState(false);

  function start(batch: InventoryBatch) {
    setOpen(batch);
    setLot('');
    setExpiry(batch.expiry);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!open || saving) return;
    const code = lot.trim().toUpperCase();
    if (!code) {
      showToast('Enter the batch number printed on the box.', 'error');
      return;
    }
    if (expiry === UNFINISHED_EXPIRY) {
      showToast(UNFINISHED_EXPIRY_MESSAGE, 'error');
      return;
    }
    setSaving(true);
    try {
      await fillLotDetails(Number(open.id), { lot: code, expiry: expiry || undefined });
      await syncAfterStockChange();
    } catch (caught) {
      showToast(caught instanceof Error ? caught.message : 'Could not save the details.', 'error');
      return;
    } finally {
      setSaving(false);
    }
    showSuccess({ title: 'Batch details saved', message: `${open.product}: batch ${code}.` });
    setOpen(null);
    onSaved();
  }

  if (!batches.length) {
    return (
      <p className="stock-index__empty">
        Every delivery has its batch number. Stock received without one shows here.
      </p>
    );
  }

  return (
    <>
      {open && (
        <form className="stock-index__form" onSubmit={save}>
          <p className="stock-index__form-title">
            <b>{open.product}</b> · {open.stock} on hand
            {open.receivedAt ? ` · received ${shortDateTime(open.receivedAt)}` : ''}
          </p>
          <div className="stock-index__form-grid">
            <label>
              Batch number
              <input
                value={lot}
                onChange={(event) => setLot(cleanBatch(event.target.value))}
                placeholder="e.g. BGC-250114"
                title="Letters, numbers and - only"
                autoFocus
              />
            </label>
            <label>
              Expiry date (optional)
              <ExpiryInput value={expiry} onChange={setExpiry} />
            </label>
          </div>
          <div className="stock-index__actions">
            <button className="stock-index__action" type="submit" disabled={saving}>
              {saving ? 'Saving…' : 'Save details'}
            </button>
            <button className="cashier-view-button" type="button" onClick={() => setOpen(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}
      <table className="stock-index__table">
        <thead>
          <tr>
            <th>Product</th>
            <th>On hand</th>
            <th>Received</th>
            <th>Expiry</th>
            <th>Fill in</th>
          </tr>
        </thead>
        <tbody>
          {batches.map((batch) => (
            <tr key={batch.id}>
              <td>
                <strong>{batch.product}</strong>
              </td>
              <td>{batch.stock}</td>
              <td>{batch.receivedAt ? shortDateTime(batch.receivedAt) : '—'}</td>
              <td>{batch.expiry ? shortDate(batch.expiry) : 'Not set'}</td>
              <td>
                <button
                  className="cashier-primary-action"
                  type="button"
                  onClick={() => start(batch)}
                >
                  Fill in
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

/**
 * Records a supplier delivery: adds the units to the product, saves the lot with its expiry
 * date and its cost per unit (adding to the same lot if it is already on the shelf), and
 * writes a Received movement. The supplier price changes from delivery to delivery, so the
 * cost is entered each time; the selling price can be updated in the same step.
 */
function ReceiveForm({
  batches,
  products,
  initialBarcode = '',
  onSaved,
}: {
  batches: InventoryBatch[];
  products: InventoryProduct[];
  /** A product picked before the form opens. */
  initialBarcode?: string;
  onSaved: (received: Received) => void;
}) {
  const { showToast } = useToast();
  const suppliers = useMemo(loadSupplierNames, []);
  const [barcode, setBarcode] = useState(initialBarcode);
  const [supplier, setSupplier] = useState(suppliers[0] ?? '');
  const [quantity, setQuantity] = useState('');
  const [cost, setCost] = useState('');
  const [selling, setSelling] = useState('');

  const [lot, setLot] = useState('');
  const [expiry, setExpiry] = useState('');
  const [reference, setReference] = useState('');
  /** How this delivery is paid; filled in from the way this supplier was paid last time. */
  const [payKind, setPayKind] = useState<PaymentKind>('cash');
  const [termDays, setTermDays] = useState('30');
  const [payDefaults, setPayDefaults] = useState<
    Map<string, { kind: PaymentKind; termDays: number | null }>
  >(new Map());
  useEffect(() => {
    getSupplierPaymentDefaults()
      .then((rows) => {
        const map = new Map(rows.map((row) => [row.supplier.toLowerCase(), row]));
        setPayDefaults(map);
        const first = map.get(supplier.trim().toLowerCase());
        if (first) {
          setPayKind(first.kind);
          if (first.termDays) setTermDays(String(first.termDays));
        }
      })
      .catch(() => {});
    // Read once when the form opens; the supplier field then picks from it.
  }, []);
  function changeSupplier(next: string) {
    setSupplier(next);
    const known = payDefaults.get(next.trim().toLowerCase());
    if (known) {
      setPayKind(known.kind);
      if (known.termDays) setTermDays(String(known.termDays));
    }
  }
  const termValue = Number(termDays);
  const dueText =
    payKind === 'terms' && Number.isInteger(termValue) && termValue >= 1 && termValue <= 365
      ? new Date(Date.now() + termValue * 86_400_000).toLocaleDateString('en-PH', {
          month: 'short',
          day: 'numeric',
          year: 'numeric',
        })
      : null;
  const picked = products.find((item) => item.barcode === barcode);
  const [pieces, setPieces] = useState<PieceSetting>(() => pieceSettingOf(picked));
  /** "Sold per": what one unit is; changing it renames the unit, the count stays. */
  const [unit, setUnit] = useState(picked?.unit ?? 'Tablet');
  const unitName = unit.toLowerCase();

  const expiryDays = expiry && expiry !== UNFINISHED_EXPIRY ? daysUntil(expiry) : null;
  const currentPrice = priceValue(products.find((item) => item.barcode === barcode)?.price);
  const costValue = Number(cost);
  const sellingValue = Number(selling);
  const qtyValue = Number(quantity);
  const hasCost = cost.trim() !== '' && Number.isFinite(costValue) && costValue > 0;
  const hasSelling = selling.trim() !== '' && Number.isFinite(sellingValue) && sellingValue > 0;
  const profit = hasCost && hasSelling ? sellingValue - costValue : null;
  const markup = profit !== null && costValue > 0 ? (profit / costValue) * 100 : null;
  const previousCost = lastLotCost(batches, barcode);
  const costChanged =
    hasCost &&
    previousCost !== undefined &&
    previousCost > 0 &&
    Math.abs(costValue - previousCost) / previousCost > 0.1;

  function pickProduct(next: string) {
    setBarcode(next);
    const found = products.find((item) => item.barcode === next);
    const value = priceValue(found?.price);
    setSelling(value ? value.toFixed(2) : '');
    setPieces(pieceSettingOf(found));
    if (found) setUnit(found.unit);
  }

  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const qty = Number(quantity);
    const product = getInventory().find((item) => item.barcode === barcode);
    if (!product?.id) {
      showToast('Pick the product that arrived.', 'error');
      return;
    }
    if (!Number.isInteger(qty) || qty <= 0) {
      showToast('Enter how many units arrived, as a whole number.', 'error');
      return;
    }
    // Only the product and the units are needed. Blank (or ₱0) cost and price are set later on
    // the product (Needs cost / Needs price); a blank batch is filled in under Needs details.
    if (cost.trim() !== '' && !Number.isFinite(costValue)) {
      showToast('Type the cost as a number, like 8.75, or leave it blank.', 'error');
      return;
    }
    if (selling.trim() !== '' && !Number.isFinite(sellingValue)) {
      showToast('Type the selling price as a number, like 12.50, or leave it blank.', 'error');
      return;
    }
    if (expiry === UNFINISHED_EXPIRY) {
      showToast(UNFINISHED_EXPIRY_MESSAGE, 'error');
      return;
    }
    if (expiry && daysUntil(expiry) < 0) {
      showToast('That expiry date has passed. Check the box, or leave it blank.', 'error');
      return;
    }
    if (payKind !== 'cash' && !hasCost) {
      showToast('Type the cost per unit: the amount to pay the supplier comes from it.', 'error');
      return;
    }
    if (payKind !== 'cash' && !supplier.trim()) {
      showToast('Type the supplier: what is owed is kept per supplier.', 'error');
      return;
    }
    if (payKind === 'terms' && !dueText) {
      showToast('Type how many days to pay, from 1 to 365.', 'error');
      return;
    }
    const unitCost = hasCost ? Math.round(costValue * 100) / 100 : undefined;
    const newPrice = Math.round(sellingValue * 100) / 100;
    const priceChanged = hasSelling && Math.abs(newPrice - priceValue(product.price)) >= 0.005;
    const lotCode = lot.trim().toUpperCase();
    const pieceFields = readPieceSetting(pieces);
    if (typeof pieceFields === 'string') {
      showToast(pieceFields, 'error');
      return;
    }
    setSaving(true);
    try {
      // Sold by piece is a setting of the product: saved on it before the delivery.
      // Sold per and selling by piece are settings of the product: saved on it first.
      const productChanges = {
        ...(unit !== product.unit ? { unit } : {}),
        ...(pieceSettingChanged(pieces, product) ? pieceFields : {}),
      };
      if (Object.keys(productChanges).length) await updateProduct(product.id, productChanges);
      // The server saves the delivery, the lot and the ledger entry together.
      await receiveStock({
        productId: product.id,
        quantity: qty,
        unitCost,
        lot: lotCode || undefined,
        expiry: expiry || undefined,
        supplier: supplier || undefined,
        reference: reference.trim() || undefined,
        sellingPrice: priceChanged ? newPrice : undefined,
        paymentKind: payKind,
        termDays: payKind === 'terms' ? termValue : undefined,
      });
      await syncAfterStockChange();
    } catch (caught) {
      showToast(caught instanceof Error ? caught.message : 'Could not save the delivery.', 'error');
      return;
    } finally {
      setSaving(false);
    }
    setQuantity('');
    setCost('');
    setLot('');
    setExpiry('');
    setReference('');
    const noPrice = !priceChanged && !priceValue(product.price);
    onSaved({
      product: product.product,
      units: `${qty} ${unitName}${qty === 1 ? '' : 's'}`,
      notes: [
        lotCode
          ? `Batch ${lotCode}`
          : product.noBarcode
            ? ''
            : 'No batch number yet: fill it in under Needs details',
        expiry ? `Expires ${shortDate(expiry)}` : '',
        unitCost !== undefined ? `Cost ${peso(unitCost)} each` : 'Cost not set yet',
        priceChanged ? `This batch sells at ${peso(newPrice)}` : '',
        noPrice ? 'No selling price yet: find it under Needs price' : '',
        payKind === 'terms' && unitCost !== undefined
          ? `Pay ${supplier.trim()} ${peso(qty * unitCost)} by ${dueText} (Suppliers › Pay later)`
          : '',
        payKind === 'consignment'
          ? `Consignment: pay ${supplier.trim()} only for what sells (Suppliers › Consignment)`
          : '',
        pieceFields.piecesPerUnit
          ? `Sold by ${(pieceFields.pieceName || 'piece').toLowerCase()} too: ${
              pieceFields.piecesPerUnit
            } in one ${unitName}${
              pieceFields.piecePrice ? `, ${peso(pieceFields.piecePrice)} each` : ''
            }`
          : '',
      ].filter(Boolean),
    });
  }

  return (
    <form className="stock-index__form" onSubmit={submit}>
      <p className="stock-index__form-title">
        Only the product and the units received are needed. Everything else can be left blank and
        filled in later: a missing batch number or expiry under Needs details, a missing selling
        price under Needs price.
      </p>
      <div className="stock-index__form-grid">
        <label className="receive-product">
          Product
          <ProductPicker
            products={products}
            value={barcode}
            onPick={pickProduct}
            autoFocus={!initialBarcode}
            placeholder="Type the product name, or scan its barcode"
          />
        </label>
        <label>
          Supplier (optional)
          <input
            list="receive-suppliers"
            value={supplier}
            onChange={(event) => changeSupplier(event.target.value)}
            placeholder={suppliers.length ? 'Pick or type the supplier' : 'Type the supplier name'}
          />
          <datalist id="receive-suppliers">
            {suppliers.map((name) => (
              <option value={name} key={name} />
            ))}
          </datalist>
        </label>
        {picked && !picked.unregistered && (
          <label>
            Sold per
            <select value={unit} onChange={(event) => setUnit(event.target.value)}>
              {[...new Set([...UNITS, picked.unit])].map((item) => (
                <option key={item}>{item}</option>
              ))}
            </select>
            {unit !== picked.unit && picked.stock > 0 && (
              <small className="product-form__unit-note">
                Only the name changes: the {picked.stock} on hand stay {picked.stock}, now counted
                as {plural(unitName)}.
              </small>
            )}
          </label>
        )}
        <label>
          {picked ? `${plural(unit)} received` : 'Units received'}
          <input
            type="number"
            min="1"
            step="1"
            required
            value={quantity}
            onChange={(event) => setQuantity(event.target.value)}
            placeholder="e.g. 100"
          />
        </label>
        <label>
          Cost per {picked ? unitName : 'unit'} (optional)
          <input
            type="number"
            min="0.01"
            step="0.01"
            inputMode="decimal"
            value={cost}
            onChange={(event) => setCost(event.target.value)}
            placeholder={
              previousCost !== undefined ? `Last time ${peso(previousCost)}` : 'e.g. 3.80'
            }
          />
        </label>
        <label>
          Selling price per {picked ? unitName : 'unit'} (optional)
          <input
            type="number"
            min="0.01"
            step="0.01"
            inputMode="decimal"
            value={selling}
            onChange={(event) => setSelling(event.target.value)}
            placeholder={currentPrice ? currentPrice.toFixed(2) : 'e.g. 5.50'}
          />
        </label>
        <label>
          Batch number (optional)
          <input
            value={lot}
            onChange={(event) => setLot(cleanBatch(event.target.value))}
            placeholder="e.g. BGC-250114"
            title="Letters, numbers and - only"
          />
        </label>
        <label>
          Expiry date (optional)
          <ExpiryInput value={expiry} onChange={setExpiry} />
        </label>
        <label>
          Delivery receipt no. (optional)
          <input
            value={reference}
            onChange={(event) => setReference(event.target.value)}
            placeholder="e.g. DR-10482"
          />
        </label>
      </div>
      <fieldset className="receive-pay">
        <legend>How is this delivery paid?</legend>
        <div className="receive-pay__options" role="radiogroup">
          {(
            [
              ['cash', 'Paid on delivery', 'Paid in full when it arrived'],
              ['terms', 'Pay later', 'Within a number of days'],
              ['consignment', 'Consignment', 'Pay only what sells'],
            ] as const
          ).map(([kind, title, hint]) => (
            <label key={kind} className={`receive-pay__option${payKind === kind ? ' is-on' : ''}`}>
              <input
                type="radio"
                name="receive-pay"
                checked={payKind === kind}
                onChange={() => setPayKind(kind)}
              />
              <span>
                <strong>{title}</strong>
                <small>{hint}</small>
              </span>
            </label>
          ))}
        </div>
        {payKind === 'terms' && (
          <div className="receive-pay__terms">
            {['30', '60'].map((days) => (
              <button
                key={days}
                type="button"
                className={`receive-pay__chip${termDays === days ? ' is-on' : ''}`}
                onClick={() => setTermDays(days)}
              >
                {days} days
              </button>
            ))}
            <label className="receive-pay__days">
              Other
              <input
                inputMode="numeric"
                value={termDays}
                onChange={(event) => setTermDays(event.target.value.replace(/\D/g, '').slice(0, 3))}
                aria-label="Days to pay"
              />
              days
            </label>
            <span className="receive-pay__due">
              {dueText ? (
                <>
                  Pay by <b>{dueText}</b>
                  {hasCost && qtyValue > 0 ? <> · {peso(qtyValue * costValue)}</> : null}
                </>
              ) : (
                'Type 1 to 365 days'
              )}
            </span>
          </div>
        )}
        {payKind === 'consignment' && (
          <p className="receive-pay__note">
            Pay the supplier only for what sells, each time they come back. Unsold stock stays on
            the shelf until it sells or goes back to the supplier.
          </p>
        )}
        {payKind !== 'cash' && (!hasCost || !supplier.trim()) && (
          <p className="stock-index__warn">
            Needs the supplier and the cost per {picked ? unitName : 'unit'}: the amount to pay is
            worked out from them.
          </p>
        )}
      </fieldset>
      {picked && !picked.unregistered && (
        <PieceSaleFields
          unit={unit}
          unitPrice={hasSelling ? sellingValue : currentPrice || undefined}
          value={pieces}
          onChange={setPieces}
          onProductForm
        />
      )}
      <div className="stock-index__chips">
        <span>
          Profit per unit{' '}
          <b>
            {profit === null
              ? '—'
              : `${peso(profit)}${markup !== null ? ` (${markup.toFixed(0)}% markup)` : ''}`}
          </b>
        </span>
        <span>
          Delivery total{' '}
          <b>
            {hasCost && Number.isFinite(qtyValue) && qtyValue > 0
              ? peso(qtyValue * costValue)
              : '—'}
          </b>
        </span>
        {hasSelling && currentPrice > 0 && Math.abs(sellingValue - currentPrice) >= 0.005 && (
          <span>
            This batch sells at <b>{peso(sellingValue)}</b> (earlier batches keep{' '}
            {peso(currentPrice)})
          </span>
        )}
      </div>
      {profit !== null && profit <= 0 && (
        <p className="stock-index__warn">
          You would sell at a loss: the selling price is not higher than the cost.
        </p>
      )}
      {costChanged && previousCost !== undefined && (
        <p className="stock-index__warn">
          Cost changed from {peso(previousCost)} to {peso(costValue)} since the last delivery. Check
          the selling price.
        </p>
      )}
      {expiryDays !== null && expiryDays >= 0 && expiryDays <= EXPIRY_WATCH_DAYS && (
        <p className="stock-index__warn">
          This batch expires in {expiryDays} day{expiryDays === 1 ? '' : 's'}. Check that the
          supplier agreed to send short-dated stock.
        </p>
      )}
      <div className="stock-index__actions">
        <button className="stock-index__action" type="submit" disabled={saving}>
          {saving ? 'Saving…' : 'Receive delivery'}
        </button>
      </div>
    </form>
  );
}
type AdjustmentType = 'damaged' | 'missing' | 'count-less' | 'count-more' | 'customer-return';

const ADJUSTMENT_TYPES: Record<
  AdjustmentType,
  { label: string; add: boolean; kind: 'Damaged' | 'Adjustment' | 'Customer return' }
> = {
  damaged: { label: 'Damaged or broken (take out)', add: false, kind: 'Damaged' },
  missing: { label: 'Missing or lost (take out)', add: false, kind: 'Adjustment' },
  'count-less': { label: 'Stock take: fewer than recorded', add: false, kind: 'Adjustment' },
  'count-more': { label: 'Stock take: more than recorded', add: true, kind: 'Adjustment' },
  'customer-return': {
    label: 'Customer returned an item (put back)',
    add: true,
    kind: 'Customer return',
  },
};
/**
 * One small form that changes shelf stock for a supplier return or an adjustment.
 * Returns go back to the supplier (expired, damaged or wrong item). Adjustments cover broken
 * packs, missing units and stock-take corrections. When a lot is picked, its units change too.
 * Both keep a reason and a reference so the audit trail stays readable.
 */
export function StockWriteOffForm({
  mode,
  batches,
  initialBatchId = '',
  onSaved,
}: {
  mode: 'return' | 'adjustment';
  batches: InventoryBatch[];
  initialBatchId?: string;
  onSaved: () => void;
}) {
  const { showToast, showSuccess } = useToast();
  const live = getInventory();
  const preset = batches.find((batch) => batch.id === initialBatchId);
  const isReturn = mode === 'return';
  const [barcode, setBarcode] = useState(preset?.barcode ?? '');
  const [quantity, setQuantity] = useState(preset ? String(preset.stock) : '');
  const [type, setType] = useState<AdjustmentType>('damaged');
  const [reason, setReason] = useState(
    preset && daysUntil(preset.expiry) < 0 ? 'Batch expired' : '',
  );
  const [reference, setReference] = useState('');
  const [batchId, setBatchId] = useState(preset?.id ?? '');

  const product = live.find((item) => item.barcode === barcode);
  const productBatches = batches.filter((batch) => batch.barcode === barcode && batch.stock > 0);
  const batch = batches.find((item) => item.id === batchId);
  const adjustment = ADJUSTMENT_TYPES[type];
  const adds = !isReturn && adjustment.add;

  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const qty = Number(quantity);
    if (!product?.id) {
      showToast('Pick a product first.', 'error');
      return;
    }
    if (!Number.isInteger(qty) || qty <= 0) {
      showToast('Enter how many units, as a whole number.', 'error');
      return;
    }
    if (!reason.trim()) {
      showToast(
        isReturn ? 'Say why the items go back to the supplier.' : 'Say why this change is needed.',
        'error',
      );
      return;
    }
    setSaving(true);
    try {
      // The server refuses taking out more than is on hand and, with no lot picked,
      // takes from the lots that expire first.
      await adjustStock({
        productId: product.id,
        batchId: batch ? Number(batch.id) : undefined,
        kind: isReturn ? 'supplier-return' : type,
        quantity: qty,
        reason: reason.trim(),
        reference: reference.trim() || undefined,
      });
      await syncAfterStockChange();
    } catch (caught) {
      showToast(caught instanceof Error ? caught.message : 'Could not save the change.', 'error');
      return;
    } finally {
      setSaving(false);
    }
    const change = adds ? qty : -qty;
    setQuantity('');
    setReason('');
    setReference('');
    setBatchId('');
    showSuccess({
      title: isReturn ? 'Return saved' : 'Stock updated',
      message: isReturn
        ? `${qty} unit(s) of ${product.product} returned to the supplier.`
        : `${change > 0 ? '+' : ''}${change} ${product.product} (${adds ? 'added' : 'taken out'}).`,
    });
    onSaved();
  }

  return (
    <form className="stock-index__form" onSubmit={submit}>
      <p className="stock-index__form-title">
        {isReturn
          ? 'Pick the batch going back so its units come off the shelf, then note the return slip.'
          : 'Pick what happened. If you know the batch, pick it too so the batch count stays right.'}
      </p>
      <div className="stock-index__form-grid">
        <label>
          Product
          <ProductPicker
            products={live}
            value={barcode}
            onPick={(next) => {
              setBarcode(next);
              setBatchId('');
            }}
          />
        </label>
        {!isReturn && (
          <label>
            What happened
            <select
              value={type}
              onChange={(event) => setType(event.target.value as AdjustmentType)}
            >
              {Object.entries(ADJUSTMENT_TYPES).map(([key, value]) => (
                <option value={key} key={key}>
                  {value.label}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          {isReturn ? 'Batch going back' : 'Batch (optional)'}
          <select value={batchId} onChange={(event) => setBatchId(event.target.value)}>
            <option value="">
              {isReturn ? 'Not from a recorded batch' : 'Not sure / any batch'}
            </option>
            {productBatches.map((item) => (
              <option value={item.id} key={item.id}>
                {item.lot} · expires {shortDate(item.expiry)}
                {receivedNote(item)} · {item.stock} in lot
              </option>
            ))}
          </select>
        </label>
        <label>
          {adds ? 'Units to add' : isReturn ? 'Units going back' : 'Units to take out'}
          <input
            type="number"
            min="1"
            step="1"
            required
            value={quantity}
            onChange={(event) => setQuantity(event.target.value)}
            placeholder="Units"
          />
        </label>
        <label className="stock-index__field-wide">
          Reason
          <input
            required
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder={
              isReturn
                ? 'e.g. Batch expired, supplier agreed to take it back'
                : type === 'customer-return'
                  ? 'e.g. Unopened box, from sale DP-123456'
                  : 'e.g. 3 blister packs crushed in storage'
            }
          />
        </label>
        <label>
          {isReturn ? 'Return slip no. (optional)' : 'Reference (optional)'}
          <input
            value={reference}
            onChange={(event) => setReference(event.target.value)}
            placeholder={isReturn ? 'e.g. RS-24018' : 'e.g. Count sheet 11/09'}
          />
        </label>
      </div>
      {isReturn && batch && (
        <p className={daysUntil(batch.expiry) < 0 ? 'stock-index__note' : 'stock-index__warn'}>
          {daysUntil(batch.expiry) < 0
            ? `Batch ${batch.lot} expired on ${shortDate(batch.expiry)}, so it can go back to the supplier.`
            : `Batch ${batch.lot} is still good until ${shortDate(batch.expiry)}. Make sure the supplier accepts the return.`}
        </p>
      )}
      <div className="stock-index__actions">
        <button className="stock-index__action" type="submit">
          {isReturn ? 'Record supplier return' : adds ? 'Add stock' : 'Take out stock'}
        </button>
      </div>
    </form>
  );
}
