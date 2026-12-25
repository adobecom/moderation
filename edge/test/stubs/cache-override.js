export class CacheOverride {
  constructor(mode, init = {}) {
    this.mode = mode;
    Object.assign(this, init);
  }
}
