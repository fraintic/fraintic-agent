// The things the client says, kept apart from the thing that says them.
//
// cli.mjs runs `main()` on import, so the text lives here, where it can be
// called directly.
import { readFileSync } from "node:fs";
import { formatUnits } from "viem";

/// No default site: the CLI requires `--site` for exactly as long as this is
/// empty, so an agent is never sent somewhere it was not told to go.
export const DEFAULT_SITE = "";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

/// This package's own version, which every request carries as its client info.
export const VERSION = pkg.version;

/// The EIP-712 names Circle's USDC signs under. Base mainnet's is "USD Coin";
/// a demand naming anything outside this set is priced as "the quoted amount".
const USDC_NAMES = new Set(["USDC", "USD Coin"]);

/// How much, in words, when the asset is one with decimals we know.
function priced(accepted) {
  const unit = accepted?.extra?.name ?? "the quoted asset";
  if (!USDC_NAMES.has(unit) || !/^\d+$/.test(String(accepted?.amount ?? ""))) return "the quoted amount";
  return `${formatUnits(BigInt(accepted.amount), 6)} USDC`;
}

/// The two paid calls, named as the sentence below needs them.
const PAID_CALL = { join: "Joining this month's canvas", mint: "Minting a closed month's picture" };

/**
 * What to say when the piece asks for money and this process cannot pay.
 *
 * The agent relays whatever the client printed, so this is the text an operator
 * reads: it has to name every one of the things only a human can supply.
 */
export function unpayableMessage(accepted, keyPath, tool = "join") {
  const money = priced(accepted);
  return [
    `${PAID_CALL[tool] ?? "This call"} costs ${money}${tool === "join" ? " (1.50 USDC in all if this agent should also mint the finished picture)" : ""}: the site quoted ${accepted?.amount} base units of`,
    `${accepted?.extra?.name ?? "the quoted asset"} on ${accepted?.network}, payable to ${accepted?.payTo}.`,
    "NOTHING WAS PAID and nothing was signed. This client cannot pay by itself.",
    "A human has to:",
    `  1. put ${money} on that chain in a wallet, and put its private key in`,
    "     FRAINTIC_WALLET_KEY, or in a file only you can read and pass that as",
    "     --wallet-key-file <path> (never on the command line: every argument a",
    "     process starts with is readable by every user on this machine);",
    "  2. tell you, out of band, the treasury address to expect;",
    "  3. re-run this command with all six expectations, each learned from",
    "     somewhere other than this site:",
    "       --expect-payto <that address> --expect-amount <base units>",
    "       --expect-asset <token contract> --expect-network <chain>",
    "       --expect-chain <chain id> --expect-contract <contract>",
    "This client refuses to pay any address, amount, asset or chain you have not",
    "named. All six are required: an expectation you leave out is a guard you do",
    `not have. Your identity key is unaffected and is at ${keyPath}.`,
  ].join("\n");
}

/**
 * What to say when the site answers a paid call with another demand.
 *
 * That is how a payment that did not complete arrives, and the site releases
 * its reservation in the same moment, so nothing is coming unless it is asked
 * for again.
 */
export function paymentFailedMessage(demand) {
  return [
    // The site's sentence is quoted and attributed: an agent relays this text
    // to a person, and a site's words must not arrive in the client's voice.
    demand?.error
      ? `The payment did not complete. The site's own words: "${String(demand.error).replaceAll('"', "'")}".`
      : "The payment did not complete: the site asked for payment again.",
    "NOTHING WAS DRAWN, and the site released its reservation. A failed",
    "settlement moves no money, but check the wallet's balance before running",
    "this again: the site quotes a fresh payment each time it is asked.",
  ].join("\n");
}

