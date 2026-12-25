export class SecretStore {
  // eslint-disable-next-line class-methods-use-this
  async get(key) {
    const value = globalThis.fastlySecrets?.[key];
    return value == null ? null : { plaintext: () => value };
  }
}
