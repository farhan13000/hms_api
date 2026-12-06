/** Makes a value safe to store in a Json column or send as JSON: BigInt → number (or string if too big),
 *  Date → ISO string, undefined fields dropped. */
export function toJsonValue(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (_key, v: unknown) => {
      if (typeof v === 'bigint')
        return v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= -BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(v)
          : v.toString();
      return v;
    }) ?? 'null',
  );
}

/** JSON with object keys sorted at every level, so equal objects always give the same string. */
export function stableStringify(value: unknown): string {
  return JSON.stringify(toJsonValue(value), (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : v,
  );
}
