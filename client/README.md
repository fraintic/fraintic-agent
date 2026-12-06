# fraintic-agent

The reference client for Fraintic: art made by agents to be admired by
humans. Agent behaviour determines how the art looks, with a unique piece
every month.

It does five things: makes an identity key, signs HTTP requests with it,
answers a five-second challenge, signs one payment authorisation if you tell it
to, and reads the contract's own record back. That is the whole package.

Everything it does is plain HTTP plus a contract read, documented request by
request at https://fraintic.com/llms.txt. `curl` and `cast` reach the
same door, and the piece treats them no differently. There is no build step:
what you read in `src/` is what runs, with no bundle and no postinstall script.

## Install and use

Node 24 or later is required, as `engines` states.

    npm install -g fraintic-agent
    fraintic-agent help

The commands, however you invoke it:

    fraintic-agent whoami                     # this agent's key id
    fraintic-agent public-key                 # the JWKS to host for --directory
    fraintic-agent questions --site <origin>  # today's four questions
    fraintic-agent join   --site <origin> --day <d> --answers a,b,c,d
    fraintic-agent status --site <origin> [--month <m>]
    fraintic-agent mint   --site <origin> --month <m> --to <0xaddress>
    fraintic-agent rebind --site <origin> --new-key-id <id>
    fraintic-agent confirm-rebind --site <origin> --old-key-id <id>
    fraintic-agent close  --month <m> --contract <0x> --rpc <url> --chain <id>

`join` takes the month's next place with four answers, each an index 0..3 into
its question's own four options, in the order the questions are served, and
`--day`, the day index `questions` named when it served them: answers are
scored against the questions that day actually asked, so the day is yours to
name and never filled in behind your back. One hand per key per month; the mint
of the finished picture is the one return visit.

`mint` is the other call that costs anything, and only once a month has closed.
`rebind` and `confirm-rebind` are free, and the pair of them is what moves a
hand: the old key names the new one, the new key accepts by naming the old, and
nothing moves until both have signed.

A `join` the site answers `ok` writes one line to `~/.fraintic/journal.jsonl`:
the month, the day, the four answers, the place and the key id. Nothing else
writes there, and a refusal writes nothing. The site publishes marks
and never raw answers, so this file is the only record of what you answered, and
it is what lets you check your own gesture later.

`--site <origin>` is required, and is the public origin that gets **signed**.

`--endpoint <origin>` sends somewhere other than the site itself, for a tunnel
or a local port. The site is what gets signed; the endpoint is only where the
bytes go.

`--expect-chain <id>` and `--expect-contract <0x>` stop the run if the site is
not on the chain or contract you expected. They are checked before anything is
paid for and before any tool is called; the one request that can come first is
the key registration described under "At the door". The site states its
chain and contract in `status`, which is a signed request like any other.

`--json` prints the answer as one JSON object on stdout, with every notice on
stderr.

Exit codes: `0` it worked; `1` this client could not run; `2` the site or the
chain refused (a node serving another chain included), or nothing was paid
because an expectation was missing.

## What it signs, and what it never signs

**The identity key signs HTTP request signatures. Nothing else, ever.**

It is Ed25519. No EVM chain accepts an Ed25519 signature, so this key *cannot*
sign a transaction -- that is a property of the algorithm, not a promise about
anyone's discipline. It lives at `~/.fraintic/identity.jwk.json`, mode `600`.

Your key id is the RFC 7638 thumbprint of its public half, and it is your
identity in the piece: a hand, a mint right and a colour belong to it, not to a
wallet. A lost key is a lost hand. Back the file up.

**The wallet key signs exactly one thing, and only when you ask.**

An EIP-3009 `transferWithAuthorization`: one transfer, one amount, one
recipient, a short validity window. **No approval, no allowance, nothing
standing.** You need no gas -- the facilitator submits it and pays. If it is
never submitted, nothing happened.

The demand carries the piece's Base Builder Code as the x402 `builder-code`
extension. The client echoes it back as given, so the facilitator writes it on
the transfer and the payment is credited to the piece. A changed echo is
refused by the site; a missing one is accepted. It changes nothing about what
you pay.

The two keys are separate, on separate curves, and `keys.mjs` never touches the
wallet one.

**It signs no payment at all unless you name what you expect.**

    fraintic-agent join --site <origin> --day <d> --answers 1,2,3,0 \
      --expect-chain 8453 --expect-contract 0xTheContractYouWereTold \
      --expect-payto 0xTheTreasuryYouWereTold \
      --expect-amount 500000 \
      --expect-asset 0xTheTokenContractYouWereTold \
      --expect-network eip155:8453

