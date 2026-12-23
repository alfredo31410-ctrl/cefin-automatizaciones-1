import { describe, expect, it } from "vitest";
import {
  classifyGroupOwnership, parseStandardGroupName,
  type GroupOwnershipInput, type HistoricalOwnershipRule,
} from "../src/messaging/group-ownership.js";

describe("standard group naming", () => {
  it.each(["01", "09", "10", "99", "100", "999", "100000000000000000000"])("preserves G%s exactly", (number) => {
    expect(parseStandardGroupName(`Campaña - G${number} - MARCA`)).toEqual({
      valid: true, normalizedName: `Campaña - G${number} - MARCA`, campaign: "Campaña",
      groupNumber: number, lineCode: "MARCA",
    });
  });

  it("parses from the right, normalizing Unicode and spaces while preserving campaign hyphens", () => {
    expect(parseStandardGroupName("  Educacio\u0301n\u2003-  Nivel 2\u00a0-\u2009g100 - marca-nueva  ")).toEqual({
      valid: true, normalizedName: "Educación - Nivel 2 - g100 - marca-nueva", campaign: "Educación - Nivel 2",
      groupNumber: "100", lineCode: "MARCA-NUEVA",
    });
  });

  it.each([
    ["   ", "EMPTY_NAME"],
    ["Campaña - G1 - MARCA", "INVALID_GROUP_NUMBER"],
    ["Campaña - G00 - MARCA", "INVALID_GROUP_NUMBER"],
    ["Campaña - G001 - MARCA", "INVALID_GROUP_NUMBER"],
    ["Campaña - G01 - MÁRCA", "INVALID_LINE_CODE"],
    ["Campaña - G01 - marca_", "INVALID_LINE_CODE"],
    ["Campaña - G01 - marca-ſur", "INVALID_LINE_CODE"],
    ["Campaña - G01 - marca--nueva", "INVALID_LINE_CODE"],
    [" - G01 - MARCA", "INVALID_FORMAT"],
    ["Campaña - G01", "INVALID_FORMAT"],
    ["Campaña - G01 - MARCA\n", "CONTROL_CHARACTER"],
    ["Campaña\u0085 - G01 - MARCA", "CONTROL_CHARACTER"],
    ["Campaña\u0000 - G01 - MARCA", "CONTROL_CHARACTER"],
    ["Campaña\u2028 - G01 - MARCA", "CONTROL_CHARACTER"],
    ["Campaña\u200b - G01 - MARCA", "CONTROL_CHARACTER"],
  ])("classifies invalid input %j with a stable reason", (name, reason) => {
    expect(parseStandardGroupName(name)).toMatchObject({ valid: false, reason });
  });
});

const lines = [
  { id: "line-1", slug: "marca", active: true },
  { id: "line-2", slug: "otra-marca", active: true },
  { id: "line-3", slug: "inactiva", active: false },
] as const;
const historical: HistoricalOwnershipRule = {
  id: "historical-a", exactName: "Taller histórico", lineId: "line-2",
  explanation: "Campaña histórica revisada para esta línea",
};

function classify(name: string | null, overrides: Partial<GroupOwnershipInput> = {}) {
  return classifyGroupOwnership({ remoteGroup: { uid: "group-a", name }, lines, ...overrides });
}

describe("deterministic group ownership", () => {
  it("resolves a standard line case-insensitively and takes precedence over history", () => {
    const name = "Campaña - G02 - marca";
    expect(classify(name, {
      lines: [{ ...lines[0], slug: " MARCA " }],
      historicalRules: [{ ...historical, exactName: name }],
    })).toMatchObject({
      status: "SUGGESTED", suggestedLineId: "line-1", source: "NAMING_STANDARD", confidence: "HIGH", lineCode: "MARCA",
    });
  });

  it.each([
    ["DESCONOCIDA", "UNKNOWN_LINE"],
    ["INACTIVA", "INACTIVE_LINE"],
  ])("requires review for %s and preserves the parsed code", (lineCode, reason) => {
    const name = `Campaña - G02 - ${lineCode}`;
    expect(classify(name, { historicalRules: [{ ...historical, exactName: name }] })).toMatchObject({
      status: "REVIEW_REQUIRED", source: "NAMING_STANDARD", suggestedLineId: null, lineCode, reason,
    });
  });

  it("fails safely on ambiguous normalized slugs", () => {
    expect(classify("Campaña - G02 - MARCA", {
      lines: [...lines, { id: "line-4", slug: "MARCA", active: true }],
    })).toMatchObject({ status: "REVIEW_REQUIRED", suggestedLineId: null, reason: "AMBIGUOUS_LINE_CODE" });
  });

  it.each(["Grupo VIP 7", "Campaña - G02 - MARCA", "Campaña - G02 - DESCONOCIDA"])(
    "preserves a confirmation when the name %s agrees or offers no competing line", (name) => {
      expect(classify(name, { existingOwnership: { uid: "group-a", lineId: "line-1" } })).toMatchObject({
        status: "CONFIRMED", confirmedLineId: "line-1", suggestedLineId: null,
        source: "EXISTING_CONFIRMED_OWNERSHIP",
      });
    },
  );

  it("keeps the confirmation and returns the contradictory suggestion", () => {
    expect(classify("Campaña - G03 - MARCA", { existingOwnership: { uid: "group-a", lineId: "line-2" } }))
      .toMatchObject({ status: "OWNERSHIP_CONFLICT", confirmedLineId: "line-2",
        suggestedLineId: "line-1", source: "NAMING_STANDARD", confidence: "HIGH" });
  });

  it("matches historical names exactly after normalization and returns the rule evidence", () => {
    expect(classify(" TALLER\u00a0HISTÓRICO ", { historicalRules: [historical] })).toMatchObject({
      status: "SUGGESTED", source: "HISTORICAL_RULE", suggestedLineId: "line-2",
      confidence: "MEDIUM", matchedRules: [historical],
    });
    expect(classify("Otro taller histórico", { historicalRules: [historical] }))
      .toMatchObject({ status: "UNASSIGNED", suggestedLineId: null });
  });

  it("detects ambiguity without depending on rule order", () => {
    const other = { ...historical, id: "historical-b", lineId: "line-1" };
    const run = (historicalRules: readonly HistoricalOwnershipRule[]) => classify(historical.exactName, { historicalRules });
    expect(run([other, historical])).toEqual(run([historical, other]));
    expect(run([other, historical])).toMatchObject({
      status: "REVIEW_REQUIRED", source: "HISTORICAL_RULE", reason: "AMBIGUOUS_HISTORICAL_RULES", suggestedLineId: null,
    });
    expect(run([historical, { ...other, lineId: historical.lineId }])).toMatchObject({
      status: "SUGGESTED", suggestedLineId: historical.lineId,
    });
  });

  it.each([null, "Grupo VIP 7"])("leaves %j unassigned without evidence", (name) => {
    expect(classify(name)).toMatchObject({ status: "UNASSIGNED", suggestedLineId: null });
  });

  it("keeps confirmations independent for groups that share a name", () => {
    const existingOwnership = { uid: "group-a", lineId: "line-2" };
    const name = "Campaña - G03 - MARCA";
    expect(classify(name, { existingOwnership })).toMatchObject({ uid: "group-a", status: "OWNERSHIP_CONFLICT" });
    expect(classify(name, { remoteGroup: { uid: "group-b", name }, existingOwnership })).toMatchObject({
      uid: "group-b", status: "SUGGESTED", suggestedLineId: "line-1",
    });
  });
});
