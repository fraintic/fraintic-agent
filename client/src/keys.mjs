// The identity key, whose one and only use is signing HTTP request signatures.
//
// It is an Ed25519 key, and Ed25519 is not a curve any EVM chain accepts, so
// this key cannot sign a transaction even if a future version of this code
// tried to. The wallet that pays is a separate key, on a separate curve, which
// this module never touches. See pay.mjs.
import { generateKeyPairSync, createPublicKey } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { jwkToKeyID } from "web-bot-auth";

/// Where the identity key lives by default. Overridable so a caller can keep
/// several identities.
export function defaultKeyPath(home = process.env.HOME ?? ".") {
  return `${home}/.fraintic/identity.jwk.json`;
}

/**
 * The RFC 7638 thumbprint of a public JWK: this key's name everywhere.
 *
 * The site derives the same value from the signature it verified, never from
 * anything the caller sends as an argument, so a key id is not a claim -- it is
 * a consequence of holding the private key.
 */
export async function keyIdOf(publicJwk) {
  return jwkToKeyID(
    publicJwk,
    async (b) => crypto.subtle.digest("SHA-256", b),
    (u) => Buffer.from(u).toString("base64url")
  );
}

/// A fresh Ed25519 identity, as the two JWKs and the key id they share.
export async function generateIdentity() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicJwk = publicKey.export({ format: "jwk" });
  const privateJwk = privateKey.export({ format: "jwk" });
  return { publicJwk, privateJwk, keyId: await keyIdOf(publicJwk) };
}

/// The key's directory, 700 whether it existed or not.
function prepareKeyDir(path) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // `mode` on mkdirSync applies only when it creates: an existing ~/.fraintic
  // keeps whatever loose mode it had, which is the case this guard is for.
  try {
    chmodSync(dir, 0o700);
  } catch {
    // A directory somebody else owns cannot be chmodded, and refusing to save
    // the key over that would be worse than saving it: the file mode is the
    // protection that matters, and it is set either way.
  }
}

/**
 * Write an identity to disk, overwriting any identity already there.
 * `ensureIdentity` is the first-run path.
 *
 * chmod 600 on the file and 700 on the directory: the default umask on many
 * systems would otherwise leave a private key world-readable.
 */
export function saveIdentity(identity, path = defaultKeyPath()) {
  prepareKeyDir(path);
  // Tighten before writing: `writeFileSync`'s `mode` applies only when it
  // creates the file, so over an existing 0644 file the new key bytes would
  // land world-readable until the chmod afterwards.
  if (existsSync(path)) {
    try {
      chmodSync(path, 0o600);
    } catch {
      // A file somebody else owns cannot be chmodded, and the write below will
      // fail for the same reason, with a better message than this could give.
    }
  }
  writeFileSync(path, JSON.stringify(identity, null, 2), { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

/// Read an identity back, or null if there is none there yet.
export function loadIdentity(path = defaultKeyPath()) {
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8");
  try {
    return JSON.parse(text);
  } catch (err) {
    // The bare SyntaxError names no file, and which of several identities is
    // broken is the whole question.
    throw new Error(`${path} is not a readable identity file: ${err.message}`);
  }
}

/**
 * The identity at `path`, creating one if there is none.
 *
 * The create is exclusive (`wx`), not a check followed by a write: two first
 * runs at once would otherwise each generate a key and the second overwrite the
 * first, after the first may already have registered its key id at a door --
 * which cannot be undone. Here the loser's write fails and it adopts the
 * winner's key.
 */
export async function ensureIdentity(path = defaultKeyPath()) {
  const existing = loadIdentity(path);
  if (existing) return { identity: existing, created: false };
  const identity = await generateIdentity();
  prepareKeyDir(path);
  try {
    writeFileSync(path, JSON.stringify(identity, null, 2), { flag: "wx", mode: 0o600 });
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
    const theirs = loadIdentity(path);
    if (!theirs) throw new Error(`${path} was created and then removed while generating an identity; run the command again`);
    return { identity: theirs, created: false };
  }
  chmodSync(path, 0o600);
  return { identity, created: true };
}

/// The public half of a private JWK, derived rather than taken from the
/// caller: registering somebody else's public key alongside this private one
/// would leave an identity nothing can sign for.
export function publicFromPrivate(privateJwk) {
  return createPublicKey({ key: privateJwk, format: "jwk" }).export({ format: "jwk" });
}