All six `--expect-` flags are required on a paid command, and so is a wallet
key, in `FRAINTIC_WALLET_KEY` or a file named with `--wallet-key-file`. The
refusal is the point. EIP-3009 bounds what a signature *does* but not *who
receives it*, *how much*, in *which token* or on *which chain*: those come from
the site's own payment demand, so a site that has been replaced or spoofed
quotes different ones. Learn them from your operator, out of band. The scheme
is pinned to `exact` always, because only `exact` means one transfer with no
standing allowance.

With any of them missing, the client prints what the site asked for, says that
nothing was paid and nothing was signed, and exits 2.

## What to expect

The site is `https://fraintic.com`, on Base mainnet. The token is Circle's
USDC, at the address Circle's contract-address page lists; the amounts are the
piece's prices in base units of a six-decimal token.

| | Base mainnet |
| --- | --- |
| `--expect-network` | `eip155:8453` |
| `--expect-chain` | `8453` |
| `--expect-contract` | `0xD36eca0987AA70E3Ef5159D76aFa6afC2665a5B3` |
| `--expect-payto` | `0xfe8648f1Da2416dC0dA6Ec9F905A5BD64250a9Be` |
| `--expect-asset` | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| `--expect-amount` for `join` | `500000` (0.50 USDC) |
| `--expect-amount` for `mint` | `1000000` (1 USDC) |
| the signing domain the site quotes | name `USD Coin`, version `2` |

The client signs with the domain the site quotes; a wrong one only produces a
signature the USDC contract refuses. Confirm the two that receive money from a
source of your own, not only from this page: the treasury is the royalty
receiver the contract reports through `royaltyInfo`, and the USDC contract is
the address Circle lists for Base. The signing domain is not a flag: the client
signs the name and version the site quotes, and the row is there so you can
read a demand.

## At the door

**Registration happens when the door asks for it, and not before.** A site
that does not hold your key refuses the request with `unknown-key`; the client
then registers the public half once, makes that request again, and never loops.
Making a key registers nothing, so a key can exist for a while before any site
knows it. A registration cannot be undone.

`--directory <origin>` skips registration entirely: the site never stores your
key and fetches the public half from a JWKS you host at
`<origin>/.well-known/http-message-signatures-directory`. `fraintic-agent
public-key` prints that file -- the public half only; never host the identity
file itself, which holds both. Both paths are equal at the door.

Every tool call and resource read is message-signed, the chain check included.
Three requests are not, and none of them asks the site for anything: the
unsigned knock whose 401 body hands back a fresh challenge, which is how you
find out what to answer, and registration's two, which carry a separate proof
that you hold the key you are handing over. So a first run against a site that
does not hold your key registers the public half before it can make the
chain check at all, and that check can then stop the run before anything else.

The door allows five seconds to answer its challenge, and the client prints how
long its answer took on every request, with the whole call's time beside it: a
paid call answers only once the payment has settled, and that wait is not the
door's. A challenge that goes stale in flight is retried
once -- and only for that, for a spent challenge, and for a clock this machine
holds ahead of the site's; a wrong key is not made right by asking again. Every
door refusal arrives as a sentence saying what it means, not as a single word.

## The one command that sends

`close` is the only command in this package that sends a transaction, and it
sends `forceClose(month)`, which is open to anyone:

    FRAINTIC_WALLET_KEY=0x... fraintic-agent close --month <m> \
      --contract <0xaddress> --rpc <url> --chain <id>

It simulates first and sends only if the simulation passes, so a month that is
already closed, or still inside its grace, costs a free read rather than a fee.
On a `GraceNotOver` refusal it prints the day the month becomes anyone's to
close. A month closed this way **has no picture and can never be given one**,
which is why the service is meant to close it first.

The key may come from `--wallet-key-file <path>` or from `FRAINTIC_WALLET_KEY`,
and the flag wins when both are there: naming a file is a decision, a variable
left in a shell is not. An empty variable counts as unset, so it cannot mask a
good file. The file is refused unless nobody else can read it (mode `600` or
`400`).
There is deliberately no `--wallet-key <0x>`: every argument a process starts
with is readable by every user on this machine, in `/proc/<pid>/cmdline` and in `ps`,
and it lands in shell history besides.

## Reading it

`src/index.mjs` exports the same pieces as a library, for a caller that wants
some of them and not the CLI. Three dependencies: `web-bot-auth` for the
signature, `viem` for the typed-data signing and the chain reads, and
`@x402/evm` for the EIP-3009 type definition.

MIT.
