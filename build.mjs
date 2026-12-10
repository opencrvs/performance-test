import esbuild from "esbuild";
import { readdir, readFile } from "fs/promises";

/**
 * Changes the BigInt literals of faker, e.g. `0n`, to calls, e.g. `BigInt(0)`.
 * The k6 of the image cannot parse BigInt literals.
 * Only faker.number.bigInt() has them, and the tests do not call it.
 */
const fakerBigIntLiterals = {
  name: "faker-bigint-literals",
  setup(build) {
    build.onLoad(
      { filter: /[\\/]@faker-js[\\/]faker[\\/]dist[\\/].*\.js$/ },
      async ({ path }) => {
        const contents = await readFile(path, "utf8");
        return {
          contents: contents.replace(
            /(?<![\w$."])(\d+)n(?![\w$])/g,
            "BigInt($1)",
          ),
          loader: "js",
        };
      },
    );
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
  plugins: [fakerBigIntLiterals],
  // k6 has no Intl.
  inject: ["src/intl.ts"],
  outdir: "dist",
  // k6 built-in modules must stay external — not bundled
  external: ["k6", "k6/*", "https://jslib.k6.io/*"],
  logLevel: "info",
});
