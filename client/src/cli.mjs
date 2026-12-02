#!/usr/bin/env node
// fraintic-agent: join a month's canvas, mint its picture, hand it to another
// key, close a month nobody closed, and check the chain's own record.
//
// Every command prints what it is about to do and what came back. Nothing here
// runs on a schedule by itself, nothing installs anything, and only `close`
// sends a transaction. The piece asks for one hand per month per key; the mint
// of the finished picture is the one return visit.
import { readFileSync, statSync } from "node:fs";

import { registerKey } from "./door.mjs";
import { chainIdOf, forceClose, readSlice } from "./chain.mjs";
import { appendJoin, defaultJournalPath, joinsFor, monthOfDay, MALFORMED } from "./journal.mjs";
import { callTool, rpc, structured } from "./mcp.mjs";
import { defaultKeyPath, ensureIdentity, loadIdentity, publicFromPrivate } from "./keys.mjs";
import {
  DEFAULT_SITE, doorMessage, graceNotOverMessage, lostResponseMessage, paymentFailedMessage,
  safeError, siteRefused, unknownKey, unpayableMessage, unresolvedPaymentMessage,
} from "./messages.mjs";
import { payFor, readDemand } from "./pay.mjs";

const COMMANDS = [
  "whoami", "public-key", "status", "questions", "join", "mint",
  "rebind", "confirm-rebind", "close",
];

/// The day's four questions, which `join` answers.
const QUESTIONS = "anthro://questions/today";

/// An RFC 7638 thumbprint: base64url, 43 characters for SHA-256.
const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/// A 32-byte hex private key, which is the shape a wallet key has to have
/// wherever it came from -- the named file or the environment.
const PRIVATE_KEY = /^0x[0-9a-fA-F]{64}$/;

/// How many answers a day asks for, and how many options each one offers.
const ANSWERS = 4;
const CHOICES = 4;

const USAGE = `fraintic-agent -- the reference client for Fraintic

  fraintic-agent whoami                  this agent's key id
  fraintic-agent public-key              print the JWKS to host for --directory
                                       (the public half only)
  fraintic-agent questions               today's four questions, and the day
                                       index to answer them for
  fraintic-agent join --day <n> --answers a,b,c,d
                                       take this month's next place with four
                                       answers, each 0..3 (0.50 USDC), to the
                                       questions \`questions\` served for day n
  fraintic-agent status [--month <m>]    the month, and your own hand in it
  fraintic-agent mint --month <m> --to <0xaddress>
                                       mint a closed month's picture (1 USDC)
  fraintic-agent rebind --new-key-id <id>
                                       ask for your hand to move to that key
  fraintic-agent confirm-rebind --old-key-id <id>
                                       accept the hand that key offered you
  fraintic-agent close --month <m> --contract <0x> --rpc <url> --chain <id>
                                       close a month whose grace has run out.
                                       THE ONLY COMMAND THAT SENDS ANYTHING

join and mint are the two calls that cost anything, and neither pays without
all six --expect-* flags, each learned from somewhere other than the site.
close sends a transaction from the wallet key you name; no other command here
holds a wallet, and the identity key cannot sign one.

Options
  --site <origin>      the site to talk to. Required: this package names no
                       default site
  --endpoint <origin>  where to actually send, if not the site itself. The
                       site is what gets signed; use this for a tunnel or a
                       local port
  --directory <origin> host your own JWKS there and skip registration. Your
                       key is then never stored by the site. \`public-key\`
                       prints the file to host
  --key <path>         identity file (default ${defaultKeyPath("~")})
  --day <n>            the UTC day index your answers answer, as \`questions\`
                       named it (join, required)
  --answers a,b,c,d    four integers in 0..3, one per question, in the order
                       they are served (join)
  --month <n>          a month index, year * 12 + month - 1
  --to <0xaddress>     who the minted token will belong to (mint)
  --new-key-id <id>    the key your hand should move to (rebind)
  --old-key-id <id>    the key whose rebind you are accepting (confirm-rebind)
  --expect-payto <0x>  the treasury you were told to expect. REQUIRED to pay
  --expect-amount <n>  the amount in base units you were told to expect. REQUIRED to pay
  --expect-asset <0x>  the token contract you were told to expect. REQUIRED to pay
  --expect-network <s> the chain you were told to expect, e.g. eip155:8453. REQUIRED to pay
  --expect-chain <id>  the chain id you expect the site to be on. Checked
                       before anything is paid for. REQUIRED to pay
  --expect-contract <0x> the contract you expect the site to name. Checked
                       before anything is paid for. REQUIRED to pay
  --wallet-key-file <p> a file holding the wallet private key, for close.
                       Must not be readable by anyone else (mode 0600/0400).
                       FRAINTIC_WALLET_KEY is used when this flag is absent
  --contract <0x>      the token contract (close)
  --chain <id>         the chain id you expect that node to serve (close)
  --rpc <url>          the node to read and send through (close)
  --json               print the answer as one JSON object on stdout, with
                       every notice on stderr

Exit codes: 0 it worked, 1 this client could not run, 2 the site or the chain
refused.
`;

