import crypto from 'node:crypto'
import { Router } from 'express'
import rateLimit from 'express-rate-limit'
import { z } from 'zod'
import { log } from '../lib/log.js'

const email = z.string().trim().toLowerCase().email('Enter a valid email address')
const forgotSchema = z.object({ email, app: z.enum(['admin', 'student']).optional() })
const loginSchema = z.object({ email, password: z.string().min(1, 'Enter your password').max(200), app: z.enum(['admin', 'student']).optional() })
const refreshSchema = z.object({ refresh_token: z.string().min(10).max(4000) })
const redeemSchema = z.object({ code: z.string().min(20).max(8000) })
// Same rules everywhere (admin "Create admin", temporary password, reset link, website password change).
export const passwordSchema = z.object({
  password: z.string().min(8, 'Password must be at least 8 characters').max(72, 'Password is too long (max 72)')
    .refine((p) => /[A-Za-z]/.test(p) && /\d/.test(p), 'Password must contain letters and numbers'),
})
const PROVIDERS = ['google', 'apple']
const ADMIN_ROLES = ['admin']          // this server: Authors only (super admins use mocktest-node-superadmin)
const COOKIE = 'mt_oauth'
// Android/iOS app sign-in: `?return=app` → after Google/Apple the server shows a tiny page that opens the app
// through its registered link (com.arkaserve.prep://login-callback?mt_auth=…). A browser tab can't reliably
// follow a plain 302 to a custom scheme, so the page uses an Android intent:// link with a manual button too.
const APP_RETURN = 'app'
const APP_SCHEME = 'com.arkaserve.prep'
const APP_PACKAGE = 'com.arkaserve.prep'

/** Page that hands the sealed 60-second code (or an error) back to the app. */
function appReturnPage(res, params) {
  const qs = new URLSearchParams(params).toString()
  const appUrl = `${APP_SCHEME}://login-callback?${qs}`
  const intentUrl = `intent://login-callback?${qs}#Intent;scheme=${APP_SCHEME};package=${APP_PACKAGE};end`
  const nonce = crypto.randomBytes(16).toString('base64')
  const ok = !!params.mt_auth
  res.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; base-uri 'none'`)
  res.setHeader('Cache-Control', 'no-store')
  const attr = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
  res.type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>MockTest</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f8fafc;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;color:#111827;text-align:center;padding:24px;box-sizing:border-box}
.m{width:52px;height:52px;border-radius:14px;background:#F06535;color:#fff;font-weight:900;display:flex;align-items:center;justify-content:center;margin:0 auto 16px}
a.b{display:inline-block;margin-top:18px;background:#F06535;color:#fff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:12px}p{color:#6b7280;margin:6px 0 0}</style>
</head><body><div><div class="m">MT</div><h1 style="font-size:20px;margin:0">${ok ? 'Signed in' : 'Sign-in did not finish'}</h1>
<p>${ok ? 'Returning to the MockTest app…' : 'Go back to the app and try again.'}</p>
<a class="b" href="${attr(appUrl)}">Open MockTest app</a></div>
<script nonce="${nonce}">(function(){var a=${JSON.stringify(appUrl).replace(/</g, '\\u003c')},i=${JSON.stringify(intentUrl).replace(/</g, '\\u003c')};
location.href=/Android/i.test(navigator.userAgent)?i:a;})();</script></body></html>`)
}

// Same answer for every email, so these can't be used to discover which emails exist / are admins.
export const FORGOT_MESSAGE = 'If this email belongs to an author account, a password reset link has been sent. Check your inbox (and spam folder).'
export const FORGOT_MESSAGE_STUDENT = 'If an account exists for this email, a password reset link has been sent. Check your inbox (and spam folder).'

const bad = (res, err) => res.status(400).json({ error: err.issues?.[0]?.message || 'Invalid request' })
const bearer = (req) => { const h = req.get('authorization') || ''; return h.startsWith('Bearer ') ? h.slice(7).trim() : '' }
const readCookie = (req, name) => {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('='); if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim())
  }
  return ''
}

