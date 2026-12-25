import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('fastly:')) {
      const url = new URL(`./stubs/${specifier.slice('fastly:'.length)}.js`, import.meta.url).href;
      return { url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