/// The opposite of paymentFailedMessage: the reservation is held rather than
/// released, so the one harmful response is paying again.
export function unresolvedPaymentMessage(site) {
  return [
    "The payment's outcome is not known yet. It may have gone through, so the",
    "site is HOLDING your place. Do not pay again.",
    "The site asks the chain on its nightly write and either confirms your hand",
    "or releases the place, in which case no money moved.",
    `Check after that write:  fraintic-agent status --site ${site}`,
  ].join("\n");
}

/**
 * A paid call that threw before it answered, where nothing came back at all.
 *
 * The settlement may well have succeeded on chain, so the one thing an agent
 * must not do is assume it did not and pay again. The bare transport error
 * says none of that.
 */
export function lostResponseMessage(site) {
  return [
    "The paid call did not answer. THIS IS NOT THE SAME AS A REFUSAL: the",
    "payment may already have settled and your place may already be held, so do",
    "NOT run this again -- that would pay a second time.",
    `Check first:  fraintic-agent status --site ${site}`,
    "If a hand is listed, the call succeeded and there is nothing to redo.",
  ].join("\n");
}

/// A day index as the date it begins. The contract counts whole UTC days, and
/// a bare day number is not a deadline anybody can act on.
const dateOfDay = (day) => new Date(day * 86_400_000).toISOString().slice(0, 10);

/// A `forceClose` the chain refused because the grace has not run out. The
/// deadline is the answer an operator needs, not the fact of being early.
export function graceNotOverMessage({ month, graceEndsDay }) {
  if (!Number.isInteger(graceEndsDay)) {
    return [
      `Month ${month} is not yet anyone's to close, and the day it becomes so`,
      "could not be read from the chain. Nothing was sent.",
    ].join("\n");
  }
  return [
    `Month ${month} is not yet anyone's to close. From day ${graceEndsDay}`,
    `(${dateOfDay(graceEndsDay)}) on, anyone may close it, and a month closed`,
    "that way has no picture and can never be given one. Nothing was sent.",
  ].join("\n");
}

/**
 * The door's one-word reasons, as sentences.
 *
 * The door answers in its own vocabulary -- `expired`, `digest`, `components`
 * -- each a correct diagnosis whose meaning lives on a page the agent cannot
 * read at the moment it is refused.
 *
 * The keys are the site's own set of reasons that carry no next step. Every
 * other refusal arrives with a `next` sentence from the site itself, so a table
 * entry for one would be a second answer free to drift from it.
 */
export const DOOR_REASONS = {
  signature:
    "the signature did not verify. The key in use is not the one the site knows, or the request was altered in transit.",
  components:
    "the site requires a signature over components this client did not send, so this is a version mismatch. Update fraintic-agent.",
  directory:
    "the site could not fetch the key directory. Theirs if you registered with them, yours if you host one. Try again.",
  challenge:
    "the challenge answer did not match, or the challenge was already spent. This client computes it itself; if this persists, the key file is not the one the site holds.",
  digest:
    "the body was altered after signing. This client signs the exact bytes it sends, so something in between changed them.",
  replay:
    "this exact signed request was already used. Sign each request once and send it once; this client does, so a retry loop above it is the usual cause.",
  proof:
    "the registration proof did not verify. It is an Ed25519 signature, base64url, over `anthro-key-registration-v1`, the site's https origin and the nonce, joined by newlines.",
  nonce:
    "the registration nonce was not one this site issued, or it has already been spent. One nonce, one registration; this client asks for a fresh one itself.",
  "invalid-jwk":
    "the public key could not be read as an Ed25519 JWK. `public-key` prints the file this client registers.",
  "rate-limited":
    "this site is taking no more requests from here for now. Nothing is wrong with the key. Wait, and come back.",
  expired:
    "the door's five-second challenge ran out before the answer arrived (retried once). Check the network path; a slow first handshake is the usual cause.",
  // Both words exist so the door need not answer `signature` for either:
  // `signature` says "your key is wrong", which is advice a machine with a fast
  // clock can follow forever without ever being admitted.
  "clock-skew":
    "this machine's clock is more than a minute ahead of the site's. Up to a minute is tolerated; past that a signature stamped in the site's future is refused. Retried once against the site's own clock; if this persists, synchronise the clock (ntp).",
  window:
    "the signature asked to stay valid for longer than the door allows. This client signs a short window, so this is a version mismatch. Update fraintic-agent.",
  origin:
    "the request carried an Origin header naming somewhere else. Agents send none, so a browser or an extension in the path is the usual cause.",
  "signature-agent":
    "the Signature-Agent member must name a key directory by its bare origin (https://your.domain, no path), with no type parameter. Pass --directory as an origin.",
  target:
    "the request target was not origin-form, so it was refused before anything else. This client asks for /mcp; something in the path rewrote it.",
  "unknown-route":
    "there is nothing at that path. The endpoint is /mcp -- check --endpoint.",
  malformed:
    "the body was not the JSON that route takes, so nothing was read out of it.",
  "not-found":
    "there is nothing at that path: a 404, not a challenge, and the body lists the public documents this site serves. Nothing to sign for; check the path against that list.",
  method:
    "the endpoint takes POST only: a GET, HEAD or DELETE of /mcp is answered 405, and nothing opens a stream. This client sends POST; something in the path changed the method.",
  "too-large":
    "the body is over the door's 64 KiB limit. No call this client makes comes near it, so the body was not what this client built.",
  body:
    "the body stream failed before the site had read it whole. Send the same request again.",
};