/** Auth API — sign-in, session, sign-out, passwords, Google/Apple. Mounted at /api/auth. */
export function authRoutes({ store, config, authService, auth }) {
  const r = Router()
  const limit = (n, minutes, msg) => rateLimit({ windowMs: minutes * 60_000, limit: n, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: msg } })
  const forgotLimiter = limit(5, 15, 'Too many reset requests. Please wait 15 minutes and try again.')
  const loginLimiter = limit(10, 15, 'Too many sign-in attempts. Please wait 15 minutes and try again.')

  // An address is only used for redirects when it belongs to an allowed origin (no open redirects).
  const allowedUrl = (u) => { try { const x = new URL(u); return config.allowedOrigins.includes(x.origin) ? x.toString() : null } catch { return null } }
  const defaultSite = () => config.allowedOrigins[0]
  const publicPrefix = (req) => { const prefix = req.get('x-forwarded-prefix') || ''; return /^\/[a-z0-9-]*$/.test(prefix) ? prefix : '' }
  const oauthPath = (req) => `${publicPrefix(req)}${req.baseUrl}/oauth`
  const callbackUrl = (req) => `${req.protocol}://${req.get('host')}${oauthPath(req)}/callback`
  const accessOf = async (user) => {
    const a = await store.getAccess(user)
    return { role: a.role, domains: a.domains, mustChangePassword: !!user.app_metadata?.must_change_password }
  }

  /* ── Forgot password ─────────────────────────────────────────────────── */
  r.post('/forgot-password', forgotLimiter, async (req, res, next) => {
    const parsed = forgotSchema.safeParse(req.body)
    if (!parsed.success) return bad(res, parsed.error)
    const origin = req.get('origin')
    const redirectTo = origin && config.allowedOrigins.includes(origin) ? origin : defaultSite()
    const student = parsed.data.app === 'student'
    try {
      const result = student
        ? await store.sendPasswordReset(parsed.data.email, redirectTo)          // website: any account
        : await store.sendAdminPasswordReset(parsed.data.email, redirectTo)     // admin panel: admins only
      log('auth.forgot_password', { app: student ? 'student' : 'admin', email: parsed.data.email, sent: result.sent, reason: result.reason })
      res.json({ message: student ? FORGOT_MESSAGE_STUDENT : FORGOT_MESSAGE })
    } catch (e) { next(e) }
  })

  /* ── Email + password sign-in ────────────────────────────────────────── */
  r.post('/login', loginLimiter, async (req, res, next) => {
    const parsed = loginSchema.safeParse(req.body)
    if (!parsed.success) return bad(res, parsed.error)
    try {
      let { session, user } = await authService.login(parsed.data.email, parsed.data.password)
      const access = await accessOf(user)
      if (parsed.data.app === 'admin' && !ADMIN_ROLES.includes(access.role)) {
        await authService.revoke(session.access_token)           // no admin session is ever handed out
        log('auth.login_rejected', { email: user.email, reason: 'not-admin' })
        return res.status(403).json({ error: `${user.email} is not an author account. Only accounts created by the super admin can sign in here.`, code: 'NOT_ADMIN' })
      }
      // The live Python API reads the role from the token (app_metadata.role). Make sure the account carries it,
      // then hand out a fresh token that includes it (roles themselves still come from admin_access).
      if (parsed.data.app === 'admin' && store.syncRoleClaim && await store.syncRoleClaim(user, access.role)) {
        const fresh = await authService.refresh(session.refresh_token)
        session = fresh.session; user = fresh.user || user
      }
      log('auth.login', { email: user.email, app: parsed.data.app || 'student' })
      res.json({ session, user, access })
    } catch (e) { next(e) }
  })

  /* ── Refresh / me / logout ───────────────────────────────────────────── */
  r.post('/refresh', limit(60, 15, 'Too many requests'), async (req, res, next) => {
    const parsed = refreshSchema.safeParse(req.body)
    if (!parsed.success) return bad(res, parsed.error)
    try { res.json(await authService.refresh(parsed.data.refresh_token)) } catch (e) { next(e) }
  })

  r.get('/me', auth.requireAuth, async (req, res, next) => {
    try {
      const user = await authService.userFromToken(bearer(req))
      if (!user) return res.status(401).json({ error: 'Session expired — please sign in again' })
      res.json({ user, access: { ...(await accessOf(user)), recovery: req.user.recovery } })
    } catch (e) { next(e) }
  })

  r.post('/logout', async (req, res) => {
    const token = bearer(req)
    if (token) await authService.revoke(token, req.body?.scope === 'global' ? 'global' : 'local')
    res.json({ ok: true })
  })

  /* ── Set / change password (temporary, reset link, or signed-in change) ─ */
  r.post('/password', auth.requireAuth, async (req, res, next) => {
    const parsed = passwordSchema.safeParse(req.body)
    if (!parsed.success) return bad(res, parsed.error)
    try {
      await store.setPermanentPassword(req.user, parsed.data.password)
      log('auth.password_set', { user: req.user.email })      // the password itself is never logged
      res.json({ ok: true })
    } catch (e) { next(e) }
  })

  /* ── Google / Apple (web) ────────────────────────────────────────────── */
  r.get('/oauth/:provider/start', limit(30, 15, 'Too many sign-in attempts'), async (req, res, next) => {
    if (!PROVIDERS.includes(req.params.provider)) return res.status(400).json({ error: 'Unknown sign-in provider' })
    const returnTo = String(req.query.return || '') === APP_RETURN ? APP_RETURN : (allowedUrl(String(req.query.return || '')) || defaultSite())
    try {
      const { url, cookie } = await authService.oauthStart(req.params.provider, { callbackUrl: callbackUrl(req), returnTo })
      res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(cookie)}; Path=${oauthPath(req)}; Max-Age=600; HttpOnly; SameSite=Lax${req.secure ? '; Secure' : ''}`)
      res.redirect(302, url)
    } catch (e) { next(e) }
  })

  r.get('/oauth/callback', async (req, res) => {
    const clear = `${COOKIE}=; Path=${oauthPath(req)}; Max-Age=0; HttpOnly; SameSite=Lax${req.secure ? '; Secure' : ''}`
    const cookie = readCookie(req, COOKIE)
    // Started from the app? Then every outcome (success, cancel, error) goes back to the app, not the website.
    const fromApp = authService.returnToFromCookie?.(cookie) === APP_RETURN
    const back = (target, hash) => { res.setHeader('Set-Cookie', clear); res.redirect(302, `${target.split('#')[0]}#${hash}`) }
    const fail = (msg) => {
      if (fromApp) { res.setHeader('Set-Cookie', clear); return appReturnPage(res, { mt_auth_error: msg }) }
      back(fallback, `mt_auth_error=${encodeURIComponent(msg)}`)
    }
    const fallback = defaultSite()
    if (req.query.error) return fail(String(req.query.error_description || req.query.error))
    if (!req.query.code) return fail('Sign-in was cancelled')
    try {
      const { code, returnTo } = await authService.oauthCallback(String(req.query.code), cookie)
      if (returnTo === APP_RETURN) { res.setHeader('Set-Cookie', clear); return appReturnPage(res, { mt_auth: code }) }   // sealed, valid 60 s
      back(allowedUrl(returnTo) || fallback, `mt_auth=${code}`)                 // sealed, valid 60 s
    } catch (e) {
      log('auth.oauth_failed', { message: e.message })
      fail(e.message || 'Sign-in failed')
    }
  })

  r.post('/oauth/redeem', limit(30, 15, 'Too many requests'), async (req, res, next) => {
    const parsed = redeemSchema.safeParse(req.body)
    if (!parsed.success) return bad(res, parsed.error)
    try {
      const { session, user } = await authService.redeem(parsed.data.code)
      log('auth.login', { email: user.email, app: 'student', method: 'oauth' })
      res.json({ session, user, access: await accessOf(user) })
    } catch (e) { next(e) }
  })

  return r
}
