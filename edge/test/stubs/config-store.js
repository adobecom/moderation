export class ConfigStore {
  // eslint-disable-next-line class-methods-use-this
  get(key) {
    return globalThis.fastlyConfig?.[key] ?? null;
  }
}
