import crypto from 'node:crypto'
import { Router } from 'express'
import rateLimit from 'express-rate-limit'
import { z } from 'zod'
import { PLAN_IDS } from '../config/plans.js'
import { CashfreeError } from '../services/cashfree.js'
import { log } from '../lib/log.js'

const orderSchema = z.object({
  plan: z.enum(PLAN_IDS, { errorMap: () => ({ message: 'Unknown plan' }) }),   // price comes from the server
  client: z.enum(['web', 'app']).optional(),                                    // 'app' = Android/iOS (checkout in a browser tab)
})
const ORDER_ID = /^mt_[a-z]+_[0-9a-f]{8}_\d+$/
const verifySchema = z.object({ order_id: z.string().regex(ORDER_ID, 'Invalid order id') })
const checkoutSchema = z.object({ session: z.string().regex(/^[A-Za-z0-9_\-.]{10,600}$/), mode: z.enum(['sandbox', 'production']) })

const page = (title, body, head = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>${head}
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f8fafc;
font-family:system-ui,-apple-system,'Segoe UI',sans-serif;color:#111827;text-align:center;padding:24px;box-sizing:border-box}
.c{max-width:360px}.m{width:52px;height:52px;border-radius:14px;background:#F06535;color:#fff;font-weight:900;
display:flex;align-items:center;justify-content:center;margin:0 auto 16px}h1{font-size:20px;margin:0 0 8px}p{color:#6b7280;margin:0;line-height:1.5}</style>
</head><body><div class="c"><div class="m">MT</div>${body}</div></body></html>`

/**
 * Cashfree payments — /api/payments/cashfree/*.
 * `payments` is null when the Cashfree keys are not configured → 503, and the website/app fall back to Stripe (Python).
 * The app (client: 'app') pays in a browser tab: GET /cashfree/checkout → Cashfree → /cashfree/return.
 */
export function paymentRoutes({ auth, payments, config }) {
  const r = Router()
  const limit = (n) => rateLimit({ windowMs: 15 * 60_000, limit: n, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Too many payment requests — please wait a few minutes.' } })
  const notConfigured = (res) => res.status(503).json({ error: 'Cashfree is not configured on the server', code: 'CASHFREE_OFF' })
  const upstream = (res, e) => res.status(e instanceof CashfreeError ? 502 : (e.status || 500)).json({ error: e.message || 'Payment error', code: 'CASHFREE_ERROR' })

  r.post('/cashfree/order', limit(20), auth.requireAuth, async (req, res) => {
    if (!payments) return notConfigured(res)
    const p = orderSchema.safeParse(req.body)
    if (!p.success) return res.status(400).json({ error: p.error.issues?.[0]?.message || 'Invalid request' })
    const origin = req.get('origin')
    const site = origin && config.allowedOrigins.includes(origin) ? origin : config.allowedOrigins[0]
    const serverUrl = `${req.protocol}://${req.get('host')}`
    // Website: Cashfree returns to the site, which verifies the order. App: checkout runs in a browser tab, so
    // Cashfree returns to this server's "go back to the app" page; the app verifies when the tab closes.
    const returnUrl = p.data.client === 'app'
      ? `${serverUrl}${req.baseUrl}/cashfree/return?order_id=ORDER_ID`
      : `${site}/?sub=cf&order_id=ORDER_ID`
    try {
      const out = await payments.createOrder({
        userId: req.user.id, planId: p.data.plan, client: p.data.client || 'web',
        returnUrl,
        notifyUrl: req.secure ? `${serverUrl}${req.baseUrl}/cashfree/webhook` : undefined,   // Cashfree needs https
      })
      log('payment.cashfree_order', { user: req.user.email, plan: p.data.plan, order: out.order_id, mode: out.mode })
      res.json(out)
    } catch (e) { log('payment.cashfree_order_failed', { user: req.user.email, message: e.message }); upstream(res, e) }
  })

  r.post('/cashfree/verify', limit(60), auth.requireAuth, async (req, res) => {
    if (!payments) return notConfigured(res)
    const p = verifySchema.safeParse(req.body)
    if (!p.success) return res.status(400).json({ error: p.error.issues?.[0]?.message || 'Invalid request' })
    try {
      const order = await payments.getOrder(p.data.order_id)
      if (order?.order_tags?.user_id !== req.user.id) return res.status(403).json({ error: 'This order belongs to another account' })
      const out = await payments.activate(p.data.order_id)
      log('payment.cashfree_verify', { user: req.user.email, order: p.data.order_id, status: out.status, already: out.already })
      if (out.status === 'ok') return res.json({ ok: true, plan: out.plan, user: out.user })
      res.json(out.status === 'pending' ? { pending: true } : { failed: true, orderStatus: out.orderStatus })
    } catch (e) { log('payment.cashfree_verify_failed', { user: req.user.email, message: e.message }); upstream(res, e) }
  })

  // App checkout page (opened in a browser tab by the Android/iOS app): loads Cashfree's SDK and starts the
  // checkout for a payment session the app got from POST /cashfree/order. No sign-in needed — the session id
  // only allows paying for that one order, and the plan is activated only after the server checks it is PAID.
  r.get('/cashfree/checkout', limit(60), (req, res) => {
    if (!payments) return notConfigured(res)
    const p = checkoutSchema.safeParse(req.query)
    if (!p.success) return res.status(400).type('html').send(page('Invalid link', '<h1>Invalid payment link</h1><p>Go back to the MockTest app and try again.</p>'))
    const nonce = crypto.randomBytes(16).toString('base64')
    res.setHeader('Content-Security-Policy', [
      "default-src 'none'", `script-src 'nonce-${nonce}' https://*.cashfree.com`, "style-src 'unsafe-inline'",
      "connect-src https://*.cashfree.com", "frame-src https://*.cashfree.com", "img-src https: data:", "base-uri 'none'",
    ].join('; '))
    res.setHeader('Cache-Control', 'no-store')
    const cfg = JSON.stringify({ paymentSessionId: p.data.session, mode: p.data.mode }).replace(/</g, '\\u003c')
    res.type('html').send(page('MockTest payment', '<h1>Opening secure payment…</h1><p id="s">Please wait — Cashfree checkout is loading.</p>',
      `<script nonce="${nonce}" src="https://sdk.cashfree.com/js/v3/cashfree.js"></script>
<script nonce="${nonce}">window.addEventListener('load',function(){var c=${cfg};
try{Cashfree({mode:c.mode}).checkout({paymentSessionId:c.paymentSessionId,redirectTarget:'_self'}).then(function(r){
if(r&&r.error){document.getElementById('s').textContent='Payment could not start: '+(r.error.message||'error')+'. Close this tab and try again.'}})}
catch(e){document.getElementById('s').textContent='Payment could not start. Close this tab and try again.'}});</script>`))
  })

  // Where Cashfree sends the app's browser tab after paying. The app checks the order itself when the tab closes.
  r.get('/cashfree/return', (req, res) => {
    const orderOk = ORDER_ID.test(String(req.query.order_id || ''))
    res.setHeader('Cache-Control', 'no-store')
    res.type('html').send(page('MockTest payment', orderOk
      ? '<h1>Payment finished</h1><p>Close this tab to go back to the MockTest app — your plan is activated there.</p>'
      : '<h1>Back to MockTest</h1><p>Close this tab to return to the app.</p>'))
  })

  // Cashfree → server. Signed with the secret key over the RAW body (kept by express.json's verify in app.js).
  r.post('/cashfree/webhook', async (req, res) => {
    if (!payments) return notConfigured(res)
    if (!payments.verifyWebhook(req.rawBody, req.get('x-webhook-timestamp'), req.get('x-webhook-signature'))) {
      log('payment.cashfree_webhook_bad_signature', {})
      return res.status(401).json({ error: 'Invalid signature' })
    }
    const type = req.body?.type || ''
    const orderId = req.body?.data?.order?.order_id
    if (!/PAYMENT_SUCCESS/.test(type) || !orderId) return res.json({ ok: true, ignored: type })
    try {
      const out = await payments.activate(orderId)                       // re-checks the order with Cashfree
      log('payment.cashfree_webhook', { order: orderId, status: out.status, already: out.already })
      res.json({ ok: true })
    } catch (e) { log('payment.cashfree_webhook_failed', { order: orderId, message: e.message }); res.status(500).json({ error: 'retry' }) }   // Cashfree retries
  })

  return r
}
