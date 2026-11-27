"use strict";

/**
 * The MCP secret store (docs/huntian/spec.md §8.1).
 *
 * A server registration never holds a plaintext credential: it holds a
 * `{ secretRef }` handle, and this store resolves it against an
 * OS-encrypted file in the agent data home.
 *
 * The plaintext never crosses back to the renderer. The main process
 * resolves it at spawn/request time and hands the resolved value straight to
 * the child process or to the HTTP request.
 *
 * When the OS keychain is unavailable the store refuses to persist: writing
 * the credential in the clear would defeat the whole point of the handle.
 */

const path = require("node:path");
const { randomBytes } = require("node:crypto");

const { enqueueForDirectory, readJsonFile, writeJsonAtomic } = require("./writeQueue.cjs");

const MAX_SECRETS = 128;
const MAX_SECRET_BYTES = 64 * 1024;
const SECRET_REF_PATTERN = /^mcpsec_[0-9a-f]{32}$/;

class McpSecretError extends Error {
  constructor(message, code = "invalid") {
    super(message);
    this.name = "McpSecretError";
    this.code = code;
  }
}

function createMcpSecretStore({ root, safeStorage }) {
  const secretsFile = path.join(root, "mcp", "secrets.json");

  function assertUsable() {
    if (!safeStorage || typeof safeStorage.encryptString !== "function") {
      throw new McpSecretError(
        "OS-backed encryption is unavailable, so MCP credentials cannot be stored.",
        "unavailable",
      );
    }
    if (typeof safeStorage.isEncryptionAvailable === "function"
      && !safeStorage.isEncryptionAvailable()) {
      throw new McpSecretError(
        "OS-backed encryption is unavailable, so MCP credentials cannot be stored.",
        "unavailable",
      );
    }
    if (typeof safeStorage.getSelectedStorageBackend === "function"
      && safeStorage.getSelectedStorageBackend() === "basic_text") {
      throw new McpSecretError(
        "The platform keychain is unavailable, so MCP credentials cannot be stored.",
        "unavailable",
      );
    }
  }

  async function readAll() {
    const raw = await readJsonFile(secretsFile);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const secrets = raw.secrets && typeof raw.secrets === "object" ? raw.secrets : {};
    return secrets;
  }

  /** Stores a credential and returns the handle a registration points at. */
  async function put(plaintext) {
    if (typeof plaintext !== "string" || plaintext.length === 0) {
      throw new McpSecretError("The credential is empty.");
    }
    if (Buffer.byteLength(plaintext, "utf8") > MAX_SECRET_BYTES) {
      throw new McpSecretError("The credential is too large.");
    }
    assertUsable();
    const secretRef = `mcpsec_${randomBytes(16).toString("hex")}`;
    const encrypted = safeStorage.encryptString(plaintext).toString("base64");
    await enqueueForDirectory(path.dirname(secretsFile), async () => {
      const secrets = await readAll();
      const next = { ...secrets, [secretRef]: encrypted };
      const keys = Object.keys(next);
      if (keys.length > MAX_SECRETS) {
        // Drop the oldest entries rather than refusing to store anything.
        const trimmed = {};
        for (const key of keys.slice(keys.length - MAX_SECRETS)) trimmed[key] = next[key];
        await writeJsonAtomic(secretsFile, { v: 1, secrets: trimmed });
        return;
      }
      await writeJsonAtomic(secretsFile, { v: 1, secrets: next });
    });
    return { secretRef };
  }

  /** Resolves a handle to its plaintext. Throws when it cannot be read. */
  async function get(secretRef) {
    if (typeof secretRef !== "string" || !SECRET_REF_PATTERN.test(secretRef)) {
      throw new McpSecretError("The secret reference is invalid.");
    }
    const secrets = await readAll();
    const encrypted = secrets[secretRef];
    if (typeof encrypted !== "string") {
      throw new McpSecretError("The secret could not be found.", "not-found");
    }
    assertUsable();
    try {
      return safeStorage.decryptString(Buffer.from(encrypted, "base64"));
    } catch {
      throw new McpSecretError("The secret could not be decrypted.", "unavailable");
    }
  }

  async function remove(secretRef) {
    if (typeof secretRef !== "string" || !SECRET_REF_PATTERN.test(secretRef)) return false;
    await enqueueForDirectory(path.dirname(secretsFile), async () => {
      const secrets = await readAll();
      if (!(secretRef in secrets)) return;
      const next = { ...secrets };
      delete next[secretRef];
      await writeJsonAtomic(secretsFile, { v: 1, secrets: next });
    });
    return true;
  }

  /** The handles that exist — never their values. */
  async function list() {
    const secrets = await readAll();
    return Object.keys(secrets);
  }

  return { file: secretsFile, put, get, remove, list };
}

module.exports = {
  McpSecretError,
  createMcpSecretStore,
  SECRET_REF_PATTERN,
};