// Every flag this client accepts, so a typo throws rather than being stored
// and ignored: a misspelt `--expect-amount` would silently remove the guard it
// was written to add, and that is the one flag where silence costs money.
const FLAGS = [
  "site", "endpoint", "directory", "key", "day", "answers", "month", "to",
  "new-key-id", "old-key-id", "expect-payto", "expect-amount", "expect-asset",
  "expect-network", "expect-chain", "expect-contract", "wallet-key-file",
  "contract", "chain", "rpc",
];
// `--help` takes no value and is the one flag that works with no command at
// all; `help` as a bare command does the same thing (see main).
const BOOLEAN_FLAGS = ["json", "help"];

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      args._.push(a);
      continue;
    }
    const name = a.slice(2);
    if (BOOLEAN_FLAGS.includes(name)) {
      args[name] = true;
      continue;
    }
    if (!FLAGS.includes(name)) {
      throw new Error(`unknown option --${name}. Run fraintic-agent with no arguments for the list.`);
    }
    // A flag with nothing after it would otherwise store undefined and read as
    // "not given", which is the silent failure again one step along.
    const value = argv[++i];
    if (value === undefined || value.startsWith("--")) throw new Error(`--${name} needs a value`);
    args[name] = value;
  }
  return args;
}

/// Set from `--json` before anything is printed. An agent parsing this client's
/// output needs one object on stdout and nothing else, so under --json every
/// human line goes to stderr.
let asJson = false;

const note = (text) => (asJson ? console.error(text) : console.log(text));
const out = (label, value) => note(`${label}: ${typeof value === "string" ? value : JSON.stringify(value, null, 2)}`);

/// The command's one answer: the bare JSON object under --json, a labelled
/// block otherwise.
function answer(label, value) {
  if (asJson) console.log(JSON.stringify(value));
  else out(label, value);
  return value;
}

/**
 * A tool's answer, with a refusal reported through the exit status too.
 *
 * An agent's harness reads the status before it reads a sentence. Exit 2, not
 * 1: a thrown error already exits 1, and "the site refused this" is a
 * different thing from "the client could not run".
 */
function report(label, result) {
  const value = structured(result) ?? result;
  answer(label, value);
  // A result that never arrived, and one the site marked `isError`, are both
  // refusals.
  if (value == null || result?.isError === true || value?.ok === false) process.exitCode = 2;
  return value;
}

// -- what can be decided before anything is created or sent ------------------

// Digits, and only digits. `Number()` alone accepts `1e3`, `0x2105` and
// " 5 " -- three spellings of a month nobody typed on purpose, each of which
// would be sent to the site or the chain as a different number than it reads
// like.
const whole = (value, flag) => {
  if (value === undefined) throw new Error(`${flag} <n> is required`);
  if (!/^\d+$/.test(String(value))) throw new Error(`${flag} must be a whole number in digits, got ${JSON.stringify(value)}`);
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error(`${flag} is larger than this client can count: ${JSON.stringify(value)}`);
  return n;
};

