/**
 * A deep copy of a document or a part of one (plain objects, arrays, numbers, strings, booleans,
 * null). Its strings are the very strings of the original: `structuredClone` writes every string
 * anew, and a design with imported files holds their contents as strings of many megabytes. Each
 * change to the design copies the document for the undo history, so a design with 60 MB of imports
 * took 60 MB more with every step until the app ran out of memory (2026-11-27).
 */
export function cloneJson<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item: unknown) => cloneJson(item)) as T;

  if (value !== null && typeof value === "object") {
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value)) copy[key] = cloneJson((value as Record<string, unknown>)[key]);

    return copy as T;
  }

  return value;
}

/**
 * Makes a document and all it holds unchangeable, in test runs only. Documents share their parts
 * with the documents before them in the undo history and with their saved versions; code that
 * changed one in place would change them all, and under test that throws instead. Parts frozen
 * earlier are not walked again.
 */
export function frozenInTests<T>(value: T): T {
  return TESTING ? deepFreeze(value) : value;
}

const TESTING =
  typeof process !== "undefined" &&
  (process.env as Record<string, string | undefined>)["NODE_ENV"] === "test";

export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;

  Object.freeze(value);
  for (const item of Object.values(value)) deepFreeze(item);

  return value;
}
