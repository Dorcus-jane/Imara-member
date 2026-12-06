import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

const REQUIRED_ENV = [
  'VITE_FIREBASE_API_KEY',
  'VITE_FIREBASE_AUTH_DOMAIN',
  'VITE_FIREBASE_PROJECT_ID',
  'VITE_FIREBASE_APP_ID',
]

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  // Stop the build (and so `firebase deploy`) instead of shipping an admin
  // page that cannot connect to Firebase.
  const env = loadEnv(mode, import.meta.dirname)
  const missing = REQUIRED_ENV.filter((name) => !env[name])
  if (missing.length) {
    throw new Error(`Missing ${missing.join(', ')}. Copy web/.env.example to web/.env.local and fill it in.`)
  }
  return { plugins: [react()] }
})