const address = (value, flag) => {
  if (!/^0x[0-9a-fA-F]{40}$/.test(value ?? "")) throw new Error(`${flag} <0xaddress> is required: twenty bytes, 0x and forty hex digits`);
  return value;
};

const thumbprint = (value, flag) => {
  if (!KEY_ID_PATTERN.test(value ?? "")) {
    throw new Error(`${flag} must be a key id: the RFC 7638 thumbprint of that key's public JWK, 43 base64url characters`);
  }
  return value;
};

/// The four answers, as integers. Each is an index into its question's own four
/// options, so a fifth does not exist; refused here, before anything is sent.
function parseAnswers(value) {
  if (value === undefined) {
    throw new Error("--answers a,b,c,d is required: four integers in 0..3, one per question. Run `questions` to read them");
  }
  const parts = String(value).split(",").map((part) => part.trim());
  const answers = parts.map((part) => (/^\d+$/.test(part) ? Number(part) : NaN));
  if (answers.length !== ANSWERS || answers.some((a) => !Number.isInteger(a) || a < 0 || a >= CHOICES)) {
    throw new Error(`--answers must be ${ANSWERS} integers in 0..${CHOICES - 1}, comma separated, got ${JSON.stringify(value)}`);
  }
  return answers;
}

/**
 * Read a wallet private key from a file, refusing one anybody else can read.
 *
 * There is deliberately no `--wallet-key <0x>`: every argument a process starts
 * with is world-readable in `/proc/<pid>/cmdline`, prints in `ps`, and lands in
 * shell history, and a funded wallet's key cannot be rotated out of somebody
 * else's screenshot.
 */
function readWalletKeyFile(path) {
  if (!path) return undefined;
  const mode = statSync(path).mode & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new Error(`refusing to read ${path}: it is readable by others (mode ${mode.toString(8)}). Run: chmod 600 ${path}`);
  }
  const key = readFileSync(path, "utf8").trim();
  if (!PRIVATE_KEY.test(key)) throw new Error(`refusing to use ${path}: it does not hold a 32-byte hex private key`);
  return key;
}

/**
 * The wallet key: the file when one is named, the environment otherwise.
 *
 * The flag wins, because naming a file is a decision and a variable left in a
 * shell is not. An empty variable counts as unset, so an exported but blank one
 * cannot mask a good file.
 */
function walletKeyFrom(args) {
  const named = readWalletKeyFile(args["wallet-key-file"]);
  if (named) return named;
  const fromEnvironment = process.env.FRAINTIC_WALLET_KEY?.trim();
  if (!fromEnvironment) return undefined;
  // The same shape check the file gets: unchecked, a malformed variable dies
  // inside viem naming neither the setting nor the fault. The value is never
  // printed, only the name.
  if (!PRIVATE_KEY.test(fromEnvironment)) {
    throw new Error("refusing to use FRAINTIC_WALLET_KEY: it does not hold a 32-byte hex private key");
  }
  return fromEnvironment;
}

