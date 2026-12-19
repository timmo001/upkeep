/**
 * `patched(base, part)`: a copy of `base` with `part` laid over it. The
 * API's record types are interfaces over their schemas, which a plain object
 * spread can't be told apart from a class instance on, so the sheets copy
 * records through this one place instead.
 */
export const patched = <T extends object, const P extends object>(
  base: T,
  part: P,
): T & P => Object.assign({}, base, part);
