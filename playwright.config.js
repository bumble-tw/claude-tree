'use strict';
const path = require('path');
const { defineConfig } = require('@playwright/test');

const PORT = 4399;

module.exports = defineConfig({
  testDir: './test',
  testMatch: '**/*.spec.js',
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    viewport: { width: 1280, height: 860 },
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        browserName: 'chromium',
        ...(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {}),
      },
    },
  ],
  webServer: {
    command: 'node server.js',
    url: `http://127.0.0.1:${PORT}/api/health`,
    reuseExistingServer: false,
    timeout: 15_000,
    env: {
      ...process.env,
      PORT: String(PORT),
      CLAUDE_PROJECTS_DIR: path.resolve(__dirname, 'test/fixture'),
      AGY_DATA_DIR: path.resolve(__dirname, 'test/.empty-agy'),
      CLAUDE_CONFIG_DIR: path.resolve(__dirname, 'test/.empty-claude'),
      SESSION_MIND_DATA_DIR: path.resolve(__dirname, 'test/.empty-data'),
      SESSION_MIND_SUMMARY_MOCK: '1',
      CLAUDE_BIN: '/usr/bin/true',
      AGY_BIN: '/usr/bin/true',
    },
  },
});
