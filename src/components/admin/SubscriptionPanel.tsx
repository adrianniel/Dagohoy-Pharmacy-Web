import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useLocation } from 'react-router-dom';
import { notifyBillingChanged, useBilling } from '../../services/useBilling';
import { API_BASE_URL } from '../../services/apiClient';
import { getBilling, submitBillingPayment, type ApiBilling } from '../../services/storeApi';
import { ErrorState } from '../ErrorState';
import { LoadingState } from '../LoadingState';
import { useToast } from '../toast';
import { developerProfile } from '../landing/content';
import { downloadPdf } from '../../lib/pdf';
import { readStore } from '../../data/storeInfo';

/*
 * The owner's monthly Scanner API subscription: it only pays for auto-filling a new product's
 * details when it is scanned. Scanning, searching and selling always work, paid or not. Each
 * GCash payment covers one month from its due date, or from the day it was sent when late (so
 * the next due date moves too). It opens 3 days before the due date; 7 days after it an unpaid
 * month pauses the auto-fill.
 */

const money = (amount: number) =>
  new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP' }).format(amount);
const monthName = (month: string) =>
  new Date(`${month}-01T00:00:00`).toLocaleDateString('en-PH', { month: 'long', year: 'numeric' });
const dayName = (day: string) =>
  new Date(`${day}T00:00:00`).toLocaleDateString('en-PH', { month: 'long', day: 'numeric' });