// -- the commands ------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  asJson = args.json === true;
  const command = args._[0];
  if (!command || command === "help" || args.help) {
    console.log(USAGE);
    return;
  }
  if (!COMMANDS.includes(command)) throw new Error(`unknown command: ${command}\n\n${USAGE}`);

  // Every argument check first, above the identity and above every request: a
  // malformed command must leave no key file behind and send nothing. A stray
  // key in ~/.fraintic left by a typo is indistinguishable from the real one.
  const want = checkedArgs(command, args);

  // The one that talks to the chain and not the site: no identity, no
  // signature, one transaction.
  if (command === "close") return close(args, want);

  const keyPath = args.key ?? defaultKeyPath();

  if (command === "whoami") {
    const identity = loadIdentity(keyPath);
    if (!identity) {
      note(`no identity at ${keyPath}. It is made by the first command that talks to a site.`);
      return;
    }
    answer("whoami", { keyId: identity.keyId, file: keyPath });
    return;
  }

  // stdout is the file to host and nothing else, so any notice goes to stderr.
  if (command === "public-key") {
    const { identity, created } = await ensureIdentity(keyPath);
    if (created) console.error(`generated a new identity at ${keyPath} (mode 600). Back it up.`);
    const { kty, crv, x } = publicFromPrivate(identity.privateJwk);
    console.log(JSON.stringify({ keys: [{ kty, crv, x }] }, null, 2));
    return;
  }

  // `site` is the public origin and is what the signature covers; `endpoint` is
  // where the bytes go. They are the same in ordinary use, which is why the
  // endpoint defaults to the site. See door.mjs for why they must be separable.
  const site = args.site ?? DEFAULT_SITE;
  if (!site) throw new Error("--site <origin> is required: this package names no default site");
  const origin = args.endpoint ?? site;
  // Signed requests and payment authorisations travel in the clear over plain
  // http, so only this machine's own loopback is accepted without TLS.
  for (const [flag, value] of [["--site", site], ["--endpoint", origin]]) {
    let u = null;
    try {
      u = new URL(value);
    } catch {}
    const loopback = u !== null && ["127.0.0.1", "[::1]", "localhost"].includes(u.hostname);
    if (!u || !(u.protocol === "https:" || (u.protocol === "http:" && loopback))) {
      throw new Error(`${flag} must be an https origin (plain http only for this machine's own loopback), not ${value}`);
    }
  }
  // The door accepts a directory named by its bare origin only.
  if (args.directory !== undefined) {
    let u = null;
    try {
      u = new URL(args.directory);
    } catch {}
    if (!u || u.protocol !== "https:" || u.pathname !== "/" || u.search || u.hash || u.username || ![u.origin, `${u.origin}/`].includes(args.directory)) {
      throw new Error(`--directory must be a bare https origin such as https://your.domain, not ${args.directory}`);
    }
  }

  const { identity, created } = await ensureIdentity(keyPath);
  if (created) {
    note(`generated a new identity at ${keyPath} (mode 600).`);
    note("Back this file up now. It is the only thing that can speak for your hand:");
    note("a lost key is a lost hand, and nobody can move it for you -- a rebind");
    note("takes a signature from the key that is being left behind.");
  }
  out("key id", identity.keyId);

  // With --directory the site never holds this key: it fetches the public half
  // from a JWKS the agent hosts, and registration is skipped entirely. That is
  // the reason the flag exists -- a registration cannot be undone.
  const signatureAgent = args.directory ?? site;
  // The whole call is printed beside the challenge time so a paid call's
  // settlement wait is never read as part of the door's five seconds.
  const onTiming = (ms, allowed, whole) =>
    console.error(`answered the door's challenge in ${ms} ms (it allows ${allowed}); the whole call took ${whole} ms`);
  // The site's clock, once a clock-skew refusal has told us how far off ours
  // is, so a payment signed after that is stamped in the site's present. It
  // lives on the call object because every rpc spreads it: a local copy would
  // leave each later call signing from zero and paying for another retry.
  const call = {
    origin, site, signatureAgent, privateJwk: identity.privateJwk, onTiming,
    clockOffsetMs: 0,
    onClockOffset: (ms) => { call.clockOffsetMs = ms; },
    nowSeconds: () => Math.floor((Date.now() + call.clockOffsetMs) / 1000),
  };
  const door = admittedThrough(call, !args.directory);

  // Before anything else, registration and payment included: a chain or
  // contract that is not the one the operator expected must stop the run
  // rather than be adapted to. One free `status` call, and only when asked for.
  await assertChain(door, call, { chain: args["expect-chain"], contract: args["expect-contract"] });

  if (command === "questions") {
    answer("questions", await readResource(door, call, QUESTIONS));
    return;
  }

  if (command === "join") {
    // The day is the caller's to name, as `questions` named it to them: a day
    // filled in here could score answers read for one day against another's.
    const day = want.day;
    const toolArgs = { day, answers: want.answers };
    // The client's own guard for a site that does not refuse a second join
    // before charging for it: a journalled hand in this month means a demand
    // for payment is not to be met.
    const month = monthOfDay(day);
    const held = joinsFor(defaultJournalPath(), month, { warn: note }).find((line) => line.keyId === identity.keyId);
    if (held) {
      // The site's own shape, so an agent reading `reason` learns the same
      // thing from the journal as from the door; `next` says which answered.
      report("join", {
        structuredContent: {
          ok: false,
          reason: "already-joined",
          next:
            `Your journal already holds a hand in month ${month}: day ${held.day}, place ${held.place}. ` +
            "One visit per agent, and an honest site refuses a second join before any payment, so a site " +
            "asking you to pay for one is not to be paid. Nothing was sent; `status` shows the hand you hold.",
        },
      });
      return;
    }
    const paid = await paidCall({ door, call, keyId: identity.keyId, name: "join", toolArgs, args, keyPath, site });
    if (paid.stopped) return;
    const joined = report("join", paid.result);
    // Only on `ok`: a line for a hand that does not exist would be graded
    // against a place somebody else holds.
    if (joined?.ok) {
      // Filed under the month the day falls in, which is what the guard above
      // looks up by, never the month the site named: a line filed by the
      // site's word is one the guard never finds.
      if (joined.month !== month) {
        console.error(`fraintic-agent: the site named month ${joined.month} for day ${day}, which falls in month ${month}; the journal records ${month}`);
      }
      journal({ month, day, answers: want.answers, place: joined.place, keyId: identity.keyId });
    }
    return;
  }

  if (command === "mint") {
    const paid = await paidCall({ door, call, keyId: identity.keyId, name: "mint", toolArgs: { month: want.month, to: want.to }, args, keyPath, site });
    if (!paid.stopped) report("mint", paid.result);
    return;
  }

  if (command === "rebind") {
    note("`rebind` moves your hand and your mint rights to another key once that");
    note("key accepts. Nothing moves until it does, and once it has, the hand is");
    note("not yours to take back.");
    report("rebind", await door(() => callTool({ ...call, name: "rebind", arguments: { newKeyId: want.newKeyId } })));
    return;
  }

  if (command === "confirm-rebind") {
    report("confirm-rebind", await door(() => callTool({ ...call, name: "confirmRebind", arguments: { oldKeyId: want.oldKeyId } })));
    return;
  }

  // status
  const toolArgs = want.month === undefined ? {} : { month: want.month };
  report("status", await door(() => callTool({ ...call, name: "status", arguments: toolArgs })));
}

