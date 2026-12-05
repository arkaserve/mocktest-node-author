// Run with: npm test   (node:test — no extra dependencies, no real Supabase / API needed)
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createApp } from '../src/app.js'
import { AccessError } from '../src/services/accessStore.js'
import { domainOfExam } from '../src/config/domains.js'
import { buildSubscribers, pickCurrent, createSubscriptionStore } from '../src/services/subscriptionStore.js'

// ── fakes ──────────────────────────────────────────────────────────────────
const USERS = {
  'tok-super':   { id: '00000000-0000-4000-8000-000000000001', email: 'boss@arkaserve.com',   access: { role: 'super_admin', domains: ['banking', 'ssc'] } },
  'tok-banking': { id: '00000000-0000-4000-8000-000000000002', email: 'bank@arkaserve.com',   access: { role: 'admin', domains: ['banking'] } },
  'tok-student': { id: '00000000-0000-4000-8000-000000000003', email: 'kid@gmail.com',        access: { role: 'student', domains: [] } },
  'tok-temp':    { id: '00000000-0000-4000-8000-000000000004', email: 'temp@arkaserve.com', temp: true, access: { role: 'admin', domains: ['banking'] } },
}
const calls = []
const store = {
  getUserFromToken: async (t) => USERS[t] ? { id: USERS[t].id, email: USERS[t].email, app_metadata: { must_change_password: !!USERS[t].temp } } : null,
  setPermanentPassword: async (u, p) => { calls.push(['pw', u.email, p]); return { ok: true } },
  sendPasswordReset: async (email, redirectTo) => { calls.push(['reset-student', email, redirectTo]); return { sent: true } },
  sendAdminPasswordReset: async (email, redirectTo) => { calls.push(['reset', email, redirectTo]); return { sent: email.endsWith('@arkaserve.com') } },
  getAccess: async (u) => Object.values(USERS).find((x) => x.id === u.id).access,
  listAdmins: async () => [{ email: 'bank@arkaserve.com', role: 'admin', domains: ['banking'] }],
  searchUsers: async () => [],
  grantAdmin: async (_a, d) => { calls.push(['grant', d]); return { ...d, userId: 'x', role: 'admin', created: true } },
  createAdmin: async (_a, d) => { calls.push(['create', d]); return { userId: 'n', email: d.email, role: 'admin', domains: d.domains, created: true } },
  updateDomains: async () => ({}),
  revokeAdmin: async () => ({}),
}
const FLAGGED = [{ id: 'q-bank', exam: 'sbi_po_prelims' }, { id: 'q-ssc', exam: 'ssc_cgl_tier1' }]
const mainApi = {
  get: async (url) => {
    calls.push(['GET', url])
    if (url === '/admin/flagged') return { status: 200, data: { flagged: FLAGGED } }
    if (url === '/admin/stats') return { status: 200, data: { exams: [{ exam_id: 'bank_po_prelims' }, { exam_id: 'ssc_cgl_tier1' }] } }
    return { status: 200, data: {} }
  },
  request: async ({ method, url, data }) => { calls.push([method.toUpperCase(), url, data]); return { status: 200, data: { ok: true } } },
}
// fake auth service: password "good" works; tokens are the USERS keys above
const byEmail = (e) => Object.entries(USERS).find(([, u]) => u.email === e)
const authService = {
  login: async (email, password) => {
    const hit = byEmail(email); if (!hit || password !== 'good') throw new AccessError(401, 'Invalid email or password')
    return { session: { access_token: hit[0], refresh_token: 'rt-' + hit[0], expires_at: 9999999999 }, user: { id: hit[1].id, email, app_metadata: {} } }
  },
  revoke: async (t, scope) => { calls.push(['revoke', t, scope]) },
  refresh: async (rt) => { if (!rt.startsWith('rt-tok-')) throw new AccessError(401, 'Session expired — please sign in again'); return { session: { access_token: rt.slice(3), refresh_token: rt, expires_at: 1 }, user: {} } },
  userFromToken: async (t) => USERS[t] ? { id: USERS[t].id, email: USERS[t].email, user_metadata: { full_name: 'X' }, app_metadata: {} } : null,
  oauthStart: async (provider, o) => { calls.push(['oauth-start', provider, o.returnTo, o.callbackUrl]); return { url: 'https://example.supabase.co/auth/v1/authorize?provider=' + provider, cookie: 'SEALED' } },
  oauthCallback: async (code, cookie) => {
    if (cookie === 'SEALED-APP') return { code: 'C'.repeat(40), returnTo: 'app' }
    if (cookie !== 'SEALED') throw new AccessError(400, 'Sign-in expired'); return { code: 'C'.repeat(40), returnTo: 'http://localhost:3000/dashboard' }
  },
  returnToFromCookie: (cookie) => (cookie === 'SEALED-APP' ? 'app' : cookie === 'SEALED' ? 'http://localhost:3000/dashboard' : null),
  redeem: async (code) => { if (code !== 'C'.repeat(40)) throw new AccessError(400, 'Sign-in link expired'); return { session: { access_token: 'tok-student', refresh_token: 'rt-tok-student' }, user: { id: USERS['tok-student'].id, email: 'kid@gmail.com', app_metadata: {} } } },
}
// fake student store: records what the routes pass in
const students = new Proxy({}, { get: (_t, name) => async (...args) => {
  calls.push(['students.' + String(name), ...args])
  if (name === 'listResults') return [{ id: 'r1' }]
  if (name === 'currentAffairs') return [{ id: 'ca1' }]
  if (name === 'currentAffairsCount') return 7
  if (name === 'previousPapers') return [{ id: 'pp1' }]
  if (name === 'saveAvatar') return { url: 'https://x/avatar.png', user: {} }
  return { ok: true, user: { id: args[0] } }
} })
// fake Cashfree payments (real webhook signature check with a test secret)
import { createCashfree } from '../src/services/cashfree.js'
const cfReal = createCashfree({ appId: 'x', secret: 'whsec_test', env: 'sandbox' }, async () => { throw new Error('no network in tests') })
const ORDERS = {}
const payments = {
  mode: 'sandbox',
  createOrder: async (o) => { calls.push(['cf-create', o]); const id = 'mt_' + o.planId + '_' + o.userId.slice(0, 8) + '_1700000000000'; ORDERS[id] = { order_tags: { user_id: o.userId, plan: o.planId } }; return { order_id: id, payment_session_id: 'sess_123', mode: 'sandbox' } },
  getOrder: async (id) => ORDERS[id] || { order_tags: {} },
  activate: async (id) => { calls.push(['cf-activate', id]); return { status: 'ok', plan: ORDERS[id]?.order_tags?.plan, user: { id: 'u' } } },
  verifyWebhook: (raw, ts, sig) => cfReal.verifyWebhook(raw, ts, sig),
}
const subscriptions = {
  listSubscribers: async () => ({ subscribers: [{ id: 'u1', plan: 'pro' }], writable: false }),
  updateSubscription: async (id, c) => { calls.push(['sub', id, c]); return { userId: id, action: 'update' } },
}
const config = { allowedOrigins: ['http://localhost:3000'] }

