// Paying, and refusing to.
//
// An EIP-3009 authorisation is safe in a narrow sense: one transfer, one
// amount, one address, no allowance left behind. It is not safe in the sense of
// "the amount and the address are correct" -- those come out of the server's
// own 402 response, so `assertExpected` is the whole security boundary on the
// money path and `payFor` refuses to sign without it.
import { randomBytes } from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";
import { authorizationTypes } from "@x402/evm";
import { bindPayment, PAY_SALT_META } from "./binding.mjs";

/// Where an x402 payment authorisation travels on an MCP call.
export const PAYMENT_META_KEY = "x402/payment";
/// Where the receipt comes back.
export const PAYMENT_RESPONSE_META_KEY = "x402/payment-response";

/**
 * The payment demand inside an MCP tool result, or null if there is none.
 *
 * `isError` first: a result without it is not a demand whatever its body
 * contains. A server that double-wraps its refusal produces a body that still
 * looks like a demand with `isError` buried a level down, and matching on the
 * body would find a demand no x402 server will settle.
 */
export function readDemand(result) {
  if (!result?.isError) return null;
  const fromObject = (o) => (o && Array.isArray(o.accepts) && o.accepts.length ? o : null);

  const direct = fromObject(result.structuredContent);
  if (direct) return direct;

  const first = result.content?.[0];
  if (first?.type !== "text") return null;
  try {
    return fromObject(JSON.parse(first.text));
  } catch {
    return null;
  }
}

/// The longest this client will ever sign an authorisation for, and the
/// default when a demand names no window at all.
export const MAX_AUTHORISATION_SECONDS = 600;
export const DEFAULT_AUTHORISATION_SECONDS = 300;

/**
 * Pick the offered requirement that matches what you expect.
 *
 * `accepts` is a list, so reading only `accepts[0]` would refuse an honest site
 * that offers another chain first. The expectation is still checked in full by
 * assertExpected; this only decides which entry that check is applied to.
 */
export function chooseAccepted(accepts, expected) {
  const list = Array.isArray(accepts) ? accepts : [];
  if (!list.length) throw new Error("refusing to pay: the demand offered no payment requirements");

  const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
  const fields = ["payTo", "amount", "asset", "network"].filter((f) => expected?.[f] !== undefined);
  const match = list.find((one) => fields.every((f) => same(one?.[f], expected[f])));
  if (match) return match;

  // A single offer that does not match is handed back rather than refused
  // here: it is refused either way, and assertExpected names the field that is
  // wrong where anything this function could say would be vaguer.
  if (list.length === 1) return list[0];

  throw new Error(
    `refusing to pay: none of the ${list.length} offered requirement(s) matches what you expected ` +
      `(${fields.map((f) => `${f}=${expected[f]}`).join(", ")})`
  );
}

/**
 * Refuse a demand that is not the one you were told to expect.
 *
 * `expected` must come from the operator, out of band: the site's own documents
 * arrive over the same wire as the demand, so they are not a second source.
 */
export function assertExpected(accepted, expected) {
  if (!expected || typeof expected.payTo !== "string") {
    throw new Error("refusing to pay: an expected payTo address is required, from a source other than this server");
  }
  // The amount is mandatory too: a site that is wrong does not become harmless
  // by naming the right treasury, and an authorisation cannot be recalled.
  if (typeof expected.amount !== "string" && typeof expected.amount !== "number") {
    throw new Error("refusing to pay: an expected amount is required, from a source other than this server");
  }
  // The same number of base units is a different payment in another token or
  // on another chain, so both are required, not merely compared when given.
  for (const field of ["asset", "network"]) {
    if (typeof expected[field] !== "string" || expected[field] === "") {
      throw new Error(`refusing to pay: an expected ${field} is required, from a source other than this server`);
    }
  }
  const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

  if (!same(accepted.payTo, expected.payTo)) {
    throw new Error(`refusing to pay: payTo is ${accepted.payTo}, expected ${expected.payTo}`);
  }
  for (const field of ["amount", "asset", "network"]) {
    if (expected[field] !== undefined && !same(accepted[field], expected[field])) {
      throw new Error(`refusing to pay: ${field} is ${accepted[field]}, expected ${expected[field]}`);
    }
  }
  // "exact" is the scheme that means one transfer with no allowance.
  if (accepted.scheme !== "exact") {
    throw new Error(`refusing to pay: scheme is ${accepted.scheme}, this client only signs "exact"`);
  }
  return accepted;
}

