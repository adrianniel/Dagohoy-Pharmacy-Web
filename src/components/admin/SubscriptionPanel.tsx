import { FormEvent, useCallback, useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { notifyBillingChanged, useBilling } from '../../services/useBilling';
import { API_BASE_URL } from '../../services/apiClient';
import { getBilling, submitBillingPayment, type ApiBilling } from '../../services/storeApi';
import { ErrorState } from '../ErrorState';
import { LoadingState } from '../LoadingState';
import { useToast } from '../toast';
import { developerProfile } from '../landing/content';

/*
 * The owner's monthly Scanner API subscription: it only pays for auto-filling a new product's
 * details when it is scanned. Scanning, searching and selling always work, paid or not. One fixed
 * fee due on the same day each month (the server's due day, e.g. the 13th). Each GCash payment
 * pays one month (the oldest unpaid one). It opens 3 days before the due day; 7 days after it an
 * unpaid month pauses the auto-fill.
 */

/** 1st, 2nd, 3rd, 13th, 21st… */
const ordinal = (day: number) => {
  const tens = day % 100;
  const suffix =
    tens >= 11 && tens <= 13
      ? 'th'
      : (({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[day % 10] ?? 'th');
  return `${day}${suffix}`;
};

const money = (amount: number) =>
  new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP' }).format(amount);
const monthName = (month: string) =>
  new Date(`${month}-01T00:00:00`).toLocaleDateString('en-PH', { month: 'long', year: 'numeric' });
const dayName = (day: string) =>
  new Date(`${day}T00:00:00`).toLocaleDateString('en-PH', { month: 'long', day: 'numeric' });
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
      const sent = await submitBillingPayment(reference);
      setReference('');
      showToast(`Payment for ${monthName(sent.firstMonth)} sent for checking.`);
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
  const [paying, ...after] = billing.unpaidMonths;
  return (
    <div className="subscription">
      <section className={`subscription__plan is-${status.tone}`}>
        <div>
          <p>Scanner API: auto-fill details for new products</p>
          <strong>
            {money(billing.fee)} <small>/ month · due every {ordinal(billing.dueDay ?? 1)}</small>
          </strong>
          {billing.paidThrough && <span>Paid through {monthName(billing.paidThrough)}.</span>}
          {billing.status === 'not_started' && billing.startMonth && (
            <span>
              First payment: {money(billing.fee)} due on{' '}
              {dayName(`${billing.startMonth}-${String(billing.dueDay ?? 1).padStart(2, '0')}`)},{' '}
              {billing.startMonth.slice(0, 4)}.
            </span>
          )}
        </div>
        <em>{status.label}</em>
      </section>

      <section className="subscription__history">
        <h4>What the subscription covers</h4>
        <p className="register-empty">
          Scanning barcodes, searching and selling always work, paid or not. The subscription only
          pays for the Scanner API: when you scan a new product, its name and details are filled in
          by themselves. If it is not paid, you type those details in yourself.
        </p>
        <p className="register-empty">
          To end the Scanner API subscription (auto-fill details for new products), let the
          developer know: {developerProfile.name},{' '}
          {developerProfile.contacts
            .filter((contact) => contact.label === 'Phone' || contact.label === 'Email')
            .map((contact, index) => (
              <span key={contact.label}>
                {index > 0 && ' or '}
                <a href={contact.href}>{contact.value}</a>
              </span>
            ))}
          .
        </p>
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
              <small>For {monthName(paying)}</small>
            </p>
            {after.length > 0 && (
              <p className="subscription__more" role="note">
                {after.length + 1} months are unpaid. Pay {money(billing.fee)} once for each month:
                after this one, scan and pay again for {after.map(monthName).join(', ')}.
              </p>
            )}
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
          <table className="stock-index__table">
            <thead>
              <tr>
                <th>Sent</th>
                <th>For</th>
                <th>Reference</th>
                <th>Amount</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {billing.payments.map((payment) => (
                <tr key={payment.id}>
                  <td>{new Date(payment.submittedAt).toLocaleDateString('en-PH')}</td>
                  <td>{monthName(payment.firstMonth)}</td>
                  <td>{payment.reference}</td>
                  <td>{money(payment.amount)}</td>
                  <td>
                    <span className={`subscription__chip is-${payment.status}`}>
                      {PAYMENT_STATUS[payment.status]}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="register-empty">
          This is a payment record for the system subscription, not a BIR receipt. A payment marked
          "Not found" did not arrive with that reference: check the number and send it again.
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
  const count = billing.unpaidMonths.length;
  const several = count > 1 ? ` ${count} months unpaid: pay ${fee} once for each month.` : '';
  let tone = 'is-soon';
  let title = 'Subscription due soon';
  let text = '';
  if (billing.status === 'upcoming') {
    text = `Reminder: the ${fee} subscription for ${monthName(oldest)} is due on ${dayName(
      billing.dueDate ?? `${oldest}-01`,
    )}. Pay early to keep new products filling in by themselves when scanned.`;
  } else if (billing.status === 'due') {
    tone = 'is-due';
    title = ranOutNow ? `Your ${scans.total} free scans are used up` : 'Subscription due now';
    text =
      (ranOutNow ? `Pay ${fee} to keep auto-fill for new products. ` : '') +
      `The ${fee} subscription for ${monthName(oldest)} is due. Pay by ${lastDay(
        billing.pauseDate ?? '',
      )}: auto-fill for new products pauses on ${dayName(billing.pauseDate ?? '')}. Scanning and selling still work.${several}`;
  } else {
    tone = 'is-late';
    title = 'Auto-fill for new products is paused';
    text = `The subscription for ${monthName(
      oldest,
    )} is not paid, so scanning a new product no longer fills in its details: type them in yourself. Scanning, searching and selling still work.${several}`;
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