let server, base
before(async () => {
  server = createApp({ store, subscriptions, authService, students, payments, mainApi, config }).listen(0)
  await new Promise((r) => server.once('listening', r))
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => server.close())

const call = (path, { token, method = 'GET', body } = {}) => fetch(base + path, {
  method,
  headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
  body: body ? JSON.stringify(body) : undefined,
})

// ── tests ──────────────────────────────────────────────────────────────────
test('domains: exam ids map to the right category', () => {
  assert.equal(domainOfExam('sbi_po_prelims'), 'banking')
  assert.equal(domainOfExam('rrb_office_assistant_prelims'), 'banking')
  assert.equal(domainOfExam('rrb_ntpc_cbt1'), 'railway')
  assert.equal(domainOfExam('ap_eamcet_engg'), 'state')
  assert.equal(domainOfExam('ap_calc_ab'), 'us')
  assert.equal(domainOfExam('lic_aao_pre'), 'insurance')
  assert.equal(domainOfExam('nonsense'), null)
})

test('health works without auth', async () => {
  const r = await call('/health'); assert.equal(r.status, 200)
})

test('no token → 401, bad token → 401', async () => {
  assert.equal((await call('/api/me/access')).status, 401)
  assert.equal((await call('/api/me/access', { token: 'nope' })).status, 401)
})

test('/api/me/access returns role, domains, modules', async () => {
  const r = await call('/api/me/access', { token: 'tok-banking' })
  const j = await r.json()
  assert.equal(j.role, 'admin'); assert.deepEqual(j.domains, ['banking'])
  assert.deepEqual(j.modules, ['exams', 'write', 'upload', 'flagged'])
})

test('only super admins can manage access', async () => {
  assert.equal((await call('/api/access/admins', { token: 'tok-banking' })).status, 403)
  assert.equal((await call('/api/access/admins', { token: 'tok-student' })).status, 403)
  assert.equal((await call('/api/access/admins', { token: 'tok-super' })).status, 200)
})

test('grant validates email and domains', async () => {
  assert.equal((await call('/api/access/admins', { token: 'tok-super', method: 'POST', body: { email: 'x', domains: ['banking'] } })).status, 400)
  assert.equal((await call('/api/access/admins', { token: 'tok-super', method: 'POST', body: { email: 'a@b.com', domains: ['mars'] } })).status, 400)
  assert.equal((await call('/api/access/admins', { token: 'tok-super', method: 'POST', body: { email: 'a@b.com', domains: [] } })).status, 400)
  const ok = await call('/api/access/admins', { token: 'tok-super', method: 'POST', body: { email: 'a@b.com', domains: ['ssc', 'ssc'] } })
  assert.equal(ok.status, 201)
  assert.deepEqual(calls.find((c) => c[0] === 'grant')[1], { email: 'a@b.com', domains: ['ssc'] })
})

test('students cannot use admin endpoints', async () => {
  assert.equal((await call('/api/admin/stats', { token: 'tok-student' })).status, 403)
})

test('domain admin: own-domain approve is forwarded unchanged', async () => {
  const r = await call('/api/admin/approve/q-bank', { token: 'tok-banking', method: 'PUT', body: {} })
  assert.equal(r.status, 200)
  assert.ok(calls.some((c) => c[0] === 'PUT' && c[1] === '/admin/approve/q-bank'))
})

test('domain admin: other-domain approve / write / seed → 403 and NOT forwarded', async () => {
  assert.equal((await call('/api/admin/approve/q-ssc', { token: 'tok-banking', method: 'PUT', body: {} })).status, 403)
  assert.equal((await call('/api/admin/question', { token: 'tok-banking', method: 'POST', body: { exam: 'ssc_cgl_tier1' } })).status, 403)
  assert.equal((await call('/api/admin/seed/ssc_cgl_tier1', { token: 'tok-banking', method: 'POST', body: {} })).status, 403)
  assert.ok(!calls.some((c) => c[1] === '/admin/approve/q-ssc' || c[1] === '/admin/seed/ssc_cgl_tier1'))
})

test('domain admin: lists are filtered to their domains', async () => {
  const f = await (await call('/api/admin/flagged', { token: 'tok-banking' })).json()
  assert.deepEqual(f.flagged.map((q) => q.id), ['q-bank'])
  const s = await (await call('/api/admin/stats', { token: 'tok-banking' })).json()
  assert.deepEqual(s.exams.map((e) => e.exam_id), ['bank_po_prelims'])
})

test('Current Affairs is super-admin only', async () => {
  assert.equal((await call('/api/admin/run-ca', { token: 'tok-banking', method: 'POST', body: {} })).status, 403)
  assert.equal((await call('/api/admin/run-ca', { token: 'tok-super', method: 'POST', body: {} })).status, 200)
})

test('super admin can act on any domain', async () => {
  assert.equal((await call('/api/admin/approve/q-ssc', { token: 'tok-super', method: 'PUT', body: {} })).status, 200)
})

// ── Users & Subscriptions ──────────────────────────────────────────────────
const U1 = '00000000-0000-4000-8000-0000000000a1'

test('subscriptions: super admin only', async () => {
  assert.equal((await call('/api/subscriptions')).status, 401)
  assert.equal((await call('/api/subscriptions', { token: 'tok-banking' })).status, 403)
  assert.equal((await call('/api/subscriptions', { token: 'tok-student' })).status, 403)
  assert.equal((await call(`/api/subscriptions/${U1}`, { token: 'tok-banking', method: 'PATCH', body: { plan: 'pro' } })).status, 403)
  const r = await call('/api/subscriptions', { token: 'tok-super' })
  assert.equal(r.status, 200)
  assert.equal((await r.json()).subscribers[0].plan, 'pro')
})

test('subscriptions: PATCH validates input before touching the store', async () => {
  const before = calls.filter((c) => c[0] === 'sub').length
  const bad = async (path, body) => (await call(path, { token: 'tok-super', method: 'PATCH', body })).status
  assert.equal(await bad('/api/subscriptions/not-a-uuid', { plan: 'pro' }), 400)
  assert.equal(await bad(`/api/subscriptions/${U1}`, { plan: 'gold' }), 400)
  assert.equal(await bad(`/api/subscriptions/${U1}`, { plan: 'trial' }), 400)
  assert.equal(await bad(`/api/subscriptions/${U1}`, { status: 'deleted' }), 400)
  assert.equal(await bad(`/api/subscriptions/${U1}`, { expiryDate: '12/01/2026' }), 400)
  assert.equal(await bad(`/api/subscriptions/${U1}`, { startDate: '2026-12-10', expiryDate: '2026-12-01' }), 400)
  assert.equal(await bad(`/api/subscriptions/${U1}`, { amount: 0 }), 400)          // unknown fields rejected
  assert.equal(calls.filter((c) => c[0] === 'sub').length, before)
  const ok = await call(`/api/subscriptions/${U1}`, { token: 'tok-super', method: 'PATCH', body: { plan: 'ultimate', expiryDate: '2027-01-31' } })
  assert.equal(ok.status, 200)
  assert.deepEqual(calls.at(-1), ['sub', U1, { plan: 'ultimate', expiryDate: '2027-01-31' }])
})

test('subscriptions: list merges users, profiles and rows; trial users only while in trial', () => {
  const now = Date.parse('2026-11-16T12:00:00Z')
  const users = [
    { id: 'a', email: 'paid@x.com', created_at: '2026-01-01T00:00:00Z', last_sign_in_at: '2026-11-15T00:00:00Z' },
    { id: 'b', email: 'trial@x.com', created_at: '2026-11-14T00:00:00Z' },
    { id: 'c', email: 'old@x.com', created_at: '2026-10-01T00:00:00Z' },
  ]
  const profiles = [{ id: 'a', full_name: 'Paid Person', phone: '99999' }]
  const subs = [
    { id: 's1', user_id: 'a', plan: 'basic', status: 'active', amount: 199, period_start: '2026-06-01T00:00:00Z', period_end: '2026-07-01T00:00:00Z' },
    { id: 's2', user_id: 'a', plan: 'pro', status: 'active', amount: 499, period_start: '2026-11-01T00:00:00Z', period_end: '2026-12-01T00:00:00Z' },
  ]
  const list = buildSubscribers({ users, profiles, subs, now })
  assert.deepEqual(list.map((u) => u.id), ['a', 'b'])                       // c: trial over, never paid → hidden
  assert.equal(list[0].name, 'Paid Person'); assert.equal(list[0].plan, 'pro'); assert.equal(list[0].subscriptionId, 's2')
  assert.equal(list[0].source, 'paid')
  assert.equal(list[1].plan, 'trial'); assert.equal(list[1].name, 'trial'); assert.equal(list[1].subscriptionId, null)
  assert.equal(pickCurrent([{ id: 1, status: 'suspended', period_end: '2027' }, { id: 2, status: 'active', period_end: '2026' }]).id, 2)
})

test('subscriptions: writes are refused when ALLOW_SUBSCRIPTION_WRITES is off (no DB call)', async () => {
  let touched = false
  const fakeSb = new Proxy({}, { get: () => { touched = true; return () => ({}) } })
  const s = createSubscriptionStore(fakeSb, { allowSubscriptionWrites: false })
  await assert.rejects(s.updateSubscription(U1, { plan: 'pro' }), (e) => e.status === 403)
  assert.equal(touched, false)
})

// ── Create admin account (super admin sets the password) ───────────────────
test('create admin: super admin only, validated, password never echoed', async () => {
  const body = { name: 'Bank Admin', email: 'New.Admin@Arkaserve.com', password: 'secret123', domains: ['banking'] }
  assert.equal((await call('/api/access/admins/create', { token: 'tok-banking', method: 'POST', body })).status, 403)
  assert.equal((await call('/api/access/admins/create', { token: 'tok-student', method: 'POST', body })).status, 403)
  const bad = async (b) => (await call('/api/access/admins/create', { token: 'tok-super', method: 'POST', body: { ...body, ...b } })).status
  assert.equal(await bad({ password: 'short1' }), 400)
  assert.equal(await bad({ password: 'onlyletters' }), 400)
  assert.equal(await bad({ email: 'nope' }), 400)
  assert.equal(await bad({ name: '' }), 400)
  assert.equal(await bad({ domains: [] }), 400)
  assert.ok(!calls.some((c) => c[0] === 'create'))
  const r = await call('/api/access/admins/create', { token: 'tok-super', method: 'POST', body })
  assert.equal(r.status, 201)
  assert.ok(!JSON.stringify(await r.json()).includes('secret123'))
  assert.deepEqual(calls.find((c) => c[0] === 'create')[1], { ...body, email: 'new.admin@arkaserve.com' })
})

// ── Temporary password → admin must set a permanent one ────────────────────
test('temporary password: admin panel blocked until a new password is set', async () => {
  const me = await (await call('/api/me/access', { token: 'tok-temp' })).json()
  assert.equal(me.mustChangePassword, true)
  const blocked = await call('/api/admin/stats', { token: 'tok-temp' })
  assert.equal(blocked.status, 403)
  assert.equal((await blocked.json()).code, 'PASSWORD_CHANGE_REQUIRED')
  assert.equal((await call('/api/admin/stats', { token: 'tok-banking' })).status, 200)          // normal admin unaffected
  assert.equal((await (await call('/api/me/access', { token: 'tok-banking' })).json()).mustChangePassword, false)
})

test('temporary password: set-password validates and is only for flagged accounts', async () => {
  const pw = (token, password) => call('/api/me/password', { token, method: 'POST', body: { password } })
  assert.equal((await pw(undefined, 'newpass123')).status, 401)
  assert.equal((await pw('tok-banking', 'newpass123')).status, 400)          // not on a temporary password
  assert.equal((await pw('tok-temp', 'short1')).status, 400)
  assert.equal((await pw('tok-temp', 'lettersonly')).status, 400)
  assert.ok(!calls.some((c) => c[0] === 'pw'))
  assert.equal((await pw('tok-temp', 'MyNewPass2026')).status, 200)
  assert.deepEqual(calls.find((c) => c[0] === 'pw'), ['pw', 'temp@arkaserve.com', 'MyNewPass2026'])
})


// ── Forgot password (admin accounts only, same answer for everyone) ────────
test('forgot password: same message for admin and non-admin, validated, uses an allowed origin', async () => {
  const send = (email, origin) => fetch(base + '/api/auth/forgot-password', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) }, body: JSON.stringify({ email }) })
  const a = await send('Bank@Arkaserve.com', 'http://localhost:3000')
  const b = await send('kid@gmail.com', 'https://evil.example')
  assert.equal(a.status, 200); assert.equal(b.status, 200)
  assert.equal((await a.json()).message, (await b.json()).message)          // no way to tell admins apart
  const resets = calls.filter((c) => c[0] === 'reset')
  assert.deepEqual(resets[0], ['reset', 'bank@arkaserve.com', 'http://localhost:3000'])
  assert.deepEqual(resets[1], ['reset', 'kid@gmail.com', 'http://localhost:3000'])  // unknown origin → first allowed origin
  assert.equal((await send('not-an-email')).status, 400)
})

