import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export interface EncryptedEnvelope {
  encryptedPayload: string;
  encryptionIv: string;
  authTag: string;
  encryptionKeyVersion: number;
}

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;

export class McpEncryption {
  constructor(
    private readonly keys: ReadonlyMap<number, Buffer>,
    private readonly currentKeyVersion: number,
  ) {
    const current = keys.get(currentKeyVersion);
    if (!current || current.length !== 32) {
      throw new Error("La clave MCP activa debe tener exactamente 32 bytes");
    }
    for (const key of keys.values()) {
      if (key.length !== 32) throw new Error("Todas las claves MCP deben tener exactamente 32 bytes");
    }
  }

  static fromBase64(encodedKey: string, keyVersion = 1): McpEncryption {
    const normalized = encodedKey.trim();
    const key = Buffer.from(normalized, "base64");
    if (key.length !== 32 || key.toString("base64").replace(/=+$/u, "") !== normalized.replace(/=+$/u, "")) {
      throw new Error("MCP_CREDENTIALS_ENCRYPTION_KEY debe ser una clave base64 válida de 32 bytes");
    }
    return new McpEncryption(new Map([[keyVersion, key]]), keyVersion);
  }

  encrypt(value: unknown, purpose: string): EncryptedEnvelope {
    const key = this.requireKey(this.currentKeyVersion);
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, key, iv);
    cipher.setAAD(this.additionalData(purpose, this.currentKeyVersion));
    const plaintext = Buffer.from(JSON.stringify(value), "utf8");
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);

    return {
      encryptedPayload: encrypted.toString("base64"),
      encryptionIv: iv.toString("base64"),
      authTag: cipher.getAuthTag().toString("base64"),
      encryptionKeyVersion: this.currentKeyVersion,
    };
  }

  decrypt<T>(envelope: EncryptedEnvelope, purpose: string): T {
    const key = this.requireKey(envelope.encryptionKeyVersion);
    const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(envelope.encryptionIv, "base64"));
    decipher.setAAD(this.additionalData(purpose, envelope.encryptionKeyVersion));
    decipher.setAuthTag(Buffer.from(envelope.authTag, "base64"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(envelope.encryptedPayload, "base64")),
      decipher.final(),
    ]);
    return JSON.parse(plaintext.toString("utf8")) as T;
  }

  private requireKey(version: number): Buffer {
    const key = this.keys.get(version);
    if (!key) throw new Error(`No existe una clave MCP para la versión ${version}`);
    return key;
  }

  private additionalData(purpose: string, version: number): Buffer {
    return Buffer.from(`cefin:mcp:${purpose}:v${version}`, "utf8");
  }
}