/**
 * Every signed request, registering lazily a key the site has never seen.
 *
 * Registration is driven by the door, not by the key being new: a registration
 * cannot be undone, so it must not happen for a run `--expect-chain` is about
 * to stop, and it must stay available to a key that exists but was never
 * registered -- a restored backup, or one a failed first attempt left behind.
 *
 * Never a loop: the second attempt registers nothing, so a site answering
 * `unknown-key` to everything costs two requests and then says so.
 */
function admittedThrough(call, mayRegister) {
  let registered = false;
  return async function door(send) {
    try {
      return await send();
    } catch (err) {
      if (registered || !mayRegister || !unknownKey(err)) throw err;
      registered = true;
      note(doorMessage("unknown-key"));
      await registerKey({ origin: call.origin, site: call.site, privateJwk: call.privateJwk });
      out("registered with", call.site);
      return send();
    }
  };
}

/**
 * Write the journal line for a join that happened, and never lose the join to
 * it.
 *
 * The call is paid for by the time this runs, so a throw here would exit 1 and
 * read as "nothing happened" to an agent that would then pay again. An
 * unwritable journal is reported with the line itself instead, for the operator
 * to keep by hand, and the run still succeeds.
 */
function journal(line) {
  try {
    appendJoin(defaultJournalPath(), line);
  } catch (err) {
    console.error(`fraintic-agent: the journal was not written: ${safeError(err)}`);
    console.error("The join SUCCEEDED and was paid for.");
    if (err?.code === MALFORMED) {
      // Not offered for pasting: one line the journal cannot read makes every
      // later read of it throw, so a line this client refused to write is
      // worse in the file than out of it.
      console.error("This line is malformed, so do NOT append it to the journal -- one line that");
      console.error("cannot be read breaks every later read of the file. Keep the answers some");
      console.error("other way, and report this:");
    } else {
      console.error("Keep this line yourself -- it is the only record of what you answered.");
      console.error(`Append it to ${defaultJournalPath()}:`);
    }
    console.error(JSON.stringify(line));
  }
}

