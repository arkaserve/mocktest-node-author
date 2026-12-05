/* ══════════════════════════════════════════════════════════════════════════
   Cashfree payments → subscriptions.
   • Orders are created with the SERVER's price (src/config/plans.js) and tagged with user_id + plan.
   • A subscription is activated only when Cashfree itself reports the order PAID, the amount matches
     the server price, and this cashfree_order_id was not activated before (also enforced by a unique
     index in the database). Activation then reuses studentStore.syncPlan to stamp the plan on the user.
   Writes the existing `subscriptions` table (+ the 2 approved columns cashfree_order_id / _payment_id) and
   the `payment_transactions` history table (every order: created → paid / failed / cancelled / expired).
   History writes never block a payment: if the table is missing, a warning is logged and payment continues.
   ══════════════════════════════════════════════════════════════════════════ */
import { PLANS } from '../config/plans.js'
import { AccessError } from './accessStore.js'
import { log } from '../lib/log.js'

/** The successful payment if any, otherwise the most recent attempt (by payment_time), or null. */
const latestPayment = (payments) => {
  const list = Array.isArray(payments) ? payments : []
  const ok = list.find((p) => p.payment_status === 'SUCCESS')
  if (ok) return ok
  const t = (p) => Date.parse(p.payment_completion_time || p.payment_time || '') || 0
  return [...list].sort((a, b) => t(b) - t(a))[0] || null
}

/** Cashfree order status + latest payment status → our history status. */
export function historyStatus(orderStatus, paymentStatus) {
  if (orderStatus === 'PAID') return 'PAID'
  if (orderStatus === 'EXPIRED') return 'EXPIRED'
  if (orderStatus === 'TERMINATED' || orderStatus === 'TERMINATION_REQUESTED') return 'CANCELLED'
  if (paymentStatus === 'FAILED') return 'FAILED'
  if (paymentStatus === 'USER_DROPPED' || paymentStatus === 'CANCELLED') return 'CANCELLED'
  if (paymentStatus === 'PENDING' || paymentStatus === 'NOT_ATTEMPTED') return 'PENDING'
  return 'CREATED'
}

/**
 * Pure activation logic (deps injected → testable).
 * @returns {Promise<{status:'ok'|'pending'|'failed', plan?, userId?, user?, already?}>}
 */
export async function activateOrder({ cashfree, findByOrderId, insertSubscription, syncPlan, recordTxn = async () => {}, now = () => new Date() }, orderId) {
  const order = await cashfree.getOrder(orderId)
  const status = order.order_status

  let payment = null
  try { payment = latestPayment(await cashfree.getPayments(orderId)) } catch { /* informational only */ }
  const paymentInfo = payment ? {
    cf_payment_id: payment.cf_payment_id != null ? String(payment.cf_payment_id) : null,
    payment_method: payment.payment_group || null,
    failure_reason: payment.payment_status === 'SUCCESS' ? null : (payment.payment_message || null),
  } : {}

  if (status !== 'PAID') {
    await recordTxn({ order_id: orderId, status: historyStatus(status, payment?.payment_status), provider_status: status, ...paymentInfo })
    return { status: status === 'ACTIVE' ? 'pending' : 'failed', orderStatus: status }
  }

  const tags = order.order_tags || {}
  const userId = tags.user_id, planId = tags.plan, plan = PLANS[planId]
  if (!userId || !plan) throw new AccessError(400, 'Order is missing its plan / user')
  if (Number(order.order_amount) !== plan.amount || (order.order_currency || 'INR') !== plan.currency) {
    await recordTxn({ order_id: orderId, status: 'AMOUNT_MISMATCH', provider_status: status, ...paymentInfo })
    throw new AccessError(400, 'Paid amount does not match the plan price')
  }

  const existing = await findByOrderId(orderId)
  if (existing) {
    // verify + webhook both arrive: keep the history PAID but don't move paid_at to the later call
    await recordTxn({ order_id: orderId, status: 'PAID', provider_status: status, ...paymentInfo })
    return { status: 'ok', plan: planId, userId, already: true, user: await syncPlan(userId) }
  }

  const paymentId = payment?.payment_status === 'SUCCESS' ? payment.cf_payment_id ?? null : null

  const start = now()
  const end = new Date(start.getTime() + plan.days * 86_400_000)
  const inserted = await insertSubscription({
    user_id: userId, plan: planId, status: 'active', amount: plan.amount, currency: plan.currency,
    period_start: start.toISOString(), period_end: end.toISOString(),
    cashfree_order_id: orderId, cashfree_payment_id: paymentId != null ? String(paymentId) : null,
    created_at: start.toISOString(), updated_at: start.toISOString(),
  })
  // paid_at only from the call that actually activated the plan (the other one of verify/webhook just keeps PAID)
  await recordTxn({ order_id: orderId, status: 'PAID', provider_status: status, ...(inserted ? { paid_at: start.toISOString() } : {}), ...paymentInfo })
  return { status: 'ok', plan: planId, userId, already: !inserted, user: await syncPlan(userId) }
}

