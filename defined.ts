/** Require a value where a missing entry violates a caller invariant. */
export function defined<T>(value: T): NonNullable<T> {
  if (value === null || value === undefined) throw new Error("Expected a value");
  return value;
}