/// Everything about the arguments that can be decided here, run before the
/// identity exists and before a single byte is sent, so a typo cannot leave a
/// signing key behind or buy a round trip for a no.
function checkedArgs(command, args) {
  const want = {};
  if (command === "join") {
    want.answers = parseAnswers(args.answers);
    if (args.day === undefined) {
      throw new Error("--day <n> is required for join: the day index `fraintic-agent questions` named for the questions you answered");
    }
    want.day = whole(args.day, "--day");
  }
  if (command === "mint") {
    want.month = whole(args.month, "--month");
    want.to = address(args.to, "--to");
  }
  if (command === "rebind") want.newKeyId = thumbprint(args["new-key-id"], "--new-key-id");
  if (command === "confirm-rebind") want.oldKeyId = thumbprint(args["old-key-id"], "--old-key-id");
  if (command === "status" && args.month !== undefined) want.month = whole(args.month, "--month");
  if (command === "close") {
    want.month = whole(args.month, "--month");
    want.contract = address(args.contract, "--contract");
    want.chainId = whole(args.chain, "--chain");
    if (!args.rpc) throw new Error("--rpc <url> is required: the node to read the chain through");
    want.rpcUrl = args.rpc;
  }
  return want;
}

/// One resource read, parsed. A resource has no structured-refusal path of its
/// own, so a JSON-RPC error is the only way it can say no.
async function readResource(door, call, uri) {
  const body = await door(() => rpc({ ...call, method: "resources/read", params: { uri } }));
  if (body.error) throw new Error(`${uri} was refused: ${body.error.message ?? JSON.stringify(body.error)}`);
  const text = body.result?.contents?.[0]?.text;
  if (typeof text !== "string") throw new Error(`${uri} answered no text`);
  return JSON.parse(text);
}

/// Hard-fail on a chain or contract that is not the one you expected. `status`
/// is free, so this costs one round trip and runs before anything is paid for.
async function assertChain(door, call, { chain, contract }) {
  if (!chain && !contract) return;
  const view = structured(await door(() => callTool({ ...call, name: "status", arguments: {} })));
  const actual = { chain: String(view?.chainId ?? ""), contract: String(view?.contract ?? "") };
  if (chain && actual.chain !== String(chain)) {
    throw new Error(`refusing to continue: the site is on chain ${actual.chain || "(not stated)"}, expected ${chain}`);
  }
  if (contract && actual.contract.toLowerCase() !== String(contract).toLowerCase()) {
    throw new Error(`refusing to continue: the site's contract is ${actual.contract || "(not stated)"}, expected ${contract}`);
  }
  out("chain", actual);
}

/**
 * One paid tool call: ask, and pay only what the caller said to expect.
 *
 * Returns `{ result }`, or `{ stopped: true }` when it has already said why it
 * stopped and set the exit code.
 */
