// Run with: npm test   (node:test — no extra dependencies, no real Supabase / API needed)
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createApp } from '../src/app.js'
import { AccessError } from '../src/services/accessStore.js'
import { domainOfExam } from '../src/config/domains.js'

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
const payments = null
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

// ── Create admin account (super admin sets the password) ───────────────────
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
  // a super admin belongs on mocktest-node-superadmin — refused here, session revoked
  const sup = await post('/api/auth/login', { email: 'boss@arkaserve.com', password: 'good', app: 'admin' })
  assert.equal(sup.status, 403); assert.equal((await sup.json()).session, undefined)
  assert.ok(calls.some((c) => c[0] === 'revoke' && c[1] === 'tok-super'))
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

// ── Cashfree payments ──────────────────────────────────────────────────────
import crypto from 'node:crypto'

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

test('live Python API needs the user: admin calls forward the caller token; Author sign-in syncs the role claim', async () => {
  const seen = []
  const recApi = {
    get: async (url, cfg = {}) => { seen.push(['GET', url, cfg.headers?.Authorization]); return { status: 200, data: url === '/admin/stats' ? { exams: [] } : {} } },
    request: async (cfg) => { seen.push([cfg.method.toUpperCase(), cfg.url, cfg.headers?.Authorization]); return { status: 200, data: { ok: true } } },
  }
  const synced = []
  const store2 = { ...store, syncRoleClaim: async (u, role) => { synced.push([u.email, role]); return true } }
  const srv = createApp({ store: store2, authService, mainApi: recApi, config }).listen(0)
  await new Promise((r) => srv.once('listening', r))
  const b = `http://127.0.0.1:${srv.address().port}`
  try {
    assert.equal((await fetch(b + '/api/admin/stats', { headers: { Authorization: 'Bearer tok-banking' } })).status, 200)
    assert.equal((await fetch(b + '/api/admin/seed-status', { headers: { Authorization: 'Bearer tok-banking' } })).status, 200)
    assert.deepEqual(seen.map((s) => s[2]), ['Bearer tok-banking', 'Bearer tok-banking'])      // user's token reached Python
    const li = await fetch(b + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'bank@arkaserve.com', password: 'good', app: 'admin' }) })
    assert.equal(li.status, 200)
    assert.deepEqual(synced, [['bank@arkaserve.com', 'admin']])
    assert.equal((await li.json()).session.access_token, 'tok-banking')                        // from authService.refresh
  } finally { srv.close() }
})
