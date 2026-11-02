import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { McpEncryption } from "../src/mcp/encryption.js";

describe("MCP authenticated encryption", () => {
  it("cifra y descifra sin persistir plaintext", () => {
    const encryption = new McpEncryption(new Map([[7, randomBytes(32)]]), 7);
    const secret = { accessToken: "access-secret", refreshToken: "refresh-secret" };
    const envelope = encryption.encrypt(secret, "credential:test");

    expect(envelope.encryptionKeyVersion).toBe(7);
    expect(JSON.stringify(envelope)).not.toContain("access-secret");
    expect(JSON.stringify(envelope)).not.toContain("refresh-secret");
    expect(encryption.decrypt(envelope, "credential:test")).toEqual(secret);
  });

  it("rechaza una clave incorrecta, manipulación y propósito distinto", () => {
    const encryption = new McpEncryption(new Map([[1, randomBytes(32)]]), 1);
    const wrong = new McpEncryption(new Map([[1, randomBytes(32)]]), 1);
    const envelope = encryption.encrypt({ token: "secret" }, "credential:test");

    expect(() => wrong.decrypt(envelope, "credential:test")).toThrow();
    expect(() => encryption.decrypt({ ...envelope, encryptedPayload: `${envelope.encryptedPayload.slice(0, -2)}AA` }, "credential:test")).toThrow();
    expect(() => encryption.decrypt(envelope, "credential:other")).toThrow();
  });

  it("selecciona la clave por versión y falla si no está disponible", () => {
    const oldKey = randomBytes(32);
    const currentKey = randomBytes(32);
    const encryption = new McpEncryption(new Map([[1, oldKey], [2, currentKey]]), 2);
    const envelope = encryption.encrypt({ value: 1 }, "rotation");
    const withoutCurrent = new McpEncryption(new Map([[1, oldKey]]), 1);

    expect(envelope.encryptionKeyVersion).toBe(2);
    expect(() => withoutCurrent.decrypt(envelope, "rotation")).toThrow("versión 2");
  });
});
