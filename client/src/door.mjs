// Getting in, and staying in.
//
// Three things happen here: registering a key with a site that will hold it,
// knocking to collect a challenge, and making one admitted request. Everything
// past the door is JSON-RPC, which mcp.mjs layers on top.
import { sign as edSign, createPrivateKey } from "node:crypto";
import { signRequest } from "./signing.mjs";
import { publicFromPrivate } from "./keys.mjs";

/// What a registration proof signs; the site builds the same message.
export const registrationMessage = (origin, nonce) => `anthro-key-registration-v1\n${origin}\n${nonce}`;

/// A site's nonce is `nonce.unix-ms.hmac`. Anything else is not signed: a
/// hostile site could hand over the bytes of a request it wants signed.
const NONCE_SHAPE = /^[A-Za-z0-9_-]{43}\.\d{13}\.[0-9a-f]{64}$/;

/**
 * Register a key with the site, for an agent with no domain of its own.
 *
 * Two requests: the site issues a nonce, and the proof is that nonce signed
 * with the key being registered, which stops anyone registering a public key
 * lifted from somebody else's published directory. An agent that hosts its own
 * JWKS skips this entirely.
 *
 * `site` is the public origin the proof is bound to, `origin` is where the
 * requests go: the same split every signed request makes.
 */
export async function registerKey({ origin, site = origin, privateJwk, fetchImpl = fetch }) {
  const nonceRes = await fetchImpl(new URL("/keys/nonce", origin));
  if (!nonceRes.ok) throw new Error(`nonce request failed: ${nonceRes.status}`);
  const { nonce } = await nonceRes.json();
  if (typeof nonce !== "string" || !NONCE_SHAPE.test(nonce)) throw new Error("the site's nonce is not shaped nonce.ms.hmac; refusing to sign it");

  const key = createPrivateKey({ key: privateJwk, format: "jwk" });
  const proof = edSign(null, Buffer.from(registrationMessage(new URL(site).origin, nonce), "utf8"), key).toString("base64url");

  const res = await fetchImpl(new URL("/keys", origin), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jwk: publicFromPrivate(privateJwk), nonce, proof }),
  });
  const body = await readJson(res, `${origin}/keys`);
  if (res.status !== 201) {
    // reason is one of: proof, nonce, invalid-jwk, rate-limited.
    throw new Error(`registration refused (${res.status}): ${body.reason ?? "unknown"}`);
  }
  return body.keyId;
}

/**
 * Read a JSON body, or say what actually came back.
 *
 * `res.json()` on a proxy error page throws `Unexpected token '<'`, which names
 * neither the site, the status, nor anything to do about it, and bypasses the
 * DOOR_REASONS table on the way past.
 */
async function readJson(res, what) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    const snippet = text.replace(/\s+/g, " ").trim().slice(0, 200);
    throw new Error(`${what} answered ${res.status} with something that is not JSON: ${snippet || "(empty body)"}`);
  }
}

/// Knock, and collect a challenge. An unsigned POST earns a 401 whose body
/// carries a fresh challenge: the intended first request, not a failure.
export async function knock({ origin, path = "/mcp", fetchImpl = fetch }) {
  const res = await fetchImpl(new URL(path, origin), { method: "POST" });
  const body = await readJson(res, `${origin}${path}`);
  if (!body.challenge) throw new Error(`no challenge in a ${res.status} response`);
  return body;
}

/**
 * One admitted request: knock, sign, answer, send.
 *
 * A fresh challenge per request, always: each answers once and lives five
 * seconds, so a caller holding one for later would be holding something already
 * dead. Hence the knock here rather than a challenge argument.
 *
 * `origin`, `site` and `signatureAgent` collapse to one value in ordinary use
 * and come apart the moment anything sits in front of the server; `signRequest`
 * in signing.mjs says what each is for.
 */
export async function admittedFetch({ origin, site = origin, privateJwk, signatureAgent = site, path = "/mcp", body, headers: extraHeaders = {}, fetchImpl = fetch, onTiming, clockOffsetMs = 0 }) {
  const started = Date.now();
  // The `challenge` tool saves nothing here: minting the next challenge is
  // itself a signed call.
  const { challenge } = await knock({ origin, path, fetchImpl });
  const answering = Date.now();
  // `body` is passed through to fetch unchanged below, so what content-digest
  // hashes is exactly what goes on the wire.
  //
  // `clockOffsetMs` is 0 except on the one retry after a `clock-skew` refusal,
  // where it carries this machine's difference from the site's clock so the
  // retry is stamped in the site's present. It shifts the timestamp only.
  const { headers } = await signRequest({
    privateJwk, origin: site, signatureAgent, challenge, path, body,
    now: new Date(Date.now() + clockOffsetMs),
  });
  const sent = Date.now();

  const res = await fetchImpl(new URL(path, origin), {
    method: "POST",
    headers: {
      // The transport's metadata headers need not be signed: they mirror body
      // values that content-digest already binds, so one that disagreed is
      // caught by the server's header-body validation.
      //
      // Spread first, so the signed headers win every collision: spread last,
      // a caller passing `challenge` would replace the pair the signature
      // covers.
      ...extraHeaders,
      ...headers,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body,
  });

  // Reported: the knock going out to the answer going out, the nearest a client
  // gets to the door's own measure. The response wait is reported beside it, not
  // inside it: a paid call answers only once the payment has settled.
  onTiming?.(sent - started, CHALLENGE_LIFETIME_MS, Date.now() - started);
  return res;
}

/// The window the door allows. Named rather than repeated as a literal: the
/// client reports it, and a wrong number there is worse than none.
export const CHALLENGE_LIFETIME_MS = 5000;