test('forgot password: rate limited to 5 per 15 minutes', async () => {
  let last
  for (let i = 0; i < 6; i++) last = await fetch(base + '/api/auth/forgot-password', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'x@y.com' }) })
  assert.equal(last.status, 429)
})

// ── Reset link ("recovery" sign-in) may set a new password ─────────────────
import { tokenAuthMethods } from '../src/middleware/auth.js'
test('recovery sign-in (amr=recovery) may set a new password; normal sign-in may not', async () => {
  const jwt = (amr) => `h.${Buffer.from(JSON.stringify({ amr })).toString('base64url')}.s`
  const recTok = jwt([{ method: 'recovery', timestamp: 1 }])
  const pwTok = jwt([{ method: 'password', timestamp: 1 }])
  assert.deepEqual(tokenAuthMethods(recTok), ['recovery'])
  assert.deepEqual(tokenAuthMethods('not-a-jwt'), [])
  const bank = USERS['tok-banking']
  USERS[recTok] = { ...bank }; USERS[pwTok] = { ...bank }
  const set = (token) => call('/api/me/password', { token, method: 'POST', body: { password: 'Recover2026' } })
  assert.equal((await set(pwTok)).status, 400)                                  // already has a password
  assert.equal((await set(recTok)).status, 200)
  assert.deepEqual(calls.filter((c) => c[0] === 'pw').at(-1), ['pw', 'bank@arkaserve.com', 'Recover2026'])
})

