import { defineConfig } from 'vitest/config';

// vitest reads its configuration from a default export
export default defineConfig({
  test: {
    // before every test file, so that none reaches the system keychain
    setupFiles: ['tests/setup/system-keychain.ts'],
  },
});
