type Rec = Readonly<Record<string, unknown>>;

export function asRecord(value: unknown): Rec | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  return Object.fromEntries(Object.entries(value));
}

export function findAuditReport(stdout: string): Rec | undefined {
  let parsed: Rec | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue;
    try {
      const obj = asRecord(JSON.parse(trimmed));
      if (obj?.kind === "audit") parsed = obj;
    } catch {
      continue;
    }
  }
  return parsed;
}

function isEmptyList(value: unknown): boolean {
  return value == null || (Array.isArray(value) && value.length === 0);
}

export function hasZeroOtherIssues(parsed: Rec): boolean {
  const s = asRecord(parsed.summary);
  if (
    !s ||
    s.dead_code_issues !== 0 ||
    s.complexity_findings !== 0 ||
    s.duplication_clone_groups !== 0 ||
    s.dead_code_has_errors === true ||
    s.dead_code_skipped === true ||
    s.complexity_skipped === true ||
    s.duplication_skipped === true
  )
    return false;
  const dc = asRecord(parsed.dead_code);
  const cx = asRecord(parsed.complexity);
  const dp = asRecord(parsed.duplication);
  return (
    (!dc || dc.total_issues === 0) &&
    (!cx || (isEmptyList(cx.findings) && isEmptyList(cx.styling_findings))) &&
    (!dp || isEmptyList(dp.clone_groups))
  );
}
