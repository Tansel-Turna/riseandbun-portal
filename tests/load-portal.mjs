import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);

// Isolate module-level stores per test, while sharing dependencies between the
// entry points in one test. Only external boundaries need mocks.
export function loadPortalModule(entries, mocks = {}) {
  const cache = new Map();
  function load(path) {
    const file = path.endsWith(".ts") ? path : path + ".ts";
    if (cache.has(file)) return cache.get(file);
    const exports = {};
    cache.set(file, exports);
    const localRequire = (id) => {
      if (Object.hasOwn(mocks, id)) return mocks[id];
      if (id.startsWith("@/")) return load(resolve(root, id.slice(2)));
      if (id.startsWith(".")) return load(resolve(dirname(file), id));
      return require(id);
    };
    const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
      fileName: file,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
      },
    });
    new Function("exports", "require", outputText)(exports, localRequire);
    return exports;
  }
  const entry = (path) => load(resolve(root, path));
  return Array.isArray(entries) ? entries.map(entry) : entry(entries);
}
