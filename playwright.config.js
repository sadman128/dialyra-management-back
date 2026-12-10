// @ts-check
const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: './tests',
  testMatch: /.*\.spec\.js/,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: process.env.PLAYWRIGHT_BACKEND_URL || 'http://localhost:5000',
    extraHTTPHeaders: {
      Accept: 'application/json',
    },
  },
  webServer: {
    command: 'npm start',
    url: 'http://localhost:5000/health',
    reuseExistingServer: !process.env.CI,
    timeout: 30 * 1000,
  },
});