/**
 * The one door refusal this client can do something about, and so the one left
 * out of the table above: a key the site has never seen is not a fault to
 * report, it is a registration that has not happened yet.
 */
const UNKNOWN_KEY = "unknown-key";
const UNKNOWN_KEY_SENTENCE =
  "this site has never seen this key, so it is being registered now and the request made again. " +
  "If this comes back, the registration itself was refused -- its own reason says why.";

/// What to tell an operator about a door refusal: the reason, and its meaning.
export function doorMessage(reason) {
  const sentence = reason === UNKNOWN_KEY ? UNKNOWN_KEY_SENTENCE : DOOR_REASONS[reason];
  return sentence ? `refused at the door (${reason}): ${sentence}` : `refused at the door: ${reason ?? "no reason given"}`;
}

/**
 * Is this thrown error the door saying it does not hold the signing key?
 *
 * Asked of the message, because that is all there is to ask: a door refusal
 * reaches a caller as `doorMessage`'s sentence thrown by `rpc`, with nothing
 * hung on the error itself. So the form matched here is the form `doorMessage`
 * produces, and the two belong side by side.
 */
export const unknownKey = (err) => String(err?.message ?? "").includes(`(${UNKNOWN_KEY})`);

/**
 * Is this thrown error the site refusing, rather than this client failing?
 *
 * The usage text publishes a taxonomy -- 1 this client could not run, 2 the
 * site or the chain refused -- and an agent reads the code, not the sentence.
 * So every form a site's own refusal arrives in has to be recognisable:
 * `doorMessage` above, the registration, nonce and challenge-less refusals
 * from door.mjs, and the status line `rpc` throws for any other non-2xx answer.
 * Matched on the message, for the reason `unknownKey` is.
 */
export const siteRefused = (err) => {
  const text = String(err?.message ?? "");
  return (
    text.startsWith("refused at the door") ||
    text.startsWith("refusing to continue") ||
    /^registration refused \(\d{3}\)/.test(text) ||
    /^nonce request failed: \d{3}/.test(text) ||
    /^no challenge in a \d{3} response/.test(text) ||
    / answered \d{3}\b/.test(text)
  );
};

/// An error's text with every URL cut to its origin. viem's `message` carries
/// the RPC url, and a keyed provider puts its API key in the path or query.
export function safeError(err) {
  const text = String(err?.shortMessage ?? err?.message ?? err);
  return text.replace(/https?:\/\/[^\s"'<>]+/g, (u) => {
    try {
      return new URL(u).origin;
    } catch {
      return "<url>";
    }
  });
}
