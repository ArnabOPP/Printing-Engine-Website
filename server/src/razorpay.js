// Razorpay online payments (UPI, cards, netbanking, wallets).
//
// How a payment goes:
//   1. The order is placed as usual (prices, coupon and total are worked out on the server).
//   2. The server asks Razorpay for a payment order for exactly that total (createOrder).
//   3. The customer pays in Razorpay's popup. Razorpay gives the browser a signature, and the server checks it with the
//      secret key (verifySignature) before marking the order paid. Razorpay also calls our webhook, which does the same
//      if the customer closed the page too soon (verifyWebhook).
// The key secret never leaves the server. Only the public key id is sent to the browser.
import crypto from 'node:crypto';

const env = () => ({
  keyId: process.env.RAZORPAY_KEY_ID || '',
  keySecret: process.env.RAZORPAY_KEY_SECRET || '',
  webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || '',
  base: (process.env.RAZORPAY_API_BASE || 'https://api.razorpay.com').replace(/\/$/, ''),
});

export const razorpayStatus = () => {
  const e = env();
  return { enabled: Boolean(e.keyId && e.keySecret), keyId: e.keyId, mode: e.keyId.startsWith('rzp_live_') ? 'live' : 'test', webhookReady: Boolean(e.webhookSecret) };
};

const fail = (message, status = 502) => Object.assign(new Error(message), { status, expose: true });

// Creates the payment order. `amount` is in paise (₹1 = 100).
export async function createOrder({ amount, receipt, notes }) {
  const e = env();
  if (!e.keyId || !e.keySecret) throw fail('Online payment is not set up yet.', 503);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 12000);
  try {
    const res = await fetch(`${e.base}/v1/orders`, {
      method: 'POST',
      signal: ctl.signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Basic ${Buffer.from(`${e.keyId}:${e.keySecret}`).toString('base64')}` },
      body: JSON.stringify({ amount, currency: 'INR', receipt, notes }),
    });
    const json = await res.json().catch(() => ({}));
    if (res.status === 401) throw fail('Razorpay rejected the keys. Check RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.');
    if (!res.ok || !json.id) {
      console.error('Razorpay order failed:', res.status, json?.error?.description || '');
      throw fail('We could not start the payment just now. Please try again in a minute.');
    }
    return { id: json.id, amount: json.amount, currency: json.currency };
  } catch (err) {
    if (err.name === 'AbortError') throw fail('Razorpay took too long to answer. Please try again.', 504);
    if (err.status) throw err;
    throw fail('We could not reach Razorpay. Please try again in a minute.');
  } finally {
    clearTimeout(timer);
  }
}

const same = (a, b) => {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// The browser's proof of payment: HMAC-SHA256 of "razorpay_order_id|razorpay_payment_id" with the key secret.
export function verifySignature(orderId, paymentId, signature) {
  const { keySecret } = env();
  if (!keySecret || !orderId || !paymentId || !signature) return false;
  return same(crypto.createHmac('sha256', keySecret).update(`${orderId}|${paymentId}`).digest('hex'), signature);
}

// Razorpay's webhook proof: HMAC-SHA256 of the raw request body with the webhook secret.
export function verifyWebhook(rawBody, signature) {
  const { webhookSecret } = env();
  if (!webhookSecret || !signature || !Buffer.isBuffer(rawBody)) return false;
  return same(crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex'), signature);
}
