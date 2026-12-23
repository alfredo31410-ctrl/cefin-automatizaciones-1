export type StandardGroupName =
  | { valid: true; normalizedName: string; campaign: string; groupNumber: string; lineCode: string }
  | { valid: false; normalizedName?: string; reason: InvalidGroupNameReason };

type InvalidGroupNameReason =
  | "EMPTY_NAME"
  | "CONTROL_CHARACTER"
  | "INVALID_FORMAT"
  | "INVALID_GROUP_NUMBER"
  | "INVALID_LINE_CODE";

const forbiddenCharacters = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const normalizeName = (name: string) => name.normalize("NFC").trim().replace(/\s+/gu, " ");
const separator = " - ";

export function parseStandardGroupName(name: string): StandardGroupName {
  if (forbiddenCharacters.test(name)) return { valid: false, reason: "CONTROL_CHARACTER" };
  const normalizedName = normalizeName(name);
  if (!normalizedName) return { valid: false, normalizedName, reason: "EMPTY_NAME" };

  const lineStart = normalizedName.lastIndexOf(separator);
  const prefix = lineStart < 0 ? "" : normalizedName.slice(0, lineStart);
  const numberStart = prefix.lastIndexOf(separator);
  if (numberStart <= 0) {
    return { valid: false, normalizedName, reason: "INVALID_FORMAT" };
  }

  const campaign = prefix.slice(0, numberStart);
  const number = prefix.slice(numberStart + separator.length);
  const lineCode = normalizedName.slice(lineStart + separator.length);
  if (!/^[gG](?:0[1-9]|[1-9][0-9]+)$/u.test(number)) {
    return { valid: false, normalizedName, reason: "INVALID_GROUP_NUMBER" };
  }
  if (!/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/u.test(lineCode)) {
    return { valid: false, normalizedName, reason: "INVALID_LINE_CODE" };
  }

  return {
    valid: true, normalizedName, campaign, groupNumber: number.slice(1), lineCode: lineCode.toUpperCase(),
  };
}

export interface OwnershipLine {
  id: string;
  slug: string;
  active: boolean;
}

export interface HistoricalOwnershipRule {
  id: string;
  exactName: string;
  lineId: string;
  explanation: string;
}

export interface GroupOwnershipInput {
  remoteGroup: { uid: string; name: string | null };
  lines: readonly OwnershipLine[];
  // Confirmations are looked up by UID in the caller's connection scope.
  existingOwnership?: { uid: string; lineId: string };
  historicalRules?: readonly HistoricalOwnershipRule[];
}

type ReviewReason = "UNKNOWN_LINE" | "INACTIVE_LINE" | "AMBIGUOUS_LINE_CODE" | "AMBIGUOUS_HISTORICAL_RULES";

type OwnershipEvidence =
  | { source: "NAMING_STANDARD"; lineCode: string }
  | { source: "HISTORICAL_RULE"; matchedRules: readonly HistoricalOwnershipRule[] };

type OwnershipSuggestion = OwnershipEvidence & { suggestedLineId: string; confidence: "HIGH" | "MEDIUM" };

export type GroupOwnershipResult = { uid: string; parsedName: StandardGroupName } & (
  | { status: "CONFIRMED"; source: "EXISTING_CONFIRMED_OWNERSHIP"; confirmedLineId: string; suggestedLineId: null }
  | ({ status: "OWNERSHIP_CONFLICT"; confirmedLineId: string } & OwnershipSuggestion)
  | ({ status: "SUGGESTED" } & OwnershipSuggestion)
  | ({ status: "REVIEW_REQUIRED"; reason: ReviewReason; suggestedLineId: null } & OwnershipEvidence)
  | { status: "UNASSIGNED"; suggestedLineId: null }
);

type OwnershipSignal = OwnershipSuggestion | (OwnershipEvidence & { suggestedLineId: null; reason: ReviewReason });

function resolveLine(matches: readonly OwnershipLine[], ambiguous: ReviewReason) {
  if (matches.length > 1) return { suggestedLineId: null, reason: ambiguous } as const;
  const [line] = matches;
  if (!line) return { suggestedLineId: null, reason: "UNKNOWN_LINE" } as const;
  if (!line.active) return { suggestedLineId: null, reason: "INACTIVE_LINE" } as const;
  return { suggestedLineId: line.id } as const;
}

function ownershipSignal(
  parsed: StandardGroupName, lines: readonly OwnershipLine[], rules: readonly HistoricalOwnershipRule[],
): OwnershipSignal | undefined {
  if (parsed.valid) {
    const code = parsed.lineCode.toLowerCase();
    const resolved = resolveLine(lines.filter(({ slug }) => normalizeName(slug).toLowerCase() === code), "AMBIGUOUS_LINE_CODE");
    const evidence = { source: "NAMING_STANDARD", lineCode: parsed.lineCode } as const;
    return resolved.suggestedLineId === null ? { ...evidence, ...resolved } : { ...evidence, ...resolved, confidence: "HIGH" };
  }

  if (!parsed.normalizedName) return;
  const name = parsed.normalizedName.toLowerCase();
  const matchedRules = rules.filter((rule) =>
    !forbiddenCharacters.test(rule.exactName) && normalizeName(rule.exactName).toLowerCase() === name,
  ).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  if (matchedRules.length === 0) return;

  const evidence = { source: "HISTORICAL_RULE" as const, matchedRules };
  const targets = new Set(matchedRules.map(({ lineId }) => lineId));
  if (targets.size > 1) {
    return { ...evidence, suggestedLineId: null, reason: "AMBIGUOUS_HISTORICAL_RULES" };
  }
  const resolved = resolveLine(lines.filter(({ id }) => targets.has(id)), "AMBIGUOUS_HISTORICAL_RULES");
  return resolved.suggestedLineId === null ? { ...evidence, ...resolved } : { ...evidence, ...resolved, confidence: "MEDIUM" };
}

export function classifyGroupOwnership(input: GroupOwnershipInput): GroupOwnershipResult {
  const { remoteGroup: { uid, name }, lines, existingOwnership, historicalRules = [] } = input;
  const parsedName = parseStandardGroupName(name ?? "");
  const signal = ownershipSignal(parsedName, lines, historicalRules);
  const group = { uid, parsedName };

  if (existingOwnership?.uid === uid) {
    const confirmedLineId = existingOwnership.lineId;
    if (signal && signal.suggestedLineId !== null && signal.suggestedLineId !== confirmedLineId) {
      return { ...group, ...signal, status: "OWNERSHIP_CONFLICT", confirmedLineId };
    }
    return { ...group, status: "CONFIRMED", source: "EXISTING_CONFIRMED_OWNERSHIP", confirmedLineId, suggestedLineId: null };
  }
  if (!signal) return { ...group, status: "UNASSIGNED", suggestedLineId: null };
  if (signal.suggestedLineId === null) return { ...group, ...signal, status: "REVIEW_REQUIRED" };
  return { ...group, ...signal, status: "SUGGESTED" };
}
