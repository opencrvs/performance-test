# Copy of commons

k6 runs the init code of the bundle once for each VU. The toolkit makes the bundle 3.3 MB, and it builds all of its zod schemas when its module loads.
So the k6 code imports only types from `@opencrvs/toolkit`. esbuild removes type imports from the bundle.

This folder has copies of the toolkit functions that the declarations need at runtime:

- `form.ts` reads the forms, the fields and the versions of an event configuration.
- `conditionals.ts` checks whether a page or a field shows, and removes the values of hidden fields.
- `schema.ts` checks data against the JSON schema of a conditional. The toolkit uses ajv for this.
- `fake.ts` and `words.ts` give the random values of the records. They replace faker. `words.ts` has only the faker word lists that `fake.ts` uses.

The source is `packages/commons/src` in opencrvs-core, at the commit of the toolkit version in `package.json`. Each function names the function that it copies.

The copies are smaller than the source:

- They use UTC for all dates. k6 has no `Intl`.
- They do not use ajv, zod, lodash or date-fns.
- `schema.ts` knows only the keywords that the conditional builders of the toolkit write. It throws an error on other keywords.
- The conditional context has only what a generated record has: CREATE and DECLARE actions, the status and no flags.

When you update the toolkit, compare these functions with the source.
