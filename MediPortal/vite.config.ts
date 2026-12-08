import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'
import { apiProxy } from './apiProxy.ts'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  // Optional overrides of the service addresses (not VITE_*, so they never reach the browser bundle).
  const env = loadEnv(mode, process.cwd(), 'MEDIPORTAL_')
  const proxy = apiProxy({
    identity: env.MEDIPORTAL_IDENTITY_URL,
    clinical: env.MEDIPORTAL_CLINICAL_URL,
    messaging: env.MEDIPORTAL_MESSAGING_URL,
    images: env.MEDIPORTAL_IMAGES_URL,
    search: env.MEDIPORTAL_SEARCH_URL,
  })
  return {
    plugins: [react()],
    // Same routing for `npm run dev` and `npm run preview` (see apiProxy.ts and docs/architecture.md §8).
    server: { proxy },
    preview: { proxy },
  }
})
