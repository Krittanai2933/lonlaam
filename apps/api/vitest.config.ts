import { defineConfig } from 'vitest/config'

// Unit tests run in Node (no Workers runtime). Route tests import the real Worker entry with
// test/stubs standing in for workerd-only modules and test/d1.mjs for D1. End-to-end behaviour
// is covered by scripts/smoke.mjs against `wrangler dev`.
export default defineConfig({
  resolve: { alias: { 'cloudflare:workers': new URL('./test/stubs/cloudflare-workers.ts', import.meta.url).pathname } },
  test: { include: ['test/**/*.test.ts'] },
})
