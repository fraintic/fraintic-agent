// RFC 9421 request signing, Web Bot Auth profile.
//
// Thin on purpose: the signing is done by `web-bot-auth`, the same library the
// door verifies with, and what this module adds is the rules the door enforces
// on top of the standard.
import { createHash } from "node:crypto";
import { sign } from "web-bot-auth";
import { signerFromJWK } from "web-bot-auth/crypto";
import { answerChallenge } from "./challenge.mjs";

/**
 * The components the door requires a signature to cover.
 *
 * The standard mandates only @authority; the other six are the door's own rule,
 * and signing fewer than these seven is answered 401 with reason "components".
 *
 * Content-digest and the challenge pair are the two that carry weight. Every
 * call goes to POST /mcp, so method and path separate no two requests. Without
 * the digest, captured Signature headers send any tool call as you until the
 * signature expires. Without the challenge pair, whoever holds the signature
 * can answer the challenge themselves, since the answer is a pure function of a
 * free challenge and a public key id -- so it is computed before signing.
 */
export const REQUIRED_COMPONENTS = [
  "@authority", "@method", "@path", "signature-agent", "content-digest", "challenge", "challenge-response",
];

/// The RFC 9530 `Content-Digest` for a body: `sha-256=:<base64>:`. Must be
/// byte-identical to the door's own, or every request is refused as "digest".
export function contentDigest(body) {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body ?? "", "utf8");
  return `sha-256=:${createHash("sha256").update(bytes).digest("base64")}:`;
}

/// The door refuses a signature whose validity window is longer than five
/// minutes. One minute is plenty for a request that is about to be sent.
export const WINDOW_MS = 60_000;

/// The signature's label. The Signature-Agent dictionary is keyed by it, and
/// that header is itself a covered component, so it is fixed before signing.
export const SIGNATURE_LABEL = "sig1";

/**
 * Build the headers for one signed request.
 *
 * `signatureAgent` names the directory holding the public key: your own domain
 * when you host a JWKS, the site's origin when you registered with it.
 *
 * What gets signed is the public https URL, never the local address the request
 * is dialled at, because the door pins @authority to its configured domain and
 * not to the Host header. Hence the explicit origin here.
 */
export async function signRequest({ privateJwk, origin, signatureAgent, challenge, method = "POST", path = "/mcp", body = "", now = new Date() }) {
  // An empty string is refused with the absent case: it signs a pair the door
  // cannot check, so the request is built only to be turned away.
  if (typeof challenge !== "string" || challenge === "") {
    throw new Error("signRequest needs the door's challenge: it is a signed component");
  }
  const signer = await signerFromJWK(privateJwk);
  const url = new URL(path, origin).toString();
  const headers = {
    // The dictionary form, keyed by the signature label: the draft makes
    // Signature-Agent a Dictionary and the signature covers that one member.
    "signature-agent": `${SIGNATURE_LABEL}="${signatureAgent}"`,
    host: new URL(origin).host,
    // The exact bytes that will be sent: a re-serialised copy of the same
    // object digests to something that will not match what arrives.
    "content-digest": contentDigest(body),
    challenge,
    "challenge-response": answerChallenge(challenge, signer.keyid),
  };
  const descriptor = {
    kind: "request",
    method,
    targetUri: url,
    fields: Object.entries(headers).map(([name, value]) => ({ name, value })),
  };
  // web-bot-auth adds @authority and "signature-agent";key="sig1" itself.
  const signed = await sign(descriptor, {
    signer,
    created: now,
    expires: new Date(now.getTime() + WINDOW_MS),
    label: SIGNATURE_LABEL,
    additionalComponents: REQUIRED_COMPONENTS.filter((c) => c !== "@authority" && c !== "signature-agent"),
  });
  return {
    headers: { ...headers, Signature: signed.signature, "Signature-Input": signed.signatureInput },
    keyId: signer.keyid,
  };
}
