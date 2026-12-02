// The chain, read directly, and the one call this client can send.
//
// The contract is the record: a month's hands, its system, its close and its
// picture are all on chain, so everything the site says about a finished month
// can be checked against the thing itself.
//
// A failed read throws rather than answering null. Nothing here guards
// anything, so a read that quietly became "no answer" would be graded as a
// disagreement with the chain.
import { createPublicClient, createWalletClient, hexToString, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { FRAINTIC_ABI } from "./abi.mjs";

/// A day index as the contract counts them: whole UTC days.
const DAY_MS = 86_400_000;

/// A month index is `year * 12 + month - 1`, as the contract counts them.
export function yearMonthOf(index) {
  return { year: Math.floor(index / 12), month: (index % 12) + 1 };
}

/// The day a month begins.
export function firstDayOf(month) {
  const { year, month: inYear } = yearMonthOf(month);
  return Date.UTC(year, inYear - 1, 1) / DAY_MS;
}

/// The `Month` struct as plain numbers. Decoded by name through the generated
/// ABI, so a struct change moves a field's index without moving its meaning.
const monthFields = (m) => ({
  system: Number(m.system),
  closedBy: Number(m.closedBy),
  hands: Number(m.hands),
  minted: Number(m.minted),
  closedDay: Number(m.closedDay),
  lastDay: Number(m.lastDay),
  snapshot: m.snapshot,
});

/**
 * The reads a caller checking the record needs, and nothing else.
 *
 * No chain object is passed: these are `eth_call`s, which need no chain id, and
 * asking for one here would make a reader refuse a node it could have read.
 * `chainIdOf` is what checks the node is the one the operator meant.
 */
export function readSlice({ rpcUrl, contract }) {
  const client = createPublicClient({ transport: http(rpcUrl) });
  const read = (functionName, args = []) =>
    client.readContract({ address: contract, abi: FRAINTIC_ABI, functionName, args });

  return {
    /// The month's record, its packed hands and its keys in place order: the
    /// keys are what tie each five-byte hand to the key that left it.
    async recordOf(month) {
      const [m, packed, keys] = await read("recordOf", [month]);
      return { record: monthFields(m), packed, keys: [...keys] };
    },

    /// The same without the keys, which the picture and the words never read.
    async monthRecord(month) {
      const [m, packed] = await read("monthRecord", [month]);
      return { ...monthFields(m), packed };
    },

    /**
     * A closed month's picture, as the base64 text the contract stores.
     *
     * The pointers are SSTORE2 cells: each one's code is a STOP byte followed
     * by the bytes that were written, and the read drops that byte -- kept, it
     * would hand back base64 with a NUL in front of it, which no decoder
     * accepts.
     *
     * An open month has no pointers and reads as the empty string.
     */
    async snapshotOf(month) {
      const [m] = await read("monthRecord", [month]);
      let out = "";
      for (const pointer of m.snapshot) {
        const code = await client.getCode({ address: pointer });
        if (!/^0x00[0-9a-fA-F]*$/.test(String(code)) || String(code).length <= 4) {
          throw new Error(`snapshot pointer ${pointer} holds no chunk`);
        }
        out += hexToString(`0x${String(code).slice(4)}`);
      }
      return out;
    },

    /**
     * Where the split chain stands, as five numbers that are only usable
     * together: the night's reveal is counted from the anchor day, hashed
     * against the last key published, and the reveals are a chain of block
     * numbers each pointing at the one before.
     */
    async splitState() {
      const [splitAnchor, splitAnchorDay, splitKeysRevealed, lastSplitKey, lastRevealBlock] = await Promise.all([
        read("splitAnchor"),
        read("splitAnchorDay"),
        read("splitKeysRevealed"),
        read("lastSplitKey"),
        read("lastRevealBlock"),
      ]);
      return {
        splitAnchor,
        splitAnchorDay: Number(splitAnchorDay),
        splitKeysRevealed: Number(splitKeysRevealed),
        lastSplitKey,
        // A block number stays a BigInt: it is what getLogs takes, and the
        // chain of reveals is walked by it.
        lastRevealBlock: BigInt(lastRevealBlock),
      };
    },

    /**
     * The `SplitKeysRevealed` events in a range of blocks.
     *
     * One block is the usual range: each reveal names the block of the one
     * before it, so the chain is walked backwards rather than scanned.
     */
    async revealsBetween(fromBlock, toBlock) {
      const logs = await client.getLogs({
        address: contract,
        event: FRAINTIC_ABI.find((entry) => entry.type === "event" && entry.name === "SplitKeysRevealed"),
        fromBlock: BigInt(fromBlock),
        toBlock: BigInt(toBlock),
      });
      return logs.map((log) => ({
        blockNumber: log.blockNumber,
        firstIndex: Number(log.args.firstIndex),
        keys: [...log.args.keys],
        prevRevealBlock: BigInt(log.args.prevRevealBlock),
        questions: log.args.questions,
      }));
    },

    /// The key's place in a month, plus one, exactly as the contract stores it.
    /// The plus one is not corrected here -- it is what makes 0 mean "no hand".
    placeOf: async (month, keyHex) => Number(await read("placeOf", [month, keyHex])),
    /// The month's published system key, or 32 zero bytes before its reveal.
    systemKey: async (month) => String(await read("systemKey", [month])),

    /**
     * The key's base hue, as the contract holds it.
     *
     * Set on the key's first hand anywhere and carried across by `rebind`, so
     * an agent that rotated its key keeps the colour it is known by. Hue 0 is
     * a real colour: `hasHue` says whether the key has one at all.
     */
    hueOf: async (keyHex) => Number(await read("hueOf", [keyHex])),
    /// Whether the key has a base hue at all, which it does from its first hand.
    hasHue: async (keyHex) => Boolean(await read("hasHue", [keyHex])),

    /// The key standing at a place, which is how a tally is checked against the
    /// chain rather than against the site.
    keyAt: (month, place) => read("keyAt", [month, place]),

    /// The months-present count frozen at a token's mint. 0 means the token has
    /// never been minted.
    presentAtMint: async (tokenId) => Number(await read("presentAtMint", [BigInt(tokenId)])),

    /// The token's metadata, as the contract assembles it.
    tokenURI: (tokenId) => read("tokenURI", [BigInt(tokenId)]),

    /// The contract's own day index, the unit every date in the piece uses.
    today: async () => Number(await read("today")),

    /// The first month the system chain covers; 0 until the anchor is set.
    firstSystemMonth: async () => Number(await read("firstSystemMonth")),

    /// How long after a month ends before anyone may close it.
    graceDays: async () => Number(await read("GRACE_DAYS")),
  };
}

/// The chain id the node actually serves. Read, never assumed: a contract
/// address means nothing without the chain it is on.
export async function chainIdOf({ rpcUrl }) {
  return createPublicClient({ transport: http(rpcUrl) }).getChainId();
}

/**
 * The name of the error a reverted call carries, or null.
 *
 * viem buries the decoded name a few causes down, and the same name also
 * appears in the human-readable metaMessages as "Error: GraceNotOver()" -- a
 * form a node really does produce, so that is a used fallback rather than a
 * defensive one.
 */
export function revertName(err) {
  let node = err;
  const seen = new Set();
  while (node && typeof node === "object" && !seen.has(node)) {
    seen.add(node);
    if (typeof node.data?.errorName === "string") return node.data.errorName;
    if (typeof node.errorName === "string") return node.errorName;
    node = node.cause;
  }
  const meta = Array.isArray(err?.metaMessages) ? err.metaMessages.join(" ") : "";
  const match = /Error:\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(meta);
  return match ? match[1] : null;
}

/**
 * Close a month that was left open. The one call this client sends.
 *
 * Simulated first, always: three of `forceClose`'s four reverts are states
 * rather than mistakes -- already closed, before the system chain's first
 * month, or still inside the grace -- and sending into one of those costs a fee
 * for a transaction that was never going to land.
 *
 * `receipt.status === "success"` or it did not happen: viem resolves rather
 * than throws on a reverted transaction.
 */
export async function forceClose({ rpcUrl, contract, walletKey, month }) {
  const account = privateKeyToAccount(walletKey);
  const client = createPublicClient({ transport: http(rpcUrl) });
  const call = { address: contract, abi: FRAINTIC_ABI, functionName: "forceClose", args: [month] };

  try {
    await client.simulateContract({ ...call, account });
  } catch (err) {
    const errorName = revertName(err);
    return {
      ok: false,
      errorName,
      // The deadline, for the one revert where a date is the answer. Read from
      // the chain rather than carried here: GRACE_DAYS is a public constant
      // precisely so this client keeps no copy of it to drift.
      graceEndsDay: errorName === "GraceNotOver" ? await graceEnd(client, contract, month) : null,
    };
  }

  const wallet = createWalletClient({ account, transport: http(rpcUrl) });
  // `chain: null` says the chain id is the node's to state, which it is: the
  // CLI has already checked that node serves the chain the operator expected.
  const hash = await wallet.writeContract({ ...call, chain: null });
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    return { ok: false, errorName: "reverted-on-chain", graceEndsDay: null, hash };
  }
  return { ok: true, hash };
}

/// The day a month becomes anyone's to close: the day after it ends, plus the
/// grace. Null when the chain would not say how long the grace is.
async function graceEnd(client, contract, month) {
  try {
    const days = await client.readContract({ address: contract, abi: FRAINTIC_ABI, functionName: "GRACE_DAYS" });
    return firstDayOf(month + 1) + Number(days);
  } catch {
    // The revert is the answer worth reporting; the deadline is a courtesy, and
    // a node that would not answer this one read must not lose it.
    return null;
  }
}
