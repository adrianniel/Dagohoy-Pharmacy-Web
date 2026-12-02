import { FormEvent, useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  getPayables,
  listSupplierPayments,
  paySupplier,
  voidSupplierPayment,
  type ApiPayable,
  type ApiPayables,
  type ApiSupplierPayment,
} from '../../services/storeApi';
import { syncShift } from '../../data/registerSession';
import { ErrorState } from '../ErrorState';
import { LoadingState } from '../LoadingState';
import { useToast } from '../toast';

/*
 * What the store owes its suppliers. Pay later: the whole delivery by its due date.
 * Consignment: only what sold so far; the rest stays on the shelf for the next visit.
 * Payments come out of the drawer (the owner adds funds when it is short) or are paid by the
 * owner outside it. The cashier login can do all of it; each payment records who made it.
 */

export type PayablesMode = 'terms' | 'consignment' | 'history';

const peso = (amount: number) =>
  new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP' }).format(amount);
const day = (value: string) =>
  new Date(value.length === 10 ? `${value}T00:00:00` : value).toLocaleDateString('en-PH', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
const STATUS: Record<ApiPayable['status'], string> = {
  overdue: 'Overdue',
  'due-soon': 'Due soon',
  open: 'Not yet due',
  paid: 'Paid',
};

export function SupplierPayables({ mode }: { mode: PayablesMode }) {
  const [data, setData] = useState<ApiPayables | null>(null);
  const [payments, setPayments] = useState<ApiSupplierPayment[]>([]);
  const [error, setError] = useState('');
  const [paying, setPaying] = useState<ApiPayable | null>(null);
  const [voiding, setVoiding] = useState<ApiSupplierPayment | null>(null);

  const load = useCallback(async () => {
    try {
      const [next, list] = await Promise.all([getPayables(), listSupplierPayments()]);
      setData(next);
      setPayments(list);
      setError('');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load what is owed.');
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  if (error) return <ErrorState message={error} />;
  if (!data) return <LoadingState label="Adding up what is owed…" />;

  const open = data.payables.filter((p) => p.kind === mode && p.status !== 'paid');
  const order = { overdue: 0, 'due-soon': 1, open: 2, paid: 3 };
  open.sort((a, b) =>
    mode === 'terms'
      ? order[a.status] - order[b.status] || (a.dueDate ?? '').localeCompare(b.dueDate ?? '')
      : b.daysSinceDelivery - a.daysSinceDelivery,
  );
  const owed = open.reduce((t, p) => t + p.balance, 0);

  return (
    <>
      {mode !== 'history' && (
        <p className="payables-total">
          {mode === 'terms' ? 'Owed to suppliers' : 'Consignment to pay now'}: <b>{peso(owed)}</b> ·{' '}
          {open.length} deliver{open.length === 1 ? 'y' : 'ies'}
          {data.drawerCash !== null && <> · Cash in the drawer now {peso(data.drawerCash)}</>}
        </p>
      )}

      {mode === 'terms' && <TermsTable rows={open} onPay={setPaying} />}
      {mode === 'consignment' && <ConsignmentList rows={open} onPay={setPaying} />}
      {mode === 'history' && <PaymentHistory rows={payments} onVoid={setVoiding} />}

      {paying && (
        <PayDialog
          payable={paying}
          drawerCash={data.drawerCash}
          onClose={() => setPaying(null)}
          onPaid={async () => {
            setPaying(null);
            await Promise.all([load(), syncShift().catch(() => {})]);
          }}
        />
      )}
      {voiding && (
        <VoidDialog
          payment={voiding}
          onClose={() => setVoiding(null)}
          onVoided={async () => {
            setVoiding(null);
            await Promise.all([load(), syncShift().catch(() => {})]);
          }}
        />
      )}
    </>
  );
}

function TermsTable({ rows, onPay }: { rows: ApiPayable[]; onPay: (p: ApiPayable) => void }) {
  if (!rows.length) {
    return <p className="stock-index__empty">Nothing owed. Deliveries paid later show here.</p>;
  }
  return (
    <div className="cashier-table-wrap" role="region" aria-label="Deliveries to pay" tabIndex={0}>
      <table className="cashier-table payables-table">
        <thead>
          <tr>
            <th>Supplier</th>
            <th>Delivery receipt</th>
            <th>Delivered</th>
            <th>Pay by</th>
            <th>Total</th>
            <th>Paid</th>
            <th>Left to pay</th>
            <th>Action</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((p) => (
            <tr key={p.id}>
              <td data-label="Supplier">
                <strong>{p.supplier}</strong>
              </td>
              <td data-label="Delivery receipt">{p.reference ?? 'No receipt no.'}</td>
              <td data-label="Delivered">{day(p.receivedAt)}</td>
              <td data-label="Pay by">
                {p.dueDate ? day(p.dueDate) : '—'}
                <span className={`payables-status is-${p.status}`}>{STATUS[p.status]}</span>
              </td>
              <td data-label="Total">{peso(p.total)}</td>
              <td data-label="Paid">{peso(p.paid)}</td>
              <td data-label="Left to pay">
                <strong>{peso(p.balance)}</strong>
              </td>
              <td>
                <button className="cashier-primary-action" type="button" onClick={() => onPay(p)}>
                  Record payment
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ConsignmentList({ rows, onPay }: { rows: ApiPayable[]; onPay: (p: ApiPayable) => void }) {
  if (!rows.length) {
    return (
      <p className="stock-index__empty">
        No consignment stock. Deliveries received as consignment show here.
      </p>
    );
  }
  return (
    <div className="consignment-list">
      {rows.map((p) => (
        <article className="consignment-card" key={p.id}>
          <header>
            <div>
              <strong>{p.supplier}</strong>
              <small>
                {p.reference ? `Receipt ${p.reference} · ` : ''}delivered {day(p.receivedAt)} (
                {p.daysSinceDelivery} day{p.daysSinceDelivery === 1 ? '' : 's'} ago)
              </small>
            </div>
            {p.daysSinceDelivery > 30 && p.balance > 0 && (
              <span className="payables-status is-due-soon">Over 30 days</span>
            )}
          </header>
          <table className="cashier-table consignment-table">
            <thead>
              <tr>
                <th>Product</th>
                <th>Delivered</th>
                <th>Sold</th>
                <th>Returned</th>
                <th>On the shelf</th>
                <th>Cost</th>
                <th>Sold × cost</th>
              </tr>
            </thead>
            <tbody>
              {p.lines.map((line, index) => (
                <tr key={`${line.product}-${index}`}>
                  <td data-label="Product">{line.product}</td>
                  <td data-label="Delivered">{line.delivered}</td>
                  <td data-label="Sold">{line.sold}</td>
                  <td data-label="Returned">{line.returned}</td>
                  <td data-label="On the shelf">{line.unsold}</td>
                  <td data-label="Cost">{peso(line.unitCost)}</td>
                  <td data-label="Sold × cost">{peso(line.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <footer>
            <span>
              Sold so far {peso(p.owed)} · paid {peso(p.paid)} · <b>to pay now {peso(p.balance)}</b>
            </span>
            <button
              className="cashier-primary-action"
              type="button"
              disabled={p.balance <= 0}
              onClick={() => onPay(p)}
            >
              {p.balance > 0 ? 'Pay what sold' : 'Nothing new sold'}
            </button>
          </footer>
          <p className="consignment-card__hint">
            Unsold stock stays on the shelf. If the supplier takes some back, record it under Stock
            › Return stocks.
          </p>
        </article>
      ))}
    </div>
  );
}

function PaymentHistory({
  rows,
  onVoid,
}: {
  rows: ApiSupplierPayment[];
  onVoid: (p: ApiSupplierPayment) => void;
}) {
  if (!rows.length) return <p className="stock-index__empty">No supplier payments yet.</p>;
  return (
    <div className="cashier-table-wrap" role="region" aria-label="Supplier payments" tabIndex={0}>
      <table className="cashier-table payables-table">
        <thead>
          <tr>
            <th>Date</th>
            <th>Supplier</th>
            <th>Delivery receipt</th>
            <th>Amount</th>
            <th>From</th>
            <th>By</th>
            <th>Action</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((p) => (
            <tr key={p.id} className={p.voidedAt ? 'is-voided' : undefined}>
              <td data-label="Date">{day(p.paidAt)}</td>
              <td data-label="Supplier">
                <strong>{p.supplier}</strong>
                {p.note && <small className="payables-note">{p.note}</small>}
              </td>
              <td data-label="Delivery receipt">{p.reference ?? '—'}</td>
              <td data-label="Amount">{peso(p.amount)}</td>
              <td data-label="From">{p.source === 'drawer' ? 'Drawer' : 'Owner'}</td>
              <td data-label="By">{p.by ?? '—'}</td>
              <td>
                {p.voidedAt ? (
                  <small className="payables-note">
                    Cancelled{p.voidedBy ? ` by ${p.voidedBy}` : ''}: {p.voidReason}
                  </small>
                ) : (
                  <button className="cashier-view-button" type="button" onClick={() => onVoid(p)}>
                    Cancel
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PayDialog({
  payable,
  drawerCash,
  onClose,
  onPaid,
}: {
  payable: ApiPayable;
  drawerCash: number | null;
  onClose: () => void;
  onPaid: () => Promise<void>;
}) {
  const { showSuccess } = useToast();
  const [amount, setAmount] = useState(payable.balance.toFixed(2));
  const [source, setSource] = useState<'drawer' | 'owner'>(
    drawerCash === null ? 'owner' : 'drawer',
  );
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState('');
  const value = Math.round(Number(amount) * 100) / 100;
  const short = source === 'drawer' && drawerCash !== null ? Math.max(0, value - drawerCash) : 0;
  const [funds, setFunds] = useState('');
  // Left blank, the owner adds exactly what the drawer is short (shown in the box).
  const fundsValue = funds.trim() === '' ? short : Math.round(Number(funds) * 100) / 100;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    if (!(value > 0) || value > payable.balance + 0.005) {
      setProblem(`Type an amount above ₱0 and up to ${peso(payable.balance)}.`);
      return;
    }
    if (short > 0 && fundsValue + 0.005 < short) {
      setProblem(`The drawer is short by ${peso(short)}. Type the owner's added funds.`);
      return;
    }
    setSaving(true);
    try {
      await paySupplier({
        source,
        payments: [{ purchaseId: payable.id, amount: value }],
        addFunds: source === 'drawer' && fundsValue > 0 ? fundsValue : undefined,
        note: note.trim() || undefined,
      });
    } catch (caught) {
      setProblem(caught instanceof Error ? caught.message : 'Could not save the payment.');
      setSaving(false);
      return;
    }
    showSuccess({
      title: 'Payment recorded',
      message: (
        <>
          Paid <b>{payable.supplier}</b> {peso(value)}
          {source === 'drawer' ? ' from the drawer' : ' (by the owner)'}.
        </>
      ),
      notes: [
        fundsValue > 0 ? `Owner added ${peso(fundsValue)} to the drawer first` : '',
        value < payable.balance - 0.005
          ? `${peso(payable.balance - value)} is still left to pay`
          : 'Nothing left to pay on this delivery for now',
      ].filter(Boolean),
    });
    await onPaid();
  }

  return (
    <div className="pos-modal-backdrop" role="presentation" onMouseDown={onClose}>
      <form
        className="pos-payment-modal inventory-form pay-supplier-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`Pay ${payable.supplier}`}
        onMouseDown={(event) => event.stopPropagation()}
        onSubmit={submit}
      >
        <button type="button" className="pos-modal-close" aria-label="Close" onClick={onClose}>
          ×
        </button>
        <p className="eyebrow">{payable.kind === 'consignment' ? 'Consignment' : 'Pay later'}</p>
        <h2>Pay {payable.supplier}</h2>
        <p className="pay-supplier-modal__sub">
          {payable.reference ? `Delivery receipt ${payable.reference} · ` : ''}
          {payable.kind === 'consignment' ? 'sold so far' : 'left to pay'}{' '}
          <b>{peso(payable.balance)}</b>
        </p>
        <label>
          Amount to pay
          <span className="product-form__money">
            <i aria-hidden="true">₱</i>
            <input
              inputMode="decimal"
              value={amount}
              onChange={(event) => setAmount(event.target.value.replace(/[^\d.]/g, ''))}
              autoFocus
            />
          </span>
        </label>
        <div
          className="receive-pay__options"
          role="radiogroup"
          aria-label="Where the money comes from"
        >
          <label className={`receive-pay__option${source === 'drawer' ? ' is-on' : ''}`}>
            <input
              type="radio"
              checked={source === 'drawer'}
              disabled={drawerCash === null}
              onChange={() => setSource('drawer')}
            />
            <span>
              <strong>From the drawer</strong>
              <small>
                {drawerCash === null ? 'No shift is open' : `${peso(drawerCash)} in the drawer now`}
              </small>
            </span>
          </label>
          <label className={`receive-pay__option${source === 'owner' ? ' is-on' : ''}`}>
            <input type="radio" checked={source === 'owner'} onChange={() => setSource('owner')} />
            <span>
              <strong>Paid by the owner</strong>
              <small>Not from the drawer</small>
            </span>
          </label>
        </div>
        {short > 0 && (
          <label className="pay-supplier-modal__funds">
            The drawer is short by {peso(short)}. Owner adds to the drawer
            <span className="product-form__money">
              <i aria-hidden="true">₱</i>
              <input
                inputMode="decimal"
                value={funds}
                placeholder={short.toFixed(2)}
                onChange={(event) => setFunds(event.target.value.replace(/[^\d.]/g, ''))}
              />
            </span>
          </label>
        )}
        <label>
          Note (optional)
          <input
            value={note}
            maxLength={255}
            onChange={(event) => setNote(event.target.value)}
            placeholder="e.g. OR no. 1234, paid to the agent"
          />
        </label>
        {problem && (
          <p className="pos-notice" role="alert">
            {problem}
          </p>
        )}
        <button className="stock-index__action" type="submit" disabled={saving}>
          {saving ? 'Saving…' : `Pay ${value > 0 ? peso(value) : ''}`}
        </button>
      </form>
    </div>
  );
}

function VoidDialog({
  payment,
  onClose,
  onVoided,
}: {
  payment: ApiSupplierPayment;
  onClose: () => void;
  onVoided: () => Promise<void>;
}) {
  const { showToast } = useToast();
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    if (!reason.trim()) {
      setProblem('Type why this payment is cancelled.');
      return;
    }
    setSaving(true);
    try {
      await voidSupplierPayment(payment.id, reason.trim());
    } catch (caught) {
      setProblem(caught instanceof Error ? caught.message : 'Could not cancel the payment.');
      setSaving(false);
      return;
    }
    showToast(
      payment.source === 'drawer'
        ? `Payment cancelled. ${peso(payment.amount)} is back in the drawer.`
        : 'Payment cancelled.',
    );
    await onVoided();
  }

  return (
    <div className="pos-modal-backdrop" role="presentation" onMouseDown={onClose}>
      <form
        className="pos-payment-modal inventory-form pay-supplier-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Cancel a supplier payment"
        onMouseDown={(event) => event.stopPropagation()}
        onSubmit={submit}
      >
        <button type="button" className="pos-modal-close" aria-label="Close" onClick={onClose}>
          ×
        </button>
        <p className="eyebrow">Cancel payment</p>
        <h2>
          {peso(payment.amount)} to {payment.supplier}
        </h2>
        <p className="pay-supplier-modal__sub">
          The payment stays on record as cancelled.
          {payment.source === 'drawer' ? ' Its cash goes back into the drawer.' : ''} A shift must
          be open to put cash back.
        </p>
        <label>
          Why is it cancelled?
          <input
            value={reason}
            maxLength={255}
            autoFocus
            onChange={(event) => setReason(event.target.value)}
            placeholder="e.g. Wrong amount typed"
          />
        </label>
        {problem && (
          <p className="pos-notice" role="alert">
            {problem}
          </p>
        )}
        <button className="stock-index__action" type="submit" disabled={saving}>
          {saving ? 'Cancelling…' : 'Cancel this payment'}
        </button>
      </form>
    </div>
  );
}

/** The owner's dashboard reminder: supplier payments due within 7 days or overdue. */
export function SupplierReminder() {
  const [summary, setSummary] = useState<ApiPayables['summary'] | null>(null);
  useEffect(() => {
    getPayables()
      .then((data) => setSummary(data.summary))
      .catch(() => {});
  }, []);
  if (!summary) return null;
  const { overdue, dueSoon, consignment } = summary;
  if (!overdue.count && !dueSoon.count && !(consignment.amount > 0)) return null;
  return (
    <section className={`supplier-reminder${overdue.count ? ' is-overdue' : ''}`}>
      <strong>Supplier payments</strong>
      <span>
        {[
          overdue.count ? `${overdue.count} overdue (${peso(overdue.amount)})` : '',
          dueSoon.count ? `${dueSoon.count} due within 7 days (${peso(dueSoon.amount)})` : '',
          consignment.amount > 0 ? `consignment to pay ${peso(consignment.amount)}` : '',
        ]
          .filter(Boolean)
          .join(' · ')}
      </span>
      <Link to="/admin/suppliers">Open Suppliers</Link>
    </section>
  );
}
