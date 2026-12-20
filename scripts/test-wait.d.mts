/*
 * Types for test-wait.mjs, so the TypeScript tests under src/ can use the same
 * `until` and `nextTurn` the scripts/ tests use. The reasoning is in the .mjs.
 */
export function until<T>(label: string, condition: () => T | Promise<T>, options?: { unless?: Promise<unknown> }): Promise<NonNullable<T>>;

export function nextTurn(): Promise<void>;

export function holds(assertion: () => unknown): () => Promise<boolean>;