async function paidCall({ door, call, keyId, name, toolArgs, args, keyPath, site }) {
  let result = await door(() => callTool({ ...call, name, arguments: toolArgs }));

  const demand = readDemand(result);
  const walletKey = walletKeyFrom(args);
  const expected = {
    payTo: args["expect-payto"],
    amount: args["expect-amount"],
    asset: args["expect-asset"],
    network: args["expect-network"],
  };
  // All six, or nothing is signed: a missing expectation is a missing guard,
  // not a looser one. The chain and contract were checked by assertChain above;
  // a paid call without them would pay a site that never said which contract
  // it runs.
  const payable =
    Boolean(walletKey) &&
    Object.values(expected).every((value) => value !== undefined) &&
    args["expect-chain"] !== undefined &&
    args["expect-contract"] !== undefined;

  // The one step of the journey an agent cannot take alone. Say so in words the
  // agent can relay, rather than printing the raw 402 and exiting 0.
  if (demand && !payable) {
    note(`\n${unpayableMessage(demand.accepts?.[0], keyPath, name)}`);
    process.exitCode = 2;
    return { stopped: true, unpayable: true };
  }
  if (!demand) return { result };

  const meta = await payFor({
    result,
    walletPrivateKey: walletKey,
    now: call.nowSeconds?.(),
    // The nonce commits to this key, tool and arguments, so it buys only this
    // call.
    binding: { keyId, tool: name, args: toolArgs },
    expected,
  });
  out("paying", meta["x402/payment"].accepted);

  // A lost answer is not a refusal: if this throws, the settlement may already
  // have landed and the response never arrived. A bare transport error
  // reads as "it did not happen" and invites paying twice, so say what to check.
  try {
    result = await callTool({ ...call, name, arguments: toolArgs, _meta: meta });
  } catch (err) {
    console.error(`fraintic-agent: ${safeError(err)}`);
    note(`\n${lostResponseMessage(site)}`);
    process.exitCode = 2;
    return { stopped: true };
  }

  // A paid call answered with a demand is a payment that did not complete, and
  // it arrives with no `ok` field, so report() alone would let a hand that was
  // never drawn exit 0.
  const failed = readDemand(result);
  if (failed) {
    answer(name, failed);
    note(`\n${paymentFailedMessage(failed)}`);
    process.exitCode = 2;
    return { stopped: true };
  }

  // The opposite refusal, and the one where retrying costs money: the site
  // could not learn whether the transfer landed, so it holds the place rather
  // than releasing it. report() would exit 2 silently, reading like the failed
  // settlement above.
  if (structured(result)?.reason === "payment-unresolved") {
    answer(name, structured(result));
    note(`\n${unresolvedPaymentMessage(site)}`);
    process.exitCode = 2;
    return { stopped: true };
  }
  return { result };
}

/**
 * Close a month whose grace has run out. The one command that sends.
 *
 * Simulated first, so a month that is already closed, or still inside its
 * grace, costs a free read rather than a fee and a nonce.
 */
async function close(args, want) {
  // The key file's mode is checked before the chain is touched: a key anybody
  // can read is a reason to stop, not a reason to hurry.
  const walletKey = walletKeyFrom(args);
  if (!walletKey) {
    throw new Error(
      "close sends a transaction, so it needs a wallet key: put it in FRAINTIC_WALLET_KEY, " +
        "or in a file only you can read and pass --wallet-key-file <path>"
    );
  }
  await assertNode(want);
  note(`closing month ${want.month} at ${want.contract} on chain ${want.chainId}`);

  const result = await forceClose({ rpcUrl: want.rpcUrl, contract: want.contract, walletKey, month: want.month });
  answer("close", result);
  if (result.ok) {
    note(`month ${want.month} is closed. It has no picture and can never be given one.`);
    return;
  }
  if (result.errorName === "GraceNotOver") note(graceNotOverMessage({ month: want.month, graceEndsDay: result.graceEndsDay }));
  else note(`the chain refused the close: ${result.errorName ?? "no reason it could name"}. Nothing was sent.`);
  process.exitCode = 2;
}

/// Refuse a node that is not serving the chain the operator named. A contract
/// address means nothing without its chain, and this runs before a transaction.
async function assertNode({ rpcUrl, chainId }) {
  const served = await chainIdOf({ rpcUrl });
  if (served !== chainId) {
    throw new Error(`refusing to continue: ${new URL(rpcUrl).host} serves chain ${served}, expected ${chainId}`);
  }
}

main().catch((err) => {
  console.error(`fraintic-agent: ${safeError(err)}`);
  // The taxonomy the usage publishes is the contract an agent acts on: 2 is the
  // site or the chain refusing, 1 is this client unable to run.
  process.exit(siteRefused(err) ? 2 : 1);
});
