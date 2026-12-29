import { defineConfig } from '@playwright/test'

const host = 'http://127.0.0.1:4179'
const mount = '/preview/aegis/'

export default defineConfig({
  testDir: 'e2e',
  forbidOnly: Boolean(process.env.CI),
  use: { baseURL: host, browserName: 'chromium' },
  webServer: {
    command: `npm run build -- --base=${mount} --outDir .playwright-site${mount} && python3 -m http.server 4179 --bind 127.0.0.1 --directory .playwright-site`,
    url: `${host}${mount}`,
    reuseExistingServer: false,
  },
})