// ── Auth API (sign-in on the server) ───────────────────────────────────────
import { makeSealer } from '../src/services/authService.js'
const post = (path, body, token) => call(path, { method: 'POST', body, token })

test('login: admin app accepts admins, rejects non-admins without handing out a session', async () => {
  const ok = await post('/api/auth/login', { email: 'bank@arkaserve.com', password: 'good', app: 'admin' })
  assert.equal(ok.status, 200)
  const j = await ok.json(); assert.equal(j.session.access_token, 'tok-banking'); assert.equal(j.access.role, 'admin')
  const no = await post('/api/auth/login', { email: 'kid@gmail.com', password: 'good', app: 'admin' })
  assert.equal(no.status, 403)
  const nj = await no.json(); assert.equal(nj.code, 'NOT_ADMIN'); assert.equal(nj.session, undefined)
  assert.ok(calls.some((c) => c[0] === 'revoke' && c[1] === 'tok-student'))      // the student session was revoked
  assert.equal((await post('/api/auth/login', { email: 'kid@gmail.com', password: 'good', app: 'student' })).status, 200)
})

test('login: wrong password / bad input', async () => {
  assert.equal((await post('/api/auth/login', { email: 'bank@arkaserve.com', password: 'nope', app: 'admin' })).status, 401)
  assert.equal((await post('/api/auth/login', { email: 'not-email', password: 'x' })).status, 400)
  assert.equal((await post('/api/auth/login', { email: 'a@b.com', password: '' })).status, 400)
})

test('refresh, me, logout', async () => {
  const r = await post('/api/auth/refresh', { refresh_token: 'rt-tok-banking' }); assert.equal(r.status, 200)
  assert.equal((await r.json()).session.access_token, 'tok-banking')
  assert.equal((await post('/api/auth/refresh', { refresh_token: 'rt-garbage-token' })).status, 401)
  const me = await call('/api/auth/me', { token: 'tok-student' }); assert.equal(me.status, 200)
  const mj = await me.json(); assert.equal(mj.user.email, 'kid@gmail.com'); assert.equal(mj.access.role, 'student')
  assert.equal((await call('/api/auth/me')).status, 401)
  assert.equal((await post('/api/auth/logout', { scope: 'global' }, 'tok-student')).status, 200)
  assert.deepEqual(calls.filter((c) => c[0] === 'revoke').at(-1), ['revoke', 'tok-student', 'global'])
})

test('password: signed-in user can set a password that follows the rules', async () => {
  assert.equal((await post('/api/auth/password', { password: 'short1' }, 'tok-student')).status, 400)
  assert.equal((await post('/api/auth/password', { password: 'GoodPass2026' })).status, 401)
  assert.equal((await post('/api/auth/password', { password: 'GoodPass2026' }, 'tok-student')).status, 200)
})

