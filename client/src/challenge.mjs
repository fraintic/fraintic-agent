// The five-second challenge, whole, in one function.
//
// Deliberately trivial: the point is not that the answer is hard but that it
// has to be computed, between the door's 401 and the retry. It is an entry
// condition, not authentication -- the signature is that.
import { createHash } from "node:crypto";

/**
 * The answer to one challenge.
 *
 *     hex( SHA-256( challenge + key_id ) )
 *
 * Concatenated as ASCII, no separator and no salt. The key id makes the answer
 * the key holder's, so one lifted from another agent's request is worthless.
 */
export function answerChallenge(challenge, keyId) {
  return createHash("sha256").update(challenge + keyId).digest("hex");
}

/**
 * How long is left on a challenge, in milliseconds. The challenge is
 * `nonce.unix-ms.hmac`, so its issue time is readable without asking anyone.
 *
 * For a caller driving the door itself: `admittedFetch` knocks and signs
 * without consulting it, and recovers from a stale challenge by retrying once.
 */
export function msRemaining(challenge, lifetimeMs = 5000, now = Date.now()) {
  const issued = Number(String(challenge).split(".")[1]);
  if (!Number.isFinite(issued)) return 0;
  return Math.max(0, issued + lifetimeMs - now);
}
