export type JsonParseResult =
  | { readonly kind: "ok"; readonly value: unknown }
  | { readonly kind: "invalid"; readonly detail: string };

export function byCodeUnit(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function listEntriesInOrder<T>(
  map?: ReadonlyMap<string, T>,
): readonly (readonly [string, T])[] {
  return [...(map ?? [])].toSorted(([left], [right]) =>
    byCodeUnit(left, right),
  );
}

export function asPlainObject(
  value: unknown,
): ReadonlyMap<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return new Map<string, unknown>(Object.entries(value));
}

export function parseJsonValue(text: string): JsonParseResult {
  try {
    return { kind: "ok", value: JSON.parse(text) as unknown };
  } catch (error) {
    return {
      kind: "invalid",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export function parseJsonRecord(
  text: string,
  where: string,
  expectedShape: string,
  problems: string[],
): ReadonlyMap<string, unknown> | undefined {
  const parsed = parseJsonValue(text);
  if (parsed.kind === "invalid") {
    problems.push(`${where} is not valid JSON: ${parsed.detail}`);
    return undefined;
  }
  const own = asPlainObject(parsed.value);
  if (own === undefined) {
    problems.push(`${where} must be ${expectedShape}`);
    return undefined;
  }
  return own;
}

export function parseRecordedTextList(
  value: unknown,
  where: string,
  field: string,
  problems: string[],
): readonly string[] {
  if (!Array.isArray(value)) {
    problems.push(`${where}: field "${field}" must be an array of strings`);
    return [];
  }
  const items: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0) {
      problems.push(
        `${where}: field "${field}" must contain only non-empty strings`,
      );
      return [];
    }
    items.push(item);
  }
  return items;
}
