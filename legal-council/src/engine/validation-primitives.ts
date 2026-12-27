type Obj = Record<string, unknown>;
export function requireThat(value: unknown): asserts value {
  if (!value) throw new Error('invalid durable input');
}
export function obj(
  value: unknown,
  required: string[],
  optional: string[] = [],
): asserts value is Obj {
  requireThat(value !== null && typeof value === 'object' && !Array.isArray(value));
  const o = value as Obj;
  requireThat(
    required.every((k) => Object.hasOwn(o, k)) &&
      Object.keys(o).every((k) => required.includes(k) || optional.includes(k)),
  );
}
export function list(value: unknown): asserts value is unknown[] {
  requireThat(Array.isArray(value));
}
export function text(value: unknown): asserts value is string {
  requireThat(typeof value === 'string');
}
export function id(value: unknown): asserts value is string {
  text(value);
  requireThat(
    value.length > 0 &&
      value.trim() === value &&
      !Object.hasOwn(Object.prototype, value) &&
      value !== 'prototype',
  );
}
export function nat(value: unknown): asserts value is number {
  requireThat(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
}
export function money(value: unknown): asserts value is number {
  requireThat(
    typeof value === 'number' && Number.isFinite(value) && value >= 0 && !Object.is(value, -0),
  );
}
export function one(value: unknown, choices: readonly unknown[]): void {
  requireThat(choices.includes(value));
}
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b))
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((v, i) => same(v, b[i]))
    );
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const x = a as Obj,
    y = b as Obj,
    keys = Object.keys(x);
  return (
    keys.length === Object.keys(y).length &&
    keys.every((k) => Object.hasOwn(y, k) && same(x[k], y[k]))
  );
}

// Reject cycles, sparse arrays, accessors, symbols, non-enumerable data and exotic objects.
// Validation must apply to exactly the value SQLite can serialize.
export function json(value: unknown, seen = new Set<object>()): void {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
  if (typeof value === 'number') {
    requireThat(Number.isFinite(value) && !Object.is(value, -0));
    return;
  }
  requireThat(typeof value === 'object' && !seen.has(value));
  const array = Array.isArray(value);
  requireThat(
    array
      ? Object.getPrototypeOf(value) === Array.prototype
      : Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null,
  );
  seen.add(value);
  const keys = Reflect.ownKeys(value);
  if (array) requireThat(keys.length === value.length + 1 && keys.includes('length'));
  for (const key of keys) {
    if (array && key === 'length') continue;
    requireThat(typeof key === 'string' && (!array || /^(0|[1-9]\d*)$/.test(key)));
    const d = Object.getOwnPropertyDescriptor(value, key);
    requireThat(d && d.enumerable && 'value' in d);
    json(d.value, seen);
  }
  seen.delete(value);
}
export function optionalText(o: Obj, keys: string[]): void {
  for (const k of keys) if (k in o) text(o[k]);
}
export function stringList(value: unknown): void {
  list(value);
  value.forEach(text);
}