/**
 * Sign one EIP-3009 transferWithAuthorization.
 *
 * What is signed is typed data, not a transaction: no gas, no account nonce,
 * and nothing that can be broadcast on its own. `validBefore` is deliberately
 * short, so a signature that leaks after the fact is already dead.
 */
export async function signAuthorization({ accepted, walletPrivateKey, nonce = `0x${randomBytes(32).toString("hex")}`, now = Math.floor(Date.now() / 1000) }) {
  const account = privateKeyToAccount(walletPrivateKey);
  // The window is not the site's to choose: `maxTimeoutSeconds` arrives in the
  // demand, and taken verbatim a site asking for a year would get a year, which
  // anyone holding the authorisation could spend at any point inside. A shorter
  // ask is honoured; a nonsense one is refused rather than silently replaced.
  const asked = Number(accepted.maxTimeoutSeconds ?? DEFAULT_AUTHORISATION_SECONDS);
  if (!Number.isFinite(asked) || asked <= 0) {
    throw new Error(`refusing to pay: the demand's maxTimeoutSeconds is ${accepted.maxTimeoutSeconds}`);
  }
  const window = Math.min(asked, MAX_AUTHORISATION_SECONDS);
  const authorization = {
    from: account.address,
    to: accepted.payTo,
    value: BigInt(accepted.amount),
    // Backdated by a minute so a small clock difference between us and the
    // chain cannot make a fresh authorisation invalid on arrival.
    validAfter: BigInt(now - 60),
    validBefore: BigInt(now + window),
    // The binding nonce (binding.mjs) on a real call; random when unbound.
    nonce,
  };

  const signature = await account.signTypedData({
    types: authorizationTypes,
    primaryType: "TransferWithAuthorization",
    domain: {
      name: accepted.extra?.name,
      version: accepted.extra?.version,
      chainId: Number(String(accepted.network).split(":")[1]),
      verifyingContract: accepted.asset,
    },
    message: authorization,
  });

  return {
    signature,
    // Serialised as strings: these are uint256 values on the wire, and a
    // BigInt does not survive JSON.stringify.
    authorization: {
      ...authorization,
      value: authorization.value.toString(),
      validAfter: authorization.validAfter.toString(),
      validBefore: authorization.validBefore.toString(),
    },
  };
}

/**
 * The `_meta` an MCP tool call carries to pay for itself.
 *
 * Attach this to `params._meta` and repeat the same call.
 */
export function paymentMeta({ demand, accepted, payload, salt = null }) {
  const echoed = echoedExtensions(demand);
  return {
    ...(salt ? { [PAY_SALT_META]: salt } : {}),
    [PAYMENT_META_KEY]: {
      x402Version: demand.x402Version ?? 2,
      resource: demand.resource,
      accepted,
      payload,
      ...(echoed ? { extensions: echoed } : {}),
    },
  };
}

/// The x402 `builder-code` extension: the demand's app code, echoed back as
/// given so the facilitator writes it on the settlement transaction. Nothing
/// else in the demand is echoed, and a malformed code is left out: the site
/// refuses a changed echo and accepts a missing one.
const BUILDER_CODE = /^[a-z0-9_]{1,32}$/;
export function echoedExtensions(demand) {
  const a = demand?.extensions?.["builder-code"]?.info?.a;
  if (typeof a !== "string" || !BUILDER_CODE.test(a)) return null;
  return { "builder-code": { info: { a } } };
}

/**
 * The whole paid path: read the demand, check it against what you expect,
 * sign, and hand back the `_meta` to retry with.
 *
 * Returns null when there was nothing to pay for, so a caller can use this on
 * any tool result without asking first.
 */
export async function payFor({ result, expected, walletPrivateKey, binding, now }) {
  const demand = readDemand(result);
  if (!demand) return null;
  const accepted = assertExpected(chooseAccepted(demand.accepts, expected), expected);
  // The site refuses a payment not bound to the key, tool and arguments it pays for.
  if (!binding?.keyId || !binding?.tool || !binding?.args) throw new Error("payFor needs the call it pays for: { keyId, tool, args }");
  const { salt, nonce } = bindPayment(binding);
  // `now` is the caller's clock, which after a clock-skew retry is the site's.
  const payload = await signAuthorization({ accepted, walletPrivateKey, nonce, ...(now === undefined ? {} : { now }) });
  return paymentMeta({ demand, accepted, payload, salt });
}