export function createPaymentStore({ supabase, cashfree, students }) {
  let warnedNoTable = false
  /** Insert/update one row of payment_transactions (keyed by order_id). Never throws. */
  async function recordTxn(row) {
    try {
      const { error } = await supabase.from('payment_transactions')
        .upsert({ ...row, updated_at: new Date().toISOString() }, { onConflict: 'order_id' })
      if (error) throw error
    } catch (e) {
      // Table missing → warn once (it would repeat on every payment). Any other error → always logged.
      const missing = ['42P01', 'PGRST205'].includes(e?.code) || /payment_transactions/.test(e?.message || '') && /does not exist|could not find/i.test(e?.message || '')
      if (missing && warnedNoTable) return
      if (missing) warnedNoTable = true
      log('payment.history_write_failed', { order: row.order_id, status: row.status, message: e?.message || String(e),
        ...(missing ? { hint: 'create the payment_transactions table in Supabase (payment_transactions.sql)' } : {}) })
    }
  }

  const deps = {
    cashfree,
    recordTxn,
    async findByOrderId(orderId) {
      const { data, error } = await supabase.from('subscriptions').select('id').eq('cashfree_order_id', orderId).limit(1)
      if (error) throw new AccessError(502, 'Could not read subscriptions — have the cashfree columns been added?')
      return data?.[0] || null
    },
    /** Returns true if inserted, false if another request inserted the same order first (unique index). */
    async insertSubscription(row) {
      const { error } = await supabase.from('subscriptions').insert(row)
      if (!error) return true
      if (error.code === '23505') return false
      throw new AccessError(502, 'Could not save the subscription')
    },
    syncPlan: (userId) => students.syncPlan(userId),
  }

  /** Customer details Cashfree requires (phone: from the profile; a placeholder if none is saved). */
  async function customerFor(userId) {
    const { data } = await supabase.auth.admin.getUserById(userId)
    const u = data?.user || {}
    let phone = String(u.user_metadata?.phone || u.phone || '').replace(/\D/g, '')
    if (phone.length === 12 && phone.startsWith('91')) phone = phone.slice(2)
    if (!/^[6-9]\d{9}$/.test(phone)) phone = '9999999999'
    return { customer_id: userId, customer_email: u.email || undefined, customer_phone: phone, customer_name: u.user_metadata?.full_name || undefined }
  }

  async function createOrder({ userId, planId, returnUrl, notifyUrl, client = 'web' }) {
    const plan = PLANS[planId]
    const orderId = `mt_${planId}_${userId.slice(0, 8)}_${Date.now()}`
    const customer = await customerFor(userId)
    const order = await cashfree.createOrder({
      order_id: orderId,
      order_amount: plan.amount,
      order_currency: plan.currency,
      customer_details: customer,
      order_meta: { return_url: returnUrl.replace('ORDER_ID', '{order_id}'), ...(notifyUrl ? { notify_url: notifyUrl } : {}) },
      order_note: `MockTest ${plan.label} plan (${plan.days} days)`,
      order_tags: { user_id: userId, plan: planId },
    })
    await recordTxn({
      order_id: order.order_id, user_id: userId, user_email: customer.customer_email || null, plan: planId,
      amount: plan.amount, currency: plan.currency, provider: 'cashfree', mode: cashfree.mode, client,
      status: 'CREATED', provider_status: order.order_status || 'ACTIVE', created_at: new Date().toISOString(),
    })
    return { order_id: order.order_id, payment_session_id: order.payment_session_id, mode: cashfree.mode }
  }

  return {
    mode: cashfree.mode,
    createOrder,
    getOrder: (orderId) => cashfree.getOrder(orderId),
    activate: (orderId) => activateOrder(deps, orderId),
    verifyWebhook: (raw, ts, sig) => cashfree.verifyWebhook(raw, ts, sig),
  }
}