/** "December 14, 2026" */
const fullDay = (day: string) =>
  new Date(`${day}T00:00:00`).toLocaleDateString('en-PH', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
/** "Dec 14 – Jan 14, 2027": the month a payment covers. */
const period = (start: string, end: string) =>
  `${new Date(`${start}T00:00:00`).toLocaleDateString('en-PH', {
    month: 'short',
    day: 'numeric',
  })} – ${new Date(`${end}T00:00:00`).toLocaleDateString('en-PH', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })}`;
/** The last day before the pause: "pay by" this day. */
const lastDay = (pauseDate: string) => {
  const day = new Date(`${pauseDate}T00:00:00`);
  day.setDate(day.getDate() - 1);
  return day.toLocaleDateString('en-PH', { month: 'long', day: 'numeric' });
};

const STATUS: Record<ApiBilling['status'], { label: string; tone: string }> = {
  trial: { label: 'Free trial', tone: 'ok' },
  not_started: { label: 'Nothing due yet', tone: 'muted' },
  paid: { label: 'Paid', tone: 'ok' },
  pending: { label: 'Waiting for confirmation', tone: 'wait' },
  upcoming: { label: 'Due soon', tone: 'due' },
  due: { label: 'Due now', tone: 'due' },
  overdue: { label: 'Overdue: auto-fill paused', tone: 'late' },
};
const PAYMENT_STATUS = { pending: 'Waiting', confirmed: 'Confirmed', rejected: 'Not found' };

export function SubscriptionPanel() {
  const [billing, setBilling] = useState<ApiBilling | null>(null);
  const [loadError, setLoadError] = useState('');
  const [reference, setReference] = useState('');
  const [saving, setSaving] = useState(false);
  const { showToast } = useToast();

  const load = useCallback(() => {
    getBilling()
      .then((view) => {
        setBilling(view);
        setLoadError('');
      })
      .catch((error: unknown) =>
        setLoadError(error instanceof Error ? error.message : 'Could not load.'),
      );
  }, []);
  useEffect(load, [load]);

  async function pay(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    try {
      await submitBillingPayment(reference);
      setReference('');
      showToast('Payment sent for checking.');
      notifyBillingChanged();
      load();
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Could not send.', 'error');
    } finally {
      setSaving(false);
    }
  }

  if (loadError) return <ErrorState message={loadError} />;
  if (!billing) return <LoadingState label="Loading the subscription…" />;

  const status = STATUS[billing.status];
  const [paying] = billing.unpaidMonths;
  return (
    <div className="subscription">
      <section className={`subscription__plan is-${status.tone}`}>
        <div>
          <p>Scanner API: auto-fill details for new products</p>
          <strong>
            {money(billing.fee)}{' '}
            <small>/ month{billing.dueDate ? ` · next due ${fullDay(billing.dueDate)}` : ''}</small>
          </strong>
          {billing.paidUntil && <span>Paid until {fullDay(billing.paidUntil)}.</span>}
        </div>
        <em>{status.label}</em>
      </section>

      <section className="subscription__about" aria-label="What the subscription covers">
        <h4>What the subscription covers</h4>
        <ul>
          <li className="is-free">
            <b>Always free:</b> scanning barcodes, searching and selling, paid or not.
          </li>
          <li className="is-paid">
            <b>The subscription:</b> when you scan a new product, its name and details fill in by
            themselves (Scanner API).
          </li>
          <li className="is-off">
            <b>Not paid:</b> only the auto-fill pauses. You type a new product's details yourself.
          </li>
          <li className="is-end">
            <b>To end it:</b> tell the developer, {developerProfile.name}:{' '}
            {developerProfile.contacts
              .filter((contact) => contact.label === 'Phone' || contact.label === 'Email')
              .map((contact, index) => (
                <span key={contact.label}>
                  {index > 0 && ' · '}
                  <a href={contact.href}>{contact.value}</a>
                </span>
              ))}
          </li>
        </ul>
      </section>

      {billing.status === 'trial' && <FreeScans billing={billing} />}

      {paying && (
        <section className="subscription__pay">
          <figure className="subscription__qr">
            {billing.qrAvailable ? (
              <img src={`${API_BASE_URL}/billing/qr`} alt="GCash QR code for the subscription" />
            ) : (
              <p>The payment QR is being set up.</p>
            )}
            <figcaption>Scan with GCash · {money(billing.fee)}</figcaption>
          </figure>
          <form onSubmit={(event) => void pay(event)}>
            <p className="subscription__due">
              Pay now: <b>{money(billing.fee)}</b>
              <small>
                {billing.dueDate ? `Due ${fullDay(billing.dueDate)}` : `For ${monthName(paying)}`}
              </small>
            </p>
            <ol>
              <li>Open GCash and scan the QR. The amount is {money(billing.fee)}.</li>
              <li>Send the payment.</li>
              <li>Type the reference number from the GCash receipt below.</li>
            </ol>
            <label>
              GCash reference number
              <input
                value={reference}
                onChange={(event) => setReference(event.target.value)}
                inputMode="numeric"
                placeholder="e.g. 1234 567 890123"
                required
              />
            </label>
            <button
              className="cashier-primary-action"
              type="submit"
              disabled={saving || reference.trim().length < 6}
            >
              {saving ? 'Sending…' : "I've paid"}
            </button>
          </form>
        </section>
      )}

      <section className="subscription__history">
        <h4>Payment history</h4>
        {billing.payments.length === 0 ? (
          <p className="register-empty">No payments yet.</p>
        ) : (
          <table className="stock-index__table cashier-table subscription__table">
            <thead>
              <tr>
                <th>Sent</th>
                <th>For</th>
                <th>Reference</th>
                <th>Amount</th>
                <th>Status</th>
                <th>Receipt</th>
              </tr>
            </thead>
            <tbody>
              {billing.payments.map((payment) => (
                <tr key={payment.id}>
                  <td>{new Date(payment.submittedAt).toLocaleDateString('en-PH')}</td>
                  <td>
                    {payment.periodStart && payment.periodEnd
                      ? period(payment.periodStart, payment.periodEnd)
                      : monthName(payment.firstMonth)}
                  </td>
                  <td>{payment.reference}</td>
                  <td>{money(payment.amount)}</td>
                  <td>
                    <span className={`subscription__chip is-${payment.status}`}>
                      {PAYMENT_STATUS[payment.status]}
                    </span>
                  </td>
                  <td>
                    {payment.status === 'confirmed' ? (
                      <ReceiptButton payment={payment} />
                    ) : (
                      <span className="subscription__muted">After confirmation</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="register-empty">
          A confirmed payment has a receipt (PDF) from the developer for the system subscription. A
          payment marked "Not found" did not arrive with that reference: check the number and send
          it again.
        </p>
      </section>
    </div>
  );
}

/**
 * The reminder at the top of every page, for the owner and the cashier: 3 days before the due day,
 * while due (with the last day before the pause), and once the auto-fill for new products is paused.
 */
export function SubscriptionNotice() {
  const billing = useBilling();
  const { pathname } = useLocation();

  if (!billing) return null;
  const scans = billing.freeScans;
  // During the free trial, a reminder only when 10 or fewer free scans are left.
  if (billing.status === 'trial') {
    if (scans.left > 10) return null;
    return (
      <div className="subscription-notice is-soon" role="status">
        <span className="subscription-notice__icon" aria-hidden="true">
          i
        </span>
        <p>
          <strong>
            {scans.left} of {scans.total} free scans left
          </strong>
          <span>
            When the free scans run out, the {money(billing.fee)} monthly Scanner API subscription
            (auto-fill details for new products) starts.
          </span>
        </p>
        {pathname !== '/admin/subscription' && <Link to="/admin/subscription">See plan</Link>}
      </div>
    );
  }
  if (!['upcoming', 'due', 'overdue'].includes(billing.status)) return null;
  const [oldest] = billing.unpaidMonths;
  // The month the free scans ran out in (local time, so a scan just after midnight counts right).
  const ranOutMonth = scans.ranOutAt
    ? new Date(scans.ranOutAt).toLocaleDateString('en-CA').slice(0, 7)
    : '';
  const ranOutNow = ranOutMonth !== '' && oldest === ranOutMonth;
  const fee = money(billing.fee);
  const dueOn = billing.dueDate ? dayName(billing.dueDate) : '';
  let tone = 'is-soon';
  let title = 'Subscription due soon';
  let text = '';
  if (billing.status === 'upcoming') {
    text = `Reminder: the ${fee} subscription is due on ${dueOn}. Pay early to keep new products filling in by themselves when scanned.`;
  } else if (billing.status === 'due') {
    tone = 'is-due';
    title = ranOutNow ? `Your ${scans.total} free scans are used up` : 'Subscription due now';
    text =
      (ranOutNow ? `Pay ${fee} to keep auto-fill for new products. ` : '') +
      `The ${fee} subscription was due on ${dueOn}. Pay by ${lastDay(
        billing.pauseDate ?? '',
      )}: auto-fill for new products pauses on ${dayName(billing.pauseDate ?? '')}. Scanning and selling still work.`;
  } else {
    tone = 'is-late';
    title = 'Auto-fill for new products is paused';
    text = `The subscription due on ${dueOn} is not paid, so scanning a new product no longer fills in its details: type them in yourself. Scanning, searching and selling still work.`;
  }
  return (
    <div className={`subscription-notice ${tone}`} role={tone === 'is-late' ? 'alert' : 'status'}>
      <span className="subscription-notice__icon" aria-hidden="true">
        {tone === 'is-soon' ? 'i' : '!'}
      </span>
      <p>
        <strong>{title}</strong>
        <span>{text}</span>
      </p>
      {pathname !== '/admin/subscription' && <Link to="/admin/subscription">Pay now</Link>}
    </div>
  );
}

/** Subscription page in the sidebar, open to the owner and the cashier. */
export function SubscriptionPage() {
  return (
    <div className="cashier-page subscription-page">
      <SubscriptionPanel />
    </div>
  );
}

/** The free trial meter: how many of the free scans are left. */
function FreeScans({ billing }: { billing: ApiBilling }) {
  const { total, used, left } = billing.freeScans;
  return (
    <section className="subscription__trial">
      <div>
        <p>Free trial</p>
        <strong>
          {left} <small>of {total} free scans left</small>
        </strong>
        <span>
          Each new product filled in by itself after a scan uses one free scan. When they run out,
          the monthly subscription starts.
        </span>
      </div>
      <div
        className="subscription__meter"
        role="meter"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={left}
        aria-label="Free scans left"
      >
        <span style={{ width: `${total ? (left / total) * 100 : 0}%` }} />
      </div>
      <small>{used} used</small>
    </section>
  );
}

type Payment = ApiBilling['payments'][number];

/** Saves the receipt of a confirmed subscription payment as a PDF. */
function ReceiptButton({ payment }: { payment: Payment }) {
  const [saving, setSaving] = useState(false);
  const copy = useRef<HTMLDivElement>(null);
  const number = `SUB-${String(payment.id).padStart(5, '0')}`;

  useEffect(() => {
    if (!saving) return;
    const timer = window.setTimeout(() => {
      if (!copy.current) return setSaving(false);
      downloadPdf(copy.current, `Subscription receipt ${number}`)
        .catch(() => window.alert('The PDF could not be made. Please try again.'))
        .finally(() => setSaving(false));
    }, 60);
    return () => window.clearTimeout(timer);
  }, [saving, number]);

  return (
    <>
      <button
        className="cashier-view-button subscription__receipt-button"
        type="button"
        onClick={() => setSaving(true)}
        disabled={saving}
      >
        {saving ? 'Saving…' : 'Receipt (PDF)'}
      </button>
      {saving &&
        createPortal(
          <div className="pdf-render-root" ref={copy} aria-hidden="true">
            <SubscriptionReceipt payment={payment} number={number} />
          </div>,
          document.body,
        )}
    </>
  );
}

/** The receipt itself: who paid whom, how much, for which month, and the GCash reference. */
function SubscriptionReceipt({ payment, number }: { payment: Payment; number: string }) {
  const store = readStore();
  const contacts = developerProfile.contacts
    .filter((contact) => contact.label === 'Phone' || contact.label === 'Email')
    .map((contact) => contact.value)
    .join(' · ');
  const when = (iso: string) =>
    new Date(iso).toLocaleDateString('en-PH', { month: 'long', day: 'numeric', year: 'numeric' });
  const rows: Array<[string, string]> = [
    ['Received from', store.name],
    ['Amount', money(payment.amount)],
    ['For', 'Scanner API subscription: auto-fill details for new products'],
    [
      'Covers',
      payment.periodStart && payment.periodEnd
        ? period(payment.periodStart, payment.periodEnd)
        : monthName(payment.firstMonth),
    ],
    ['Paid by GCash on', when(payment.submittedAt)],
    ['GCash reference', payment.reference],
    ['Sent by', payment.submittedBy],
    ['Confirmed on', payment.decidedAt ? when(payment.decidedAt) : '—'],
  ];
  return (
    <article className="subscription-receipt">
      <header>
        <div>
          <h1>Acknowledgement Receipt</h1>
          <p>System subscription payment</p>
        </div>
        <div className="subscription-receipt__number">
          <span>Receipt no.</span>
          <strong>{number}</strong>
        </div>
      </header>
      <section className="subscription-receipt__paid">
        <span>PAID</span>
        <strong>{money(payment.amount)}</strong>
      </section>
      <dl>
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <footer>
        <p>
          Received by <b>{developerProfile.name}</b>, {developerProfile.role}
          <br />
          {contacts}
        </p>
        <small>
          This acknowledges payment for the system subscription. It is not a BIR official receipt
          and is not for the pharmacy's sales.
        </small>
      </footer>
    </article>
  );
}