test('forgot password: website mode resets any account, admin mode stays admin-only', async () => {
  // another IP (X-Forwarded-For; app trusts 1 proxy) so the earlier rate-limit test does not count
  const s = await fetch(base + '/api/auth/forgot-password', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.9.9.9' }, body: JSON.stringify({ email: 'kid@gmail.com', app: 'student' }) })
  assert.equal(s.status, 200); assert.match((await s.json()).message, /If an account exists/)
  assert.ok(calls.some((c) => c[0] === 'reset-student' && c[1] === 'kid@gmail.com'))
})

test('google: start redirects to Supabase with a sealed cookie; return address must be allowed', async () => {
  const st = await fetch(base + '/api/auth/oauth/google/start?return=' + encodeURIComponent('http://localhost:3000/dashboard'), { redirect: 'manual' })
  assert.equal(st.status, 302)
  assert.match(st.headers.get('location'), /authorize\?provider=google/)
  assert.match(st.headers.get('set-cookie'), /mt_oauth=SEALED;.*HttpOnly/)
  const evil = await fetch(base + '/api/auth/oauth/google/start?return=' + encodeURIComponent('https://evil.example/'), { redirect: 'manual' })
  assert.equal(evil.status, 302)
  assert.equal(calls.filter((c) => c[0] === 'oauth-start').at(-1)[2], 'http://localhost:3000')   // falls back to the allowed site
  assert.equal((await fetch(base + '/api/auth/oauth/github/start', { redirect: 'manual' })).status, 400)
})

test('google: callback hands back a sealed code in the URL fragment; redeem gives the session', async () => {
  const cb = await fetch(base + '/api/auth/oauth/callback?code=abc', { redirect: 'manual', headers: { Cookie: 'mt_oauth=SEALED' } })
  assert.equal(cb.status, 302)
  assert.equal(cb.headers.get('location'), 'http://localhost:3000/dashboard#mt_auth=' + 'C'.repeat(40))
  const noCookie = await fetch(base + '/api/auth/oauth/callback?code=abc', { redirect: 'manual' })
  assert.match(noCookie.headers.get('location'), /^http:\/\/localhost:3000#mt_auth_error=/)
  const red = await post('/api/auth/oauth/redeem', { code: 'C'.repeat(40) }); assert.equal(red.status, 200)
  assert.equal((await red.json()).session.access_token, 'tok-student')
  assert.equal((await post('/api/auth/oauth/redeem', { code: 'D'.repeat(40) })).status, 400)
})

test('app sign-in: return=app is kept; callback opens the app with the code (or the error), never the website', async () => {
  const st = await fetch(base + '/api/auth/oauth/google/start?return=app', { redirect: 'manual' })
  assert.equal(st.status, 302)
  assert.equal(calls.filter((c) => c[0] === 'oauth-start').at(-1)[2], 'app')
  // any other non-allowed return still falls back to the website (no open redirect)
  await fetch(base + '/api/auth/oauth/google/start?return=' + encodeURIComponent('com.evil://x'), { redirect: 'manual' })
  assert.equal(calls.filter((c) => c[0] === 'oauth-start').at(-1)[2], 'http://localhost:3000')

  const ok = await fetch(base + '/api/auth/oauth/callback?code=abc', { redirect: 'manual', headers: { Cookie: 'mt_oauth=SEALED-APP' } })
  assert.equal(ok.status, 200)
  const html = await ok.text()
  assert.ok(html.includes('com.arkaserve.prep://login-callback?mt_auth=' + 'C'.repeat(40)))
  assert.ok(html.includes('intent://login-callback?mt_auth=' + 'C'.repeat(40) + '#Intent;scheme=com.arkaserve.prep;package=com.arkaserve.prep;end'))
  assert.match(ok.headers.get('content-security-policy') || '', /script-src 'nonce-/)
  assert.match(ok.headers.get('set-cookie') || '', /mt_oauth=;.*Max-Age=0/)

  // cancelled / error from Google → back to the app with the error, escaped (no HTML injection)
  const err = await fetch(base + '/api/auth/oauth/callback?error=access_denied&error_description=' + encodeURIComponent('<img src=x onerror=alert(1)>'), { redirect: 'manual', headers: { Cookie: 'mt_oauth=SEALED-APP' } })
  assert.equal(err.status, 200)
  const eh = await err.text()
  assert.ok(eh.includes('mt_auth_error=') && !eh.includes('<img src=x'))
})

test('sealer: round-trips, rejects tampering, other secrets and expiry; off without a secret', async () => {
  const s = makeSealer('test-secret'); const t = s.seal({ a: 1 }, 60)
  assert.deepEqual(s.open(t), { a: 1 })
  const flipped = t.slice(0, 20) + (t[20] === 'A' ? 'B' : 'A') + t.slice(21)
  assert.equal(s.open(flipped), null)
  assert.equal(makeSealer('other-secret').open(t), null)
  assert.equal(s.open(s.seal({ a: 1 }, -1)), null)
  assert.throws(() => makeSealer('').seal({}, 60), (e) => e.status === 503)
})

// ── Website data through the server (own rows only) ────────────────────────
const lastCall = (name) => calls.filter((c) => c[0] === 'students.' + name).at(-1)
const KID = USERS['tok-student'].id

test('student data needs a sign-in; public pages do not', async () => {
  assert.equal((await call('/api/me/results')).status, 401)
  assert.equal((await call('/api/me/metadata', { method: 'PATCH', body: { full_name: 'X' } })).status, 401)
  const ca = await call('/api/public/current-affairs?from=2026-11-01&category=economy'); assert.equal(ca.status, 200)
  assert.deepEqual(lastCall('currentAffairs')[1], { from: '2026-11-01', category: 'economy', exam: undefined })
  assert.equal((await (await call('/api/public/current-affairs?countDate=2026-11-18')).json()).count, 7)
  assert.equal((await call('/api/public/previous-papers')).status, 200)
})

test('metadata: allowed fields saved for the signed-in user; plan / avatar / unknown fields refused', async () => {
  const ok = await call('/api/me/metadata', { token: 'tok-student', method: 'PATCH', body: { full_name: 'Kid', target_exam: 'ssc_cgl', onboarding_complete: true } })
  assert.equal(ok.status, 200)
  assert.deepEqual(lastCall('updateMetadata'), ['students.updateMetadata', KID, { full_name: 'Kid', target_exam: 'ssc_cgl', onboarding_complete: true }])
  // "Coming soon" page (website + app): notify-me category + email
  assert.equal((await call('/api/me/metadata', { token: 'tok-student', method: 'PATCH', body: { notify_category: 'ssc', notify_email: 'kid@gmail.com' } })).status, 200)
  for (const body of [{ plan: 'ultimate' }, { subscription: 'pro' }, { plan_expires: '2099-01-01' }, { avatar_url: 'https://evil' }, { role: 'super_admin' }, { dob: '01/02/2005' }, { notify_email: 'not-an-email' }]) {
    assert.equal((await call('/api/me/metadata', { token: 'tok-student', method: 'PATCH', body })).status, 400, JSON.stringify(body))
  }
})

test('results: server sets student_id (browser value ignored); filters passed safely', async () => {
  const r = await call('/api/me/results', { token: 'tok-student', method: 'POST', body: { exam: 'ssc_cgl', total_score: 10, student_id: 'someone-else' } })
  assert.equal(r.status, 201)
  const [, uid, row] = lastCall('addResult'); assert.equal(uid, KID); assert.equal(row.student_id, undefined)
  assert.equal((await call('/api/me/results', { token: 'tok-student', method: 'POST', body: { total_score: 1 } })).status, 400)   // exam required
  await call('/api/me/results?limit=500&examPrefixes=sat,act,bad%25x', { token: 'tok-student' })
  assert.deepEqual(lastCall('listResults'), ['students.listResults', KID, { limit: 100, exam: undefined, examPrefixes: ['sat', 'act'] }])
})

test('study plan, onboarding, profile, data delete, topic stats are scoped to the signed-in user', async () => {
  assert.equal((await call('/api/me/study-plan', { token: 'tok-student', method: 'PUT', body: { exam_id: 'ssc_cgl', hours_per_day: 3, plan_json: { a: 1 }, user_id: 'x' } })).status, 200)
  assert.deepEqual(lastCall('replaceStudyPlan'), ['students.replaceStudyPlan', KID, { exam_id: 'ssc_cgl', hours_per_day: 3, plan_json: { a: 1 } }])
  assert.equal((await call('/api/me/study-plan', { token: 'tok-student', method: 'PATCH', body: {} })).status, 400)
  assert.equal((await call('/api/me/onboarding', { token: 'tok-student', method: 'PUT', body: { phone: '+91 98765 43210', onboarding_done: true } })).status, 200)
  assert.equal((await call('/api/me/profile', { token: 'tok-student', method: 'PUT', body: { full_name: 'Kid', id: 'x' } })).status, 200)
  assert.deepEqual(lastCall('upsertProfile'), ['students.upsertProfile', KID, { full_name: 'Kid' }])
  assert.equal((await call('/api/me/data', { token: 'tok-student', method: 'DELETE' })).status, 200)
  assert.equal(lastCall('deleteMyData')[1], KID)
  assert.equal((await call('/api/me/topic-stats', { token: 'tok-student' })).status, 200)
})

test('avatar: images only, 4 MB max', async () => {
  const up = (type, size) => { const fd = new FormData(); fd.append('file', new Blob([new Uint8Array(size)], { type }), 'a.' + type.split('/')[1]); return fetch(base + '/api/me/avatar', { method: 'POST', headers: { Authorization: 'Bearer tok-student' }, body: fd }) }
  assert.equal((await up('image/png', 1000)).status, 200)
  assert.equal(lastCall('saveAvatar')[2].ext, 'png')
  assert.equal((await up('application/pdf', 1000)).status, 400)
  assert.equal((await up('image/png', 5 * 1024 * 1024)).status, 413)
})

// ── Cashfree payments ──────────────────────────────────────────────────────
import crypto from 'node:crypto'
import { activateOrder, createPaymentStore } from '../src/services/paymentStore.js'

test('cashfree order: sign-in required, plan validated, browser price ignored, return URL on an allowed site', async () => {
  assert.equal((await call('/api/payments/cashfree/order', { method: 'POST', body: { plan: 'pro' } })).status, 401)
  assert.equal((await call('/api/payments/cashfree/order', { token: 'tok-student', method: 'POST', body: { plan: 'gold' } })).status, 400)
  const r = await call('/api/payments/cashfree/order', { token: 'tok-student', method: 'POST', body: { plan: 'pro', amount: 1 } })
  assert.equal(r.status, 200)
  const j = await r.json(); assert.equal(j.payment_session_id, 'sess_123'); assert.equal(j.mode, 'sandbox')
  const [, o] = calls.filter((c) => c[0] === 'cf-create').at(-1)
  assert.equal(o.planId, 'pro'); assert.equal(o.userId, USERS['tok-student'].id); assert.equal(o.amount, undefined)
  assert.equal(o.returnUrl, 'http://localhost:3000/?sub=cf&order_id=ORDER_ID')
})

test('cashfree order from the app returns to the server page; checkout + return pages are safe', async () => {
  const r = await call('/api/payments/cashfree/order', { token: 'tok-student', method: 'POST', body: { plan: 'basic', client: 'app' } })
  assert.equal(r.status, 200)
  const [, o] = calls.filter((c) => c[0] === 'cf-create').at(-1)
  assert.match(o.returnUrl, /^http:\/\/127\.0\.0\.1:\d+\/api\/payments\/cashfree\/return\?order_id=ORDER_ID$/)
  assert.equal((await call('/api/payments/cashfree/order', { token: 'tok-student', method: 'POST', body: { plan: 'basic', client: 'evil' } })).status, 400)

  const ok = await fetch(base + '/api/payments/cashfree/checkout?session=sess_ABC-123.xyz&mode=sandbox')
  assert.equal(ok.status, 200)
  const csp = ok.headers.get('content-security-policy') || ''
  assert.match(csp, /script-src 'nonce-[^']+' https:\/\/\*\.cashfree\.com/); assert.doesNotMatch(csp, /unsafe-inline'[^;]*script|script-src[^;]*unsafe-inline/)
  const html = await ok.text()
  assert.ok(html.includes('"paymentSessionId":"sess_ABC-123.xyz"') && html.includes('"mode":"sandbox"'))
  // anything that could break out of the script is refused, not echoed
  const bad = await fetch(base + '/api/payments/cashfree/checkout?session=' + encodeURIComponent('x</script><script>alert(1)</script>') + '&mode=sandbox')
  assert.equal(bad.status, 400); assert.ok(!(await bad.text()).includes('alert(1)'))
  assert.equal((await fetch(base + '/api/payments/cashfree/checkout?session=sess_ABC-123.xyz&mode=live')).status, 400)

  const ret = await fetch(base + '/api/payments/cashfree/return?order_id=mt_basic_abcdef12_1700000000000')
  assert.equal(ret.status, 200); assert.match(await ret.text(), /Payment finished/)
  const retBad = await fetch(base + '/api/payments/cashfree/return?order_id=' + encodeURIComponent('<img src=x>'))
  assert.ok(!(await retBad.text()).includes('<img src=x>'))
})

test('cashfree verify: own order only, then activation', async () => {
  const mine = 'mt_pro_' + USERS['tok-student'].id.slice(0, 8) + '_1700000000000'
  assert.equal((await call('/api/payments/cashfree/verify', { token: 'tok-banking', method: 'POST', body: { order_id: mine } })).status, 403)
  assert.equal((await call('/api/payments/cashfree/verify', { token: 'tok-student', method: 'POST', body: { order_id: 'bad id' } })).status, 400)
  const ok = await call('/api/payments/cashfree/verify', { token: 'tok-student', method: 'POST', body: { order_id: mine } })
  assert.equal(ok.status, 200); assert.deepEqual((await ok.json()).ok, true)
})

test('cashfree webhook: valid signature activates, forged one is refused', async () => {
  const raw = JSON.stringify({ type: 'PAYMENT_SUCCESS_WEBHOOK', data: { order: { order_id: 'mt_pro_abcdef12_1' } } })
  const ts = '1700000000'
  const sig = crypto.createHmac('sha256', 'whsec_test').update(ts + raw).digest('base64')
  const send = (signature) => fetch(base + '/api/payments/cashfree/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-webhook-timestamp': ts, 'x-webhook-signature': signature }, body: raw })
  assert.equal((await send('forged')).status, 401)
  assert.ok(!calls.some((c) => c[0] === 'cf-activate' && c[1] === 'mt_pro_abcdef12_1'))
  assert.equal((await send(sig)).status, 200)
  assert.ok(calls.some((c) => c[0] === 'cf-activate' && c[1] === 'mt_pro_abcdef12_1'))
})

