import { describe, expect, it } from 'vitest';

describe('the system keychain', () => {
  it('is out of reach of every test: @napi-rs/keyring is an in-memory double', async () => {
    // only the class is read: without the double, nothing is asked of the keychain here either
    const { Entry } = await import('@napi-rs/keyring');
    expect((Entry as unknown as { testDouble?: boolean }).testDouble).toBe(true);
  });
});
