// The whole client, as a library: the same pieces the CLI uses, so a caller
// that wants only the signing or only the payment check can take just that.
export { generateIdentity, ensureIdentity, loadIdentity, saveIdentity, keyIdOf, defaultKeyPath, publicFromPrivate } from "./keys.mjs";
export { signRequest, REQUIRED_COMPONENTS, WINDOW_MS } from "./signing.mjs";
export { answerChallenge, msRemaining } from "./challenge.mjs";
export { registerKey, knock, admittedFetch } from "./door.mjs";
export { rpc, listTools, callTool, structured } from "./mcp.mjs";
// The sentence table is part of the library: a consumer using rpc/callTool
// directly gets door refusals as bare reason strings, and would otherwise
// write a second table free to drift from this one.
export {
  DEFAULT_SITE, VERSION, unpayableMessage, graceNotOverMessage,
  doorMessage, DOOR_REASONS, paymentFailedMessage, unresolvedPaymentMessage,
  lostResponseMessage, safeError,
} from "./messages.mjs";
// The chain, for a caller checking the record itself, and the one call this
// package sends.
export { readSlice, forceClose, chainIdOf, firstDayOf } from "./chain.mjs";
export { appendJoin, joinsFor, defaultJournalPath } from "./journal.mjs";
export { readDemand, assertExpected, signAuthorization, paymentMeta, payFor, PAYMENT_META_KEY, PAYMENT_RESPONSE_META_KEY } from "./pay.mjs";
