import { vi } from 'vitest';

/**
 * No test reaches the system keychain: its `twake-ai` entries are the secrets of whoever runs the tests, and
 * `uninstall --force` over a damaged configuration deletes every one mcp-twake-ai knows (forgetSecrets). Each test
 * file gets an empty keychain of its own, in memory.
 */
vi.mock('@napi-rs/keyring', () => {
  const store = new Map<string, string>();
  class Entry {
    static readonly testDouble = true;
    private readonly key: string;

    constructor(service: string, account: string) {
      this.key = `${service}\n${account}`;
    }

    getPassword(): string | null {
      return store.get(this.key) ?? null;
    }

    setPassword(password: string): void {
      store.set(this.key, password);
    }

    deleteCredential(): boolean {
      return store.delete(this.key);
    }

    deletePassword(): boolean {
      return this.deleteCredential();
    }
  }
  return { Entry };
});
