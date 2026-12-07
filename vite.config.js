import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  build: {
    // Keep output compatible with older iPhones (iOS/Safari 14+). Without this the CSS minifier rewrites
    // `@media (max-width: 700px)` into the range syntax `(width <= 700px)`, which iOS < 16.4 ignores,
    // so every responsive rule is dropped and phones get the desktop layout.
    target: ['es2020', 'safari14'],
    cssTarget: 'safari14',
  },
})