test('cashfree off (no keys) → 503 so the website/app fall back to Stripe', async () => {
  const srv = createApp({ store, subscriptions, authService, students, payments: null, mainApi, config }).listen(0)
  await new Promise((r) => srv.once('listening', r))
  const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/payments/cashfree/order`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-student' }, body: JSON.stringify({ plan: 'pro' }) })
  srv.close()
  assert.equal(r.status, 503); assert.equal((await r.json()).code, 'CASHFREE_OFF')
})

test('activateOrder: only PAID + right amount; once per order', async () => {
  const rows = []
  const mk = (order) => ({
    cashfree: { getOrder: async () => order, getPayments: async () => [{ payment_status: 'SUCCESS', cf_payment_id: 555 }] },
    findByOrderId: async (id) => rows.find((r) => r.cashfree_order_id === id) || null,
    insertSubscription: async (row) => { rows.push(row); return true },
    syncPlan: async (uid) => ({ id: uid, user_metadata: { plan: 'pro' } }),
    now: () => new Date('2026-11-19T00:00:00Z'),
  })
  const paid = { order_status: 'PAID', order_amount: 499, order_currency: 'INR', order_tags: { user_id: 'u1', plan: 'pro' } }
  assert.equal((await activateOrder(mk({ ...paid, order_status: 'ACTIVE' }), 'o1')).status, 'pending')
  assert.equal((await activateOrder(mk({ ...paid, order_status: 'EXPIRED' }), 'o1')).status, 'failed')
  await assert.rejects(activateOrder(mk({ ...paid, order_amount: 1 }), 'o1'), /does not match/)
  const first = await activateOrder(mk(paid), 'o1')
  assert.equal(first.status, 'ok'); assert.equal(rows.length, 1)
  assert.equal(rows[0].period_end, '2026-12-19T00:00:00.000Z'); assert.equal(rows[0].cashfree_payment_id, '555'); assert.equal(rows[0].amount, 499)
  const second = await activateOrder(mk(paid), 'o1')                                   // verify + webhook both arrive
  assert.equal(second.already, true); assert.equal(rows.length, 1)                    // still one subscription
})

test('transaction history: every outcome is recorded; history errors never block payment', async () => {
  const hist = []
  const mk = (order, payments, recordTxn = async (r) => { hist.push(r) }) => ({
    cashfree: { getOrder: async () => order, getPayments: async () => payments },
    findByOrderId: async () => null, insertSubscription: async () => true,
    syncPlan: async (uid) => ({ id: uid }), recordTxn, now: () => new Date('2026-11-19T00:00:00Z'),
  })
  const base0 = { order_amount: 499, order_currency: 'INR', order_tags: { user_id: 'u1', plan: 'pro' } }
  await activateOrder(mk({ ...base0, order_status: 'ACTIVE' }, [{ payment_status: 'FAILED', payment_group: 'upi', payment_message: 'Insufficient funds', cf_payment_id: 9 }]), 'o-fail')
  await activateOrder(mk({ ...base0, order_status: 'ACTIVE' }, [{ payment_status: 'USER_DROPPED' }]), 'o-drop')
  await activateOrder(mk({ ...base0, order_status: 'EXPIRED' }, []), 'o-exp')
  await assert.rejects(activateOrder(mk({ ...base0, order_status: 'PAID', order_amount: 1 }, []), 'o-amt'), /does not match/)
  await activateOrder(mk({ ...base0, order_status: 'PAID' }, [{ payment_status: 'SUCCESS', payment_group: 'credit_card', cf_payment_id: 77 }]), 'o-paid')
  const by = Object.fromEntries(hist.map((r) => [r.order_id, r]))
  assert.equal(by['o-fail'].status, 'FAILED'); assert.equal(by['o-fail'].failure_reason, 'Insufficient funds'); assert.equal(by['o-fail'].payment_method, 'upi')
  assert.equal(by['o-drop'].status, 'CANCELLED'); assert.equal(by['o-exp'].status, 'EXPIRED'); assert.equal(by['o-amt'].status, 'AMOUNT_MISMATCH')
  assert.equal(by['o-paid'].status, 'PAID'); assert.equal(by['o-paid'].cf_payment_id, '77'); assert.equal(by['o-paid'].paid_at, '2026-11-19T00:00:00.000Z')
  // two attempts: the most recent one (by time) is recorded, not just the first in Cashfree's list
  await activateOrder(mk({ ...base0, order_status: 'ACTIVE' }, [
    { payment_status: 'FAILED', payment_time: '2026-11-19T10:00:00+05:30', payment_message: 'old failure' },
    { payment_status: 'PENDING', payment_time: '2026-11-19T10:05:00+05:30' },
  ]), 'o-retry')
  assert.equal(hist.filter((r) => r.order_id === 'o-retry').at(-1).status, 'PENDING')
  // already activated (verify + webhook): stays PAID, paid_at is not moved
  const again = { ...mk({ ...base0, order_status: 'PAID' }, [{ payment_status: 'SUCCESS', cf_payment_id: 77 }]), findByOrderId: async () => ({ id: 1 }) }
  const n = hist.length
  assert.equal((await activateOrder(again, 'o-paid')).already, true)
  const last = hist.slice(n).at(-1); assert.equal(last.status, 'PAID'); assert.equal('paid_at' in last, false)
  // the store's recordTxn swallows errors (missing table) — activation still succeeds
  const store = createPaymentStore({
    supabase: { from: (t) => t === 'payment_transactions'
      ? { upsert: async () => ({ error: { message: 'relation "payment_transactions" does not exist' } }) }
      : { select: () => ({ eq: () => ({ limit: async () => ({ data: [], error: null }) }) }), insert: async () => ({ error: null }) },
      auth: { admin: { getUserById: async () => ({ data: { user: { email: 'a@b.c' } } }) } } },
    cashfree: { mode: 'sandbox', getOrder: async () => ({ ...base0, order_status: 'PAID' }), getPayments: async () => [],
      createOrder: async (o) => ({ order_id: o.order_id, payment_session_id: 'ps', order_status: 'ACTIVE' }) },
    students: { syncPlan: async (uid) => ({ id: uid }) },
  })
  assert.equal((await store.createOrder({ userId: '12345678-aaaa', planId: 'pro', returnUrl: 'x/ORDER_ID' })).payment_session_id, 'ps')
  assert.equal((await store.activate('o-x')).status, 'ok')
})

test('cashfree client: sandbox URL + headers; webhook signature check', async () => {
  let seen
  const cf = createCashfree({ appId: 'APP', secret: 'SEC', env: 'sandbox' }, async (url, init) => { seen = { url, init }; return { ok: true, json: async () => ({ order_id: 'mt_x', payment_session_id: 'ps' }) } })
  await cf.createOrder({ order_id: 'mt_x' })
  assert.equal(seen.url, 'https://sandbox.cashfree.com/pg/orders'); assert.equal(seen.init.headers['x-client-id'], 'APP'); assert.equal(seen.init.headers['x-api-version'], '2023-08-01')
  assert.equal(createCashfree({ appId: 'a', secret: 'b', env: 'production' }).mode, 'production')
  const sig = crypto.createHmac('sha256', 'SEC').update('123' + '{"a":1}').digest('base64')
  assert.equal(cf.verifyWebhook('{"a":1}', '123', sig), true)
  assert.equal(cf.verifyWebhook('{"a":2}', '123', sig), false)
})

test("metadata: welcome guide flag + phone accepted, still no plan", async () => {
  const ok = await call("/api/me/metadata", { token: "tok-student", method: "PATCH", body: { phone: "+91 98765 43210", welcome_guide_done: true } })
  assert.equal(ok.status, 200)
  assert.deepEqual(calls.filter((c) => c[0] === "students.updateMetadata").at(-1)[2], { phone: "+91 98765 43210", welcome_guide_done: true })
  assert.equal((await call("/api/me/metadata", { token: "tok-student", method: "PATCH", body: { welcome_guide_done: true, plan: "pro" } })).status, 400)
  assert.equal((await call("/api/me/metadata", { token: "tok-student", method: "PATCH", body: { welcome_guide_done: "yes" } })).status, 400)
})

test("Current Affairs goes to the CA server (CA_API_URL), other admin calls to the main API", async () => {
  const ca = []; const caApi = { request: async (o) => { ca.push([o.method, o.url]); return { status: 200, data: { ok: "ca" } } } }
  const srv = createApp({ store, subscriptions, authService, students, payments, mainApi, caApi, config }).listen(0)
  await new Promise((r) => srv.once("listening", r))
  const at = "http://127.0.0.1:" + srv.address().port
  const go = (p, method = "GET", token = "tok-super") => fetch(at + p, { method, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: method === "POST" ? "{}" : undefined })
  assert.equal((await go("/api/admin/run-ca", "POST")).status, 200)
  assert.equal((await go("/api/admin/ca-status")).status, 200)
  assert.equal((await go("/api/admin/run-ca", "POST", "tok-banking")).status, 403)          // super admin only
  srv.close()
  assert.deepEqual(ca, [["post", "/admin/run-ca"], ["get", "/admin/ca-status"]])
})

test("unreachable question server → clear 502 message (not a generic server error)", async () => {
  const caApi = { request: async () => { const e = new Error("timeout"); e.isAxiosError = true; e.code = "ECONNABORTED"; throw e } }
  const srv = createApp({ store, subscriptions, authService, students, payments, mainApi, caApi, config }).listen(0)
  await new Promise((r) => srv.once("listening", r))
  const r = await fetch("http://127.0.0.1:" + srv.address().port + "/api/admin/run-ca", { method: "POST", headers: { Authorization: "Bearer tok-super", "Content-Type": "application/json" }, body: "{}" })
  srv.close()
  assert.equal(r.status, 502); assert.match((await r.json()).error, /question-generation server/)
})
