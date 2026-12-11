/**
 * The k6 of the image has no BigInt. zod creates the limits of `int64` and `uint64` with `BigInt()` when it loads.
 * The tests use no BigInt values, so a number is enough. A number keeps the value exact only up to 2^53.
 */
function BigInt(value: string | number): number {
  return Number(value);
}

// object-inspect calls `BigInt.prototype.valueOf` on an object to find out if the object is a BigInt. No object is a BigInt here.
BigInt.prototype.valueOf = () => {
  throw new TypeError("BigInt is not supported");
};

if (typeof globalThis.BigInt === "undefined") {
  Object.assign(globalThis, { BigInt });
}

// A module, so that the function above does not replace the global BigInt type of TypeScript.
export {};
