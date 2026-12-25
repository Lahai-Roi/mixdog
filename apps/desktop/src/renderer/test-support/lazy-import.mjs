import { registerHooks } from 'node:module';

/** Refuses the imports of `file` (its name with the extension), as an offline page's missing chunk does, until `allow()`. */
export function refuseImports(t, file) {
  let refusing = true;
  let refused = 0;
  let imported = 0;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      if (!resolved.url.split('?')[0].endsWith(`/${file}`)) return resolved;
      if (refusing) {
        refused += 1;
        throw new Error(`Failed to fetch dynamically imported module: ${file}`);
      }
      imported += 1;
      return resolved;
    },
  });
  t.after(() => hooks.deregister());
  return {
    allow: () => {
      refusing = false;
    },
    refuse: () => {
      refusing = true;
    },
    refused: () => refused,
    imported: () => imported,
  };
}
