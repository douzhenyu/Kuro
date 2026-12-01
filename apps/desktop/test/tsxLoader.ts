import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/**
 * Test-only module hooks so Node can load the real Desktop `.tsx` views.
 *
 * `node --test` strips TypeScript types but cannot parse JSX, and the views use
 * Bundler-style extensionless relative imports. These hooks transpile `.tsx`
 * with the project's own TypeScript compiler and resolve a relative specifier
 * to its `.ts`/`.tsx` file. Nothing here affects the Vite build or typecheck.
 */
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.startsWith(".") &&
      !/\.(?:[cm]?[jt]sx?|json)$/.test(specifier)
    ) {
      const parent = context.parentURL;
      if (parent !== undefined) {
        const base = fileURLToPath(new URL(specifier, parent));
        for (const candidate of [
          `${base}.ts`,
          `${base}.tsx`,
          path.join(base, "index.ts"),
          path.join(base, "index.tsx"),
        ]) {
          if (existsSync(candidate)) {
            return nextResolve(
              `${specifier}${candidate.slice(base.length)}`,
              context,
            );
          }
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".tsx")) {
      const file = fileURLToPath(url);
      const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
        fileName: file,
        compilerOptions: {
          jsx: ts.JsxEmit.ReactJSX,
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
        },
      });
      return { format: "module", source: outputText, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
