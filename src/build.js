// Builds the fully wired app from environment settings. Used by:
//   src/index.js — local / any Node host (`npm run dev`, `npm start`): calls app.listen
//   server.js    — Vercel (Express preset): default-exports the app, Vercel serves it
import { loadConfig, missingConfig } from './config/env.js'
import { createSupabase, createMainApi, createCaApi } from './lib/clients.js'
import { createAccessStore } from './services/accessStore.js'
import { createAuthService } from './services/authService.js'
import { createApp } from './app.js'

export function buildServer() {
  const config = loadConfig()
  const missing = missingConfig(config)
  const supabase = createSupabase(config)
  const store = supabase ? createAccessStore(supabase, config) : null
  const authService = supabase ? createAuthService(supabase, config) : null
  const mainApi = createMainApi(config)
  const caApi = createCaApi(config)
  const app = createApp({ store, authService, mainApi, caApi, config, missing })
  return { app, config, missing }
}
