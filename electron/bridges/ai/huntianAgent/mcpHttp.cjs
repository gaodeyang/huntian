"use strict";

/**
 * The HTTP transport for MCP servers (docs/huntian/spec.md §8.1).
 *
 * The request is made here, in the main process, because a `secretRef`
 * header must never be resolved in the renderer. The renderer owns the
 * JSON-RPC framing: it receives the raw status, headers and body and parses
 * the answer itself.
 *
 * Redirects are not followed — an MCP endpoint that redirects is either
 * misconfigured or hostile, and following one would send the credential to
 * a host the user never named.
 */

const http = require("node:http");
const https = require("node:https");

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

class McpHttpError extends Error {
  constructor(message, code = "request-failed") {
    super(message);
    this.name = "McpHttpError";
    this.code = code;
  }
}

function normalizeResponseHeaders(raw) {
  const headers = {};
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (value === undefined) continue;
    headers[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
  }
  return headers;
}

/**
 * Performs one MCP HTTP request. `resolvedHeaders` are the server's own
 * headers with their secrets already resolved.
 */
async function performMcpHttpRequest({
  url,
  method = "POST",
  headers = {},
  body,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  resolveAgent,
}) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new McpHttpError("The MCP endpoint URL is invalid.", "invalid-url");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new McpHttpError("The MCP endpoint must use http or https.", "invalid-url");
  }

  const agent = resolveAgent ? await resolveAgent(url) : undefined;
  const lib = parsed.protocol === "https:" ? https : http;

  return new Promise((resolve, reject) => {
    const request = lib.request(
      parsed,
      {
        method,
        headers: {
          ...headers,
          ...(body !== undefined && body !== null && !hasHeader(headers, "content-length")
            ? { "content-length": Buffer.byteLength(String(body), "utf8") }
            : {}),
        },
        ...(agent ? { agent } : {}),
      },
      (response) => {
        const chunks = [];
        let size = 0;
        response.on("data", (chunk) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            request.destroy();
            reject(new McpHttpError("The MCP server response is too large.", "too-large"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: normalizeResponseHeaders(response.headers),
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        response.on("error", (error) => {
          reject(new McpHttpError(error?.message ?? String(error)));
        });
      },
    );
    request.setTimeout(timeoutMs, () => {
      request.destroy();
      reject(new McpHttpError(`The MCP server did not answer within ${timeoutMs} ms.`, "timeout"));
    });
    request.on("error", (error) => {
      reject(new McpHttpError(error?.message ?? String(error)));
    });
    if (body !== undefined && body !== null) request.write(String(body));
    request.end();
  });
}

function hasHeader(headers, name) {
  return Object.keys(headers ?? {}).some(key => key.toLowerCase() === name);
}

module.exports = {
  McpHttpError,
  performMcpHttpRequest,
  DEFAULT_TIMEOUT_MS,
  MAX_RESPONSE_BYTES,
};
