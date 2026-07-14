import { defineConfig } from "@playwright/test";

/**
 * E2E: drives the real app against a running local network with Voice deployed.
 * Prereqs (the CI/dev loop):
 *   1. aztec start --local-network
 *   2. npm run deploy
 *   3. npm run test:e2e
 *
 * We serve the PRODUCTION build (`vite build` + `vite preview`), not the dev
 * server: Vite dev serves the ~thousands of ES modules of the Aztec dependency
 * graph as individual requests, which trips Chromium's `ERR_INSUFFICIENT_
 * RESOURCES` cap and white-screens the app in the test browser. The bundled
 * build is a handful of chunks and loads reliably. COOP/COEP headers come from
 * vite.config.ts (`preview` block).
 */
export default defineConfig({
  testDir: "./e2e",
  timeout: 300_000,
  expect: { timeout: 60_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  use: {
    baseURL: "http://localhost:5179",
    trace: "retain-on-failure",
  },
  webServer: [
    {
      command:
        "npm run build -w @voice/app && npm run preview -w @voice/app -- --port 5179 --strictPort",
      url: "http://localhost:5179",
      reuseExistingServer: !process.env.CI,
      timeout: 180_000,
    },
    {
      // "Google": the local OIDC stub the org-claim flow signs in against.
      command: "node scripts/oidc-stub.ts",
      url: "http://localhost:8677/health",
      reuseExistingServer: true,
      timeout: 30_000,
    },
  ],
});
