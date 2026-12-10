import esbuild from "esbuild";
import { readdir, readFile } from "fs/promises";

/**
 * Changes the syntax of dependencies that the k6 of the image cannot read.
 * Each rewrite keeps the behaviour of the code.
 */
const k6Rewrites = [
  {
    // faker.number.bigInt() has BigInt literals, e.g. `0n`. The tests do not call it.
    filter: /[\\/]@faker-js[\\/]faker[\\/]dist[\\/].*\.js$/,
    from: /(?<![\w$."])(\d+)n(?![\w$])/g,
    to: "BigInt($1)",
  },
  {
    // The `url` format has `\u{00a1}` in a regex. `¡` is the same character.
    filter: /[\\/]ajv-formats[\\/]dist[\\/]formats\.js$/,
    from: /\\u\{([0-9a-fA-F]{4})\}/g,
    to: "\\u$1",
  },
];

const k6Compatibility = {
  name: "k6-compatibility",
  setup(build) {
    for (const { filter, from, to } of k6Rewrites) {
      build.onLoad({ filter }, async ({ path }) => ({
        contents: (await readFile(path, "utf8")).replace(from, to),
        loader: "js",
      }));
    }
  },
};

// Usage: node build.mjs [testName...]
//   node build.mjs          → builds all tests/*.ts
//   node build.mjs smoke    → builds tests/smoke.ts only
const names = process.argv.slice(2);

const entryPoints =
  names.length > 0
    ? names.map((n) => `tests/${n}.ts`)
    : (await readdir("tests"))
        .filter((f) => f.endsWith(".ts"))
        .map((f) => `tests/${f}`);

await esbuild.build({
  entryPoints,
  bundle: true,
  platform: "browser",
  format: "cjs",
  // The k6 of the image parses the script with an old Babel, which does not support "?." and "??".
  target: "es2015",
  plugins: [k6Compatibility],
  // k6 has no Intl and no BigInt.
  inject: ["src/intl.ts", "src/bigint.ts"],
  outdir: "dist",
  // k6 built-in modules must stay external — not bundled
  external: ["k6", "k6/*", "https://jslib.k6.io/*"],
  logLevel: "info",
});
