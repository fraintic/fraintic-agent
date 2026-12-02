// JSON-RPC over the door.
//
// MCP revision 2026-07-28: no initialize handshake, no session id, a fresh
// server per request. So a "call" here really is one HTTP request, and there
// is no connection to keep alive.
import { admittedFetch } from "./door.mjs";
import { doorMessage, VERSION } from "./messages.mjs";

/**
 * The revision this client speaks, sent in two places that must agree.
 *
 * Revision 2026-07-28 removed the initialize handshake, so every request
 * carries its own protocol version and capabilities, mirrored into headers so
 * intermediaries can route without parsing the body. A server must reject a
 * request whose header and body disagree with `-32020 HeaderMismatch`, and one
 * sent without this envelope is served by a compatibility path instead.
 */
export const PROTOCOL_VERSION = "2026-07-28";
export const MAX_CLOCK_OFFSET_MS = 5 * 60_000;

/// Identifies this client on every request, which the revision SHOULDs.
const CLIENT_INFO = { name: "fraintic-agent", version: VERSION };

/**
 * Header-safe, or the Base64 sentinel the spec requires.
 *
 * `Mcp-Name` carries a tool name or a resource URI, and neither is guaranteed
 * to be plain ASCII. RFC 9110 allows visible ASCII, space and tab in a field
 * value; anything else, and any value that would be mistaken for the sentinel
 * itself, must be encoded as `=?base64?<b64>?=`.
 */
export function headerSafe(value) {
  const plain = /^[\x20-\x7E]*$/.test(value)
    && value.trim() === value
    && !(value.startsWith("=?base64?") && value.endsWith("?="));
  return plain ? value : `=?base64?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

/**
 * The transport headers for one call.
 *
 * `Mcp-Method` is required on every request; `Mcp-Name` only on the three
 * methods that name a thing -- tools/call, resources/read, prompts/get -- and a
 * server must reject a mismatch. Sending it elsewhere would be inventing a
 * header rather than mirroring a field.
 */
export function transportHeaders(method, params = {}) {
  const headers = {
    "mcp-protocol-version": PROTOCOL_VERSION,
    "mcp-method": method,
  };
  const named = method === "tools/call" || method === "prompts/get" ? params.name
    : method === "resources/read" ? params.uri
    : null;
  if (named != null) headers["mcp-name"] = headerSafe(String(named));
  return headers;
}

/**
 * Read one JSON-RPC response.
 *
 * The server may answer as plain JSON or as a single Server-Sent Event, and
 * which one you get is not worth branching on elsewhere, so it is normalised
 * here. An SSE body is `data: {...}` on its own line.
 */
async function readRpc(res) {
  const text = await res.text();
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  try {
    return JSON.parse((line ?? text).replace(/^data:\s*/, ""));
  } catch {
    throw new Error(`response was not JSON-RPC (${res.status}): ${text.slice(0, 200)}`);
  }
}

/// One JSON-RPC call through the door. Returns the whole envelope, because a
/// payment demand arrives inside `result` and the caller has to see it.
export async function rpc({ origin, site, privateJwk, signatureAgent, method, params = {}, id = 1, fetchImpl = fetch, onTiming, retry = true, clockOffsetMs = 0, onClockOffset }) {
  // The protocol fields go last so a caller cannot overwrite them. `_meta` is
  // shared with the x402 payment authorisation, which uses its own namespaced
  // keys, so the two sit side by side rather than competing.
  const withMeta = {
    ...params,
    _meta: {
      ...(params._meta ?? {}),
      "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
      "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
      "io.modelcontextprotocol/clientCapabilities": {},
    },
  };
  const res = await admittedFetch({
    clockOffsetMs,
    onTiming,
    origin,
    site,
    privateJwk,
    signatureAgent,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: withMeta }),
    headers: transportHeaders(method, withMeta),
    fetchImpl,
  });
  if (res.status === 401) {
    const body = await res.json().catch(() => ({}));

    // Retry once, and only for the two reasons a retry can fix: a challenge
    // that went stale in flight, or one already spent. Every other reason
    // would be retried into the same refusal.
    if (retry && (body.reason === "expired" || body.reason === "challenge")) {
      return rpc({ origin, site, privateJwk, signatureAgent, method, params, id, fetchImpl, onTiming, retry: false, clockOffsetMs, onClockOffset });
    }

    // The third retryable reason, and the only one needing an answer from the
    // refusal itself: re-signing with the same clock reproduces the refusal
    // exactly, while re-signing against the time the site just told us does
    // not. One retry, never a loop.
    if (retry && body.reason === "clock-skew" && body.serverTime) {
      const offset = Date.parse(body.serverTime) - Date.now();
      // Bounded, because the offset also stamps payment authorisations: a site
      // claiming a far-off time would get one spendable for as long as it
      // liked.
      if (Number.isFinite(offset) && Math.abs(offset) > MAX_CLOCK_OFFSET_MS) {
        throw new Error(
          `this machine's clock is ${Math.round(offset / 1000)} s away from the site's; ` +
            `set the system clock (the client corrects at most ${MAX_CLOCK_OFFSET_MS / 60_000} minutes)`
        );
      }
      if (Number.isFinite(offset)) {
        // Handed back so a payment signed after this is stamped in the site's
        // present too; the door judges an authorisation's validAfter by its
        // own clock exactly as it judges a signature's created.
        onClockOffset?.(offset);
        return rpc({
          origin, site, privateJwk, signatureAgent, method, params, id, fetchImpl, onTiming,
          retry: false,
          clockOffsetMs: offset,
        });
      }
    }
    throw new Error(doorMessage(body.reason));
  }

  // Every other non-2xx is a refusal too: a 429 or a 500 is JSON with no
  // `result`, so left unthrown it would print as a value and exit 0, and a
  // caller running unattended has only the exit status to read.
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const detail = [body.reason, body.next].filter(Boolean).join(": ");
    throw new Error(`${site ?? origin} answered ${res.status}${detail ? ` -- ${detail}` : ""}`);
  }
  return readRpc(res);
}

/// The tools this site offers, as `{ name, description, inputSchema }`.
export async function listTools(opts) {
  const body = await rpc({ ...opts, method: "tools/list" });
  return body.result?.tools ?? [];
}

/// Call one tool. Returns the raw MCP tool result rather than the structured
/// value, because for a paid tool that result is the payment demand and losing
/// its shape leaves a caller unable to pay. See pay.mjs.
export async function callTool({ name, arguments: args = {}, _meta, ...opts }) {
  // `_meta` is how a payment authorisation travels: the same call, repeated,
  // with the signed authorisation attached. Omitted entirely when there is
  // none, rather than sent as undefined.
  const params = { name, arguments: args, ...(_meta ? { _meta } : {}) };
  const body = await rpc({ ...opts, method: "tools/call", params });
  if (body.error) throw new Error(`${name} failed: ${body.error.message ?? JSON.stringify(body.error)}`);
  return body.result;
}

/// The structured value a tool returned, for the tools that do not charge.
export function structured(result) {
  return result?.structuredContent ?? null;
}
