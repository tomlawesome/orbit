import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statfsSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  pbkdf2Sync,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";

import { applyHostOwnership } from "./host-ownership";
import { MIN_PASSWORD_LENGTH, passwordLength } from "./password-length";

// The backup-bundle and recovery-bundle *format* core (issue #296 slice 1),
// ported from:
//   - scripts/recovery-crypto.mjs (the ORBKEK01 passphrase envelope, HMAC
//     bundle authentication, and document-KEK fingerprint — the single place
//     the Bash flows touch raw key material)
//   - scripts/backup.sh's validate_bundle / validate_document_archive (the
//     inner "orbit-*.tar" backup bundle's manifest, member allow-list, and
//     document-archive path allow-list)
//   - scripts/export-recovery-bundle.sh / scripts/import-recovery-bundle.sh
//     (the outer "orbit-recovery-*.tar" envelope around an already-verified
//     backup bundle plus a passphrase-wrapped document KEK)
//
// This module is pure filesystem/crypto logic: no Docker, no network, no
// Postgres, except where a thin adapter (BackupDockerAdapter, below) is
// injected at the call site for the handful of operations that genuinely
// need a live deployment — `pg_restore --list`, `pg_dump`, and the
// document-tar collection. Every guarantee number cited below is from
// docs/installer-guarantees.md, Part 2, and is re-asserted by name in the
// *.test.ts files alongside this module.
//
// Slice 2 (issue #296) adds the AES-256-CBC/PBKDF2-SHA256 document-archive
// encryption (byte-compatible with `openssl enc -pbkdf2`, backup.sh
// #19-20,27-28), completes backup.sh's validate_bundle end-to-end via the
// `pg_restore --list` liveness check (#18), and ports create_bundle's
// packaging orchestration (#21-34) — both using BackupDockerAdapter to keep
// the Docker/Postgres edge thin and injectable, mirroring how
// src/lib/config-contract.ts keeps filesystem facts injected rather than
// probed inline. See docs/adr-notes/296-backup-port-plan.md.

// ---------------------------------------------------------------------------
// Permission semantics (mirrors src/lib/install-transaction.ts's discipline)
// ---------------------------------------------------------------------------

/** Mode private backup/recovery work directories must be created at (backup.sh #21, export-recovery-bundle.sh #9). */
export const SECURE_DIRECTORY_MODE = 0o700;

/** Mode secret-bearing bundle members (document-kek, document-kek.enc, manifest.hmac) must never exceed (import-recovery-bundle.sh #11, #16). */
export const SECURE_FILE_MODE = 0o600;

/**
 * Writes content with its final permission mode forced before any byte is
 * written — never briefly world/group-readable — mirroring
 * InstallTransaction.writeStagedFile's mktemp+chmod-before-write discipline
 * and configure.sh's own secret-writing pattern (guarantee #16 in Part 1).
 */
export function writeSecretFile(path: string, content: string | Buffer, mode: number = SECURE_FILE_MODE): void {
  const descriptor = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, mode);
  try {
    fchmodSync(descriptor, mode);
    // #1211 E6: written as root inside the deployment, owned by the operator
    // on the host (a no-op outside the one-off, see host-ownership.ts).
    applyHostOwnership(path);
    writeSync(descriptor, typeof content === "string" ? Buffer.from(content, "utf8") : content);
  } finally {
    closeSync(descriptor);
  }
}

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

export type RecoveryBundleRefusalCode =
  | "not-regular-file"
  | "archive-invalid"
  | "unexpected-members"
  | "link-or-special-entry"
  | "misplaced-object"
  | "unsupported-format-version"
  | "checksum-mismatch"
  | "hmac-mismatch"
  | "wrong-key"
  | "invalid-envelope"
  | "wrong-passphrase"
  | "invalid-recovered-key"
  | "passphrase-too-short"
  | "passphrase-mismatch"
  | "invalid-key-file"
  | "document-archive-invalid"
  | "database-archive-invalid"
  | "empty-database-dump"
  | "database-dump-failed"
  | "document-archive-collection-failed"
  | "app-stop-failed"
  | "app-start-failed"
  | "bundle-already-exists"
  | "recovery-bundle-record-failed"
  | "insufficient-space";

/**
 * Thrown for every fail-closed refusal this module makes. Never carries
 * secret material, digests of secret material, or attacker-controlled
 * member/path names in its message — mirroring the Bash scripts' own stable,
 * category-only diagnostic strings (`preflight/archive failed`, etc.; see
 * test_recovery_bundle_diagnostics in scripts/test-backup-restore.sh, which
 * asserts raw tar/sha256sum output and member names are never exposed).
 */
export class RecoveryBundleRefusal extends Error {
  readonly code: RecoveryBundleRefusalCode;

  constructor(message: string, code: RecoveryBundleRefusalCode) {
    super(message);
    this.name = "RecoveryBundleRefusal";
    this.code = code;
  }
}

function refuse(code: RecoveryBundleRefusalCode, message: string): never {
  throw new RecoveryBundleRefusal(message, code);
}

// ---------------------------------------------------------------------------
// Crypto primitives — 1:1 port of scripts/recovery-crypto.mjs
// ---------------------------------------------------------------------------

const ORBKEK_MAGIC = Buffer.from("ORBKEK01", "ascii");
const ORBKEK_SALT_BYTES = 16;
const ORBKEK_IV_BYTES = 12;
const ORBKEK_TAG_BYTES = 16;
const ORBKEK_KEY_BYTES = 32;
const ORBKEK_SCRYPT = { N: 131_072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };

/** recovery-crypto.mjs guarantee #1: enforced independently of every caller's own check. */
export const MIN_RECOVERY_PASSPHRASE_LENGTH = MIN_PASSWORD_LENGTH;

/** The exact algorithm identifier the recovery-bundle manifest records (export-recovery-bundle.sh #14). */
export const RECOVERY_KEY_ENCRYPTION_ALGORITHM = "aes-256-gcm-scrypt-n131072-r8-p1";

const DOCUMENT_KEK_HEX_PATTERN = /^[0-9a-fA-F]{64}$/;
const DOCUMENT_KEK_FINGERPRINT_PATTERN = /^[a-f0-9]{64}$/;
const BUNDLE_HMAC_PATTERN = /^[A-Za-z0-9+/]{43}=$/;

export function isValidDocumentKekHex(value: string): boolean {
  return DOCUMENT_KEK_HEX_PATTERN.test(value.trim());
}

/** recovery-crypto.mjs guarantee #1 / export-recovery-bundle.sh #6. */
export function isValidPassphrase(value: string): boolean {
  return passwordLength(value) >= MIN_RECOVERY_PASSPHRASE_LENGTH;
}

function deriveRecoveryKey(passphrase: string, salt: Buffer): Buffer {
  return scryptSync(passphrase, salt, ORBKEK_KEY_BYTES, ORBKEK_SCRYPT);
}

/**
 * encrypt (recovery-crypto.mjs:39-56): wraps a 32-byte-hex document KEK in a
 * fresh-salt, fresh-IV AES-256-GCM envelope keyed by scrypt(passphrase, salt)
 * (guarantee #3), AAD-bound to the ORBKEK01 magic (#4), zeroing the derived
 * key and plaintext after use (#5).
 */
export function encryptDocumentKek(hexKey: string, passphrase: string): Buffer {
  if (!isValidPassphrase(passphrase)) {
    refuse("passphrase-too-short", `Use a recovery passphrase of at least ${MIN_RECOVERY_PASSPHRASE_LENGTH} characters.`);
  }
  const trimmed = hexKey.replace(/[\r\n]+$/, "");
  if (!isValidDocumentKekHex(trimmed)) {
    refuse("invalid-key-file", "The input is not a 32-byte hexadecimal document key.");
  }
  const plaintext = Buffer.from(trimmed, "ascii");
  const salt = randomBytes(ORBKEK_SALT_BYTES);
  const iv = randomBytes(ORBKEK_IV_BYTES);
  const key = deriveRecoveryKey(passphrase, salt);
  try {
    const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: ORBKEK_TAG_BYTES });
    cipher.setAAD(ORBKEK_MAGIC);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return Buffer.concat([ORBKEK_MAGIC, salt, iv, cipher.getAuthTag(), ciphertext]);
  } finally {
    key.fill(0);
    plaintext.fill(0);
  }
}

/**
 * decrypt (recovery-crypto.mjs:58-84): rejects a too-short or bad-magic
 * envelope before any cryptographic operation (#6); a wrong passphrase or
 * tampered ciphertext fails the GCM auth-tag check and is reported only as
 * "wrong-passphrase", never a detailed crypto error (#7); the recovered
 * plaintext is format-checked as a 64-hex-char key, zeroed before the
 * failure path if not (#8); the derived key is always zeroed (#9).
 */
export function decryptDocumentKek(envelope: Buffer, passphrase: string): Buffer {
  const headerBytes = ORBKEK_MAGIC.length + ORBKEK_SALT_BYTES + ORBKEK_IV_BYTES + ORBKEK_TAG_BYTES;
  if (envelope.length <= headerBytes || !envelope.subarray(0, ORBKEK_MAGIC.length).equals(ORBKEK_MAGIC)) {
    refuse("invalid-envelope", "Unsupported or corrupt recovery-key envelope.");
  }
  let offset = ORBKEK_MAGIC.length;
  const salt = envelope.subarray(offset, (offset += ORBKEK_SALT_BYTES));
  const iv = envelope.subarray(offset, (offset += ORBKEK_IV_BYTES));
  const tag = envelope.subarray(offset, (offset += ORBKEK_TAG_BYTES));
  const ciphertext = envelope.subarray(offset);
  const key = deriveRecoveryKey(passphrase, salt);
  try {
    let plaintext: Buffer;
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: ORBKEK_TAG_BYTES });
      decipher.setAAD(ORBKEK_MAGIC);
      decipher.setAuthTag(tag);
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      refuse("wrong-passphrase", "Passphrase verification failed.");
    }
    if (!DOCUMENT_KEK_HEX_PATTERN.test(plaintext.toString("ascii"))) {
      plaintext.fill(0);
      refuse("invalid-recovered-key", "Decrypted content is not a valid document key.");
    }
    return plaintext;
  } finally {
    key.fill(0);
  }
}

/**
 * hmac (recovery-crypto.mjs:96-105): authenticates bundle manifest+checksums
 * content with a key-separated sub-key,
 * `HMAC-SHA256(document_kek, "orbit-backup-authentication-v1")` — never the
 * raw document KEK itself (#12) — zeroing the sub-key immediately after use
 * (#13). Output is base64 (backup.sh #5 / #16 format check applies at the
 * call site via verifyBundleHmac's caller).
 */
export function computeBundleHmac(documentKekHex: string, content: Buffer): string {
  const key = Buffer.from(documentKekHex, "hex");
  const authenticationKey = createHmac("sha256", key).update("orbit-backup-authentication-v1", "utf8").digest();
  try {
    return createHmac("sha256", authenticationKey).update(content).digest("base64");
  } finally {
    authenticationKey.fill(0);
  }
}

/** Format-checks an HMAC the way backup.sh/restore.sh do before ever comparing it (#5). */
export function isValidBundleHmac(value: string): boolean {
  return BUNDLE_HMAC_PATTERN.test(value.trim());
}

/**
 * verify_hmac (backup.sh:69-75 / restore.sh:81-87): recomputes the HMAC over
 * `content` and compares byte-for-byte against `expectedBase64` (guarantee
 * #7), refusing rather than doing a variable-time string compare.
 */
export function verifyBundleHmac(documentKekHex: string, content: Buffer, expectedBase64: string): void {
  const expected = expectedBase64.trim();
  if (!isValidBundleHmac(expected)) {
    refuse("hmac-mismatch", "Bundle manifest authentication failed.");
  }
  const actual = computeBundleHmac(documentKekHex, content);
  const actualBuffer = Buffer.from(actual, "utf8");
  const expectedBuffer = Buffer.from(expected, "utf8");
  if (actualBuffer.length !== expectedBuffer.length || !timingSafeEqual(actualBuffer, expectedBuffer)) {
    refuse("hmac-mismatch", "Bundle manifest authentication failed.");
  }
}

/**
 * fingerprint (recovery-crypto.mjs:107): `sha256(key)` hex only — lets
 * callers verify key identity without ever exposing the key itself (#15).
 * Zeroes the raw key buffer after use (#14).
 */
export function documentKekFingerprint(documentKekHex: string): string {
  const key = Buffer.from(documentKekHex, "hex");
  try {
    return createHash("sha256").update(key).digest("hex");
  } finally {
    key.fill(0);
  }
}

export function isValidDocumentKekFingerprint(value: string): boolean {
  return DOCUMENT_KEK_FINGERPRINT_PATTERN.test(value);
}

/**
 * Read/hash chunk size for sha256File and encryptDocumentArchiveToFile
 * (#383): the same bounded-memory incremental shape `sha256sum`/`openssl
 * enc` use, so digesting or encrypting an artifact of any size never holds
 * more than this much of it in memory at once.
 */
const STREAM_CHUNK_BYTES = 1024 * 1024;

/**
 * sha256sum-equivalent, but bounded-memory (#383): `readFileSync` enforces a
 * hard 2 GiB ceiling (`ERR_FS_FILE_TOO_LARGE`) independent of available
 * memory, and even under that ceiling it materialises the whole file at
 * once. This instead opens once with O_NOFOLLOW (no separate lstat-then-open
 * race window, the same single-descriptor O_NOFOLLOW discipline this module
 * uses throughout) and feeds the digest fixed-size chunks via readSync, so peak memory is O(1) regardless
 * of file size.
 */
export function sha256File(path: string): string {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    for (;;) {
      const bytesRead = readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
    }
    return hash.digest("hex");
  } finally {
    closeSync(descriptor);
  }
}

export function sha256Buffer(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

// ---------------------------------------------------------------------------
// Regular-file / non-symlink preflight (shared by both bundle types)
// ---------------------------------------------------------------------------

/** Mirrors `[[ -f "$path" && ! -L "$path" ]]`, used throughout both scripts for every bundle/key path. */
export function isRegularNonSymlinkFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

export function requireRegularNonSymlinkFile(path: string, message: string): void {
  if (!isRegularNonSymlinkFile(path)) {
    refuse("not-regular-file", message);
  }
}

// ---------------------------------------------------------------------------
// Tar helpers — thin wrappers around the external `tar` binary, mirroring
// the Bash scripts' own dependency on it (no new npm dependency).
// ---------------------------------------------------------------------------

interface TarEntry {
  typeChar: string;
  name: string;
}

function runTar(args: string[]): { status: number; stdout: string } {
  const result = spawnSync("tar", args, { encoding: "utf8", maxBuffer: 1024 * 1024 * 1024 });
  if (result.error) return { status: 1, stdout: "" };
  return { status: result.status ?? 1, stdout: result.stdout ?? "" };
}

/** `tar -tf <path>` — the plain member-name listing used to check the exact expected member set. */
export function listTarMembers(tarPath: string): string[] {
  const { status, stdout } = runTar(["-tf", tarPath]);
  if (status !== 0) refuse("archive-invalid", "Bundle archive is invalid.");
  return stdout.split("\n").filter((line) => line.length > 0);
}

/**
 * `tar -tvf <path>` parsed into (type-char, name) pairs. Member names are
 * taken from listTarMembers's exact `tar -tf` listing (one name per line,
 * unambiguous even when a name contains spaces) rather than parsed out of
 * the verbose `-tvf` line, which prefixes the name with permission/owner/
 * size/date columns of varying width — taking "everything after the last
 * space" truncates any member name that itself contains a space down to its
 * final path segment, silently validating the wrong name (issue #383,
 * reproduced against GNU tar 1.35). The verbose listing is used only for
 * its first field (the permission string, whose leading character is the
 * type char); a length mismatch between the two listings means the two
 * `tar` invocations disagree about the archive's contents, so this refuses
 * rather than pairing a name with the wrong type char. Mirrors backup.sh's
 * own split: validate_document_archive reads names from a `tar -tf` listing
 * and checks type chars separately via `tar -tvf | awk '{print substr($1,1,1)}'`.
 */
export function listTarEntriesVerbose(tarPath: string): TarEntry[] {
  const names = listTarMembers(tarPath);
  const { status, stdout } = runTar(["-tvf", tarPath]);
  if (status !== 0) refuse("archive-invalid", "Bundle archive is invalid.");
  const typeChars = stdout
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => line.trimStart().charAt(0));
  if (typeChars.length !== names.length) {
    refuse("archive-invalid", "Bundle archive listing is inconsistent.");
  }
  return names.map((name, index) => ({ name, typeChar: typeChars[index] }));
}

const TAR_MAGIC = Buffer.from("ustar");
const TAR_MAGIC_OFFSET = 257;
// Leading bytes GNU tar and BusyBox tar use to auto-detect a compressed
// archive: gzip, compress, bzip2, xz, zstd, lzip, lzop, lzma, lz4.
const COMPRESSED_MAGICS = [
  [0x1f, 0x8b], [0x1f, 0x9d], [0x42, 0x5a, 0x68], [0xfd, 0x37, 0x7a, 0x58, 0x5a], [0x28, 0xb5, 0x2f, 0xfd],
  [0x4c, 0x5a, 0x49, 0x50], [0x89, 0x4c, 0x5a, 0x4f], [0x5d, 0x00, 0x00], [0x04, 0x22, 0x4d, 0x18],
].map((bytes) => Buffer.from(bytes));

/**
 * tar auto-detects compression on both list and extract, so a small
 * compressed file could expand without bound past any size check. Only an
 * uncompressed ustar/GNU archive is accepted: the magic at offset 257 of the
 * first header alone is not enough, because a gzip header's extra field can
 * carry those bytes while tar still decompresses the rest.
 */
function requirePlainTar(tarPath: string): void {
  let descriptor: number;
  try {
    descriptor = openSync(tarPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    refuse("archive-invalid", "Bundle archive is invalid.");
  }
  const header = Buffer.alloc(TAR_MAGIC_OFFSET + TAR_MAGIC.length);
  let bytesRead: number;
  try {
    bytesRead = readSync(descriptor, header, 0, header.length, 0);
  } finally {
    closeSync(descriptor);
  }
  const plain =
    bytesRead === header.length &&
    header.subarray(TAR_MAGIC_OFFSET).equals(TAR_MAGIC) &&
    !COMPRESSED_MAGICS.some((magic) => header.subarray(0, magic.length).equals(magic));
  if (!plain) refuse("archive-invalid", "Bundle archive is invalid.");
}

/**
 * Refuses before writing anything when the destination filesystem cannot
 * hold the archive's contents: work directories live in temp space that may
 * share a disk with the live database. A plain tar (requirePlainTar) cannot
 * unpack to more than its own size, so that size is the bound; it needs no
 * second pass over the archive and cannot be misstated by a crafted listing.
 * `measureAvailable` defaults to the real statfs call; tests inject it, as
 * for requireCapacityForDocumentArchive.
 */
export function extractTar(
  tarPath: string,
  destinationDir: string,
  measureAvailable: (destinationDir: string) => number = measureAvailableBytes,
): void {
  requirePlainTar(tarPath);
  if (measureAvailable(destinationDir) < measureEnvelopeBytes(tarPath)) {
    refuse("insufficient-space", "Bundle archive could not be extracted; not enough space to stage its contents.");
  }
  const { status } = runTar(["-xf", tarPath, "-C", destinationDir]);
  if (status !== 0) refuse("archive-invalid", "Bundle archive could not be extracted.");
}

/**
 * Named members of a plain tar, by their exact listed names, in one pass with
 * extractTar's own checks (#1965, A-S2 (#2027): the recovery import
 * authenticates the inner backup and checks its migration journal from its
 * manifest, checksums, HMAC and database dump, not its document archive). The
 * caller has already checked the archive's member set and types.
 */
export function extractTarMember(
  tarPath: string,
  member: string | readonly string[],
  destinationDir: string,
  measureAvailable: (destinationDir: string) => number = measureAvailableBytes,
): void {
  requirePlainTar(tarPath);
  if (measureAvailable(destinationDir) < measureEnvelopeBytes(tarPath)) {
    refuse("insufficient-space", "Bundle archive could not be extracted; not enough space to stage its contents.");
  }
  const { status } = runTar(["-xf", tarPath, "-C", destinationDir, "--", ...(typeof member === "string" ? [member] : member)]);
  if (status !== 0) refuse("archive-invalid", "Bundle archive could not be extracted.");
}

/**
 * `tar -C workDir -cf outputPath <members...>`, in the exact member order
 * given — matches the Bash scripts' own fixed argument order. Pre-creates
 * `outputPath` at SECURE_FILE_MODE before invoking tar: backup.sh:138 and
 * export-recovery-bundle.sh:50 both `umask 077` before packaging a bundle,
 * so every file `tar -cf` creates — including the final `orbit-*.tar` /
 * `orbit-recovery-*.tar` deliverable, since publishBundleAtomically's `link`
 * preserves whatever mode this temp file was created at — lands at 0600;
 * this port set no umask anywhere, so a plain `tar -cf` honoured the
 * inherited ambient umask (typically 0644) instead (issue #383). GNU tar
 * opens an already-existing output path for writing without changing its
 * mode, so pre-creating it here (with the same O_NOFOLLOW discipline as
 * every other secret write in this module) closes the "briefly
 * world-readable at the ambient umask" window entirely, rather than
 * chmod-ing after the fact.
 */
export function createTar(workDir: string, outputPath: string, members: readonly string[]): void {
  closeSync(openWriteSecretDescriptor(outputPath));
  const result = spawnSync("tar", ["-C", workDir, "-cf", outputPath, ...members], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`tar failed to package the bundle: ${result.stderr ?? ""}`);
  }
  // tar's writes may still be only in the page cache; the data must be on
  // disk before publishBundleAtomically gives it its final name.
  fsyncPath(outputPath);
}

function fsyncPath(path: string): void {
  const descriptor = openSync(path, constants.O_RDONLY);
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

// ---------------------------------------------------------------------------
// Manifest text — plain `key=value` lines, in a fixed field order, matching
// the Bash scripts' own `cat > manifest <<EOF ... EOF` / `printf` output
// byte-for-byte (so an HMAC computed over the same field values matches).
// ---------------------------------------------------------------------------

export function buildManifest(fields: readonly (readonly [string, string])[]): string {
  return fields.map(([key, value]) => `${key}=${value}\n`).join("");
}

/** Mirrors `grep --quiet "^key=value$"` — an exact single-line match, not a substring/regex search over the value. */
export function manifestDeclares(content: string, key: string, value: string): boolean {
  const target = `${key}=${value}`;
  return content.split("\n").some((line) => line === target);
}

export function readManifestField(content: string, key: string): string | undefined {
  const prefix = `${key}=`;
  for (const line of content.split("\n")) {
    if (line.startsWith(prefix)) return line.slice(prefix.length);
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Backup bundle ("orbit-<timestamp>.tar") — scripts/backup.sh
// ---------------------------------------------------------------------------

export const BACKUP_BUNDLE_FORMAT_VERSION = "1";

/** backup.sh #13: exactly these five members, no more, no fewer. */
export const BACKUP_BUNDLE_MEMBERS = ["checksums.sha256", "database.dump", "documents.tar.enc", "manifest", "manifest.hmac"] as const;

/** The algorithm identifier backup.sh's manifest records for the document archive (guarantee #27). */
export const DOCUMENT_ARCHIVE_ENCRYPTION_ALGORITHM = "aes-256-cbc-pbkdf2-sha256-iter-600000";

// ---------------------------------------------------------------------------
// Document-archive payload crypto (backup.sh #19-20,27-28) — byte-compatible
// with `openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -md sha256 -salt -pass
// file:<document-kek-file>` (backup.sh:128-130,156-157 / restore.sh:145-147).
// OpenSSL's `-pass file:PATH` reads PATH's first line (delimited by `\n`,
// not trimmed of trailing `\r`) verbatim as the passphrase; the document-KEK
// file is a 64-hex-char line with a trailing `\n` on every real deployment,
// so the already-validated `documentKekHex` string (see isValidDocumentKekHex)
// is exactly that passphrase. With `-pbkdf2`, OpenSSL derives key||iv (48
// bytes for aes-256-cbc: 32 key + 16 IV) in one PBKDF2-HMAC-SHA256 call
// keyed by the passphrase and the envelope's own 8-byte salt, then splits
// the output — verified byte-for-byte both directions against the real
// `openssl` binary in recovery-bundle.parity.test.ts.
// ---------------------------------------------------------------------------

const DOCUMENT_ARCHIVE_MAGIC = Buffer.from("Salted__", "ascii");
const DOCUMENT_ARCHIVE_SALT_BYTES = 8;
const DOCUMENT_ARCHIVE_PBKDF2_ITERATIONS = 600_000;
const DOCUMENT_ARCHIVE_KEY_BYTES = 32;
const DOCUMENT_ARCHIVE_IV_BYTES = 16;

function deriveDocumentArchiveKeyIv(documentKekHex: string, salt: Buffer): { key: Buffer; iv: Buffer } {
  const derived = pbkdf2Sync(
    documentKekHex,
    salt,
    DOCUMENT_ARCHIVE_PBKDF2_ITERATIONS,
    DOCUMENT_ARCHIVE_KEY_BYTES + DOCUMENT_ARCHIVE_IV_BYTES,
    "sha256",
  );
  return { key: derived.subarray(0, DOCUMENT_ARCHIVE_KEY_BYTES), iv: derived.subarray(DOCUMENT_ARCHIVE_KEY_BYTES) };
}

/**
 * encrypt (backup.sh:156-157): AES-256-CBC-encrypts `plaintext` (the
 * document tar) under a key/IV pair PBKDF2-derived from `documentKekHex` and
 * a fresh random 8-byte salt, prefixed with OpenSSL's own `Salted__` +
 * salt header so the output is byte-identical to what `openssl enc
 * -pbkdf2 -salt` would produce for the same salt (guarantee #27).
 */
export function encryptDocumentArchive(plaintext: Buffer, documentKekHex: string): Buffer {
  const salt = randomBytes(DOCUMENT_ARCHIVE_SALT_BYTES);
  const { key, iv } = deriveDocumentArchiveKeyIv(documentKekHex, salt);
  try {
    const cipher = createCipheriv("aes-256-cbc", key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return Buffer.concat([DOCUMENT_ARCHIVE_MAGIC, salt, ciphertext]);
  } finally {
    key.fill(0);
    iv.fill(0);
  }
}

/**
 * encryptDocumentArchive's bounded-memory sibling (#383): produces the exact
 * same `Salted__`+salt+ciphertext byte format (see encryptDocumentArchive's
 * doc comment / recovery-bundle.parity.test.ts's real-`openssl` parity
 * suite), but reads `plaintextPath` and writes `outputPath` in fixed-size
 * chunks through the cipher instead of holding the whole plaintext,
 * ciphertext, and a concatenated copy of both in memory at once. Both file
 * descriptors are opened O_NOFOLLOW (this module's usual single-descriptor
 * discipline for the source; openWriteSecretDescriptor's for the 0600 destination).
 */
export function encryptDocumentArchiveToFile(plaintextPath: string, documentKekHex: string, outputPath: string): void {
  const salt = randomBytes(DOCUMENT_ARCHIVE_SALT_BYTES);
  const { key, iv } = deriveDocumentArchiveKeyIv(documentKekHex, salt);
  const inputDescriptor = openSync(plaintextPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const outputDescriptor = openWriteSecretDescriptor(outputPath);
    try {
      const cipher = createCipheriv("aes-256-cbc", key, iv);
      writeSync(outputDescriptor, Buffer.concat([DOCUMENT_ARCHIVE_MAGIC, salt]));
      const readBuffer = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
      for (;;) {
        const bytesRead = readSync(inputDescriptor, readBuffer, 0, readBuffer.length, null);
        if (bytesRead === 0) break;
        const chunk = cipher.update(bytesRead === readBuffer.length ? readBuffer : readBuffer.subarray(0, bytesRead));
        if (chunk.length > 0) writeSync(outputDescriptor, chunk);
      }
      const final = cipher.final();
      if (final.length > 0) writeSync(outputDescriptor, final);
    } finally {
      closeSync(outputDescriptor);
    }
  } finally {
    closeSync(inputDescriptor);
    key.fill(0);
    iv.fill(0);
  }
}

/**
 * decryptDocumentArchive's bounded-memory sibling (O2-R9/SR2-R3), modeled
 * directly on encryptDocumentArchiveToFile above: reads the envelope header
 * with one bounded read, then streams ciphertext to plaintext through the
 * cipher in fixed-size chunks, so a large (or hostile, operator-supplied)
 * document archive is never fully buffered in memory on the restore/verify
 * path either. Same not-fully-authenticated caveat as decryptDocumentArchive
 * — a wrong key is usually, not always, refused by a bad final PKCS#7 pad.
 */
export function decryptDocumentArchiveToFile(envelopePath: string, documentKekHex: string, outputPath: string): void {
  const headerBytes = DOCUMENT_ARCHIVE_MAGIC.length + DOCUMENT_ARCHIVE_SALT_BYTES;
  const inputDescriptor = openSync(envelopePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    // `position: null` on every read (header and body alike) so each call
    // continues from the fd's own cursor rather than an explicit file
    // offset — a positional read (a non-null `position`) does NOT advance
    // that cursor, which would make the body loop below re-read starting
    // from byte 0, re-consuming the header as ciphertext.
    const header = Buffer.allocUnsafe(headerBytes);
    let headerRead = 0;
    while (headerRead < headerBytes) {
      const bytesRead = readSync(inputDescriptor, header, headerRead, headerBytes - headerRead, null);
      if (bytesRead === 0) break;
      headerRead += bytesRead;
    }
    if (headerRead < headerBytes || !header.subarray(0, DOCUMENT_ARCHIVE_MAGIC.length).equals(DOCUMENT_ARCHIVE_MAGIC)) {
      refuse("document-archive-invalid", "Document archive decryption failed.");
    }
    const salt = header.subarray(DOCUMENT_ARCHIVE_MAGIC.length, headerBytes);
    const { key, iv } = deriveDocumentArchiveKeyIv(documentKekHex, salt);
    const outputDescriptor = openWriteSecretDescriptor(outputPath);
    try {
      const decipher = createDecipheriv("aes-256-cbc", key, iv);
      try {
        const readBuffer = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
        for (;;) {
          const bytesRead = readSync(inputDescriptor, readBuffer, 0, readBuffer.length, null);
          if (bytesRead === 0) break;
          const chunk = decipher.update(bytesRead === readBuffer.length ? readBuffer : readBuffer.subarray(0, bytesRead));
          if (chunk.length > 0) writeSync(outputDescriptor, chunk);
        }
        const final = decipher.final();
        if (final.length > 0) writeSync(outputDescriptor, final);
      } catch {
        refuse("document-archive-invalid", "Document archive decryption failed.");
      }
    } finally {
      closeSync(outputDescriptor);
      key.fill(0);
      iv.fill(0);
    }
  } finally {
    closeSync(inputDescriptor);
  }
}

/**
 * A bounded first pass before decryptDocumentArchiveToFile ever touches the
 * ciphertext body (O2-R9/SR2-R3): AES-256-CBC's ciphertext is always at
 * least as long as its plaintext (PKCS#7 pads up to one block), so the
 * envelope file's own size — read via a single stat, nothing decrypted — is
 * already a safe upper bound on the decrypted tar it is about to produce.
 * Refusing here when the destination filesystem cannot hold that many bytes
 * closes the gap where an operator-supplied archive was previously
 * decrypted and written to disk, unbounded, before the only capacity check
 * (checkRestoreCapacity, run later by restore-engine.ts on the *extracted*
 * tree) ever ran.
 */
function measureEnvelopeBytes(envelopePath: string): number {
  const descriptor = openSync(envelopePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return fstatSync(descriptor).size;
  } finally {
    closeSync(descriptor);
  }
}

function measureAvailableBytes(destinationDir: string): number {
  const stats = statfsSync(destinationDir);
  return stats.bavail * stats.bsize;
}

/**
 * `measureEnvelope`/`measureAvailable` default to the real stat/statfs
 * calls above; a test injects them instead of the real implementation so
 * the over-capacity branch can be exercised with an ordinary small file,
 * never a real multi-petabyte (even sparse) file a CI runner's filesystem
 * may refuse to create at all (EFBIG).
 */
function requireCapacityForDocumentArchive(
  envelopePath: string,
  destinationDir: string,
  measureEnvelope: (envelopePath: string) => number = measureEnvelopeBytes,
  measureAvailable: (destinationDir: string) => number = measureAvailableBytes,
): void {
  const envelopeBytes = measureEnvelope(envelopePath);
  const availableBytes = measureAvailable(destinationDir);
  if (availableBytes < envelopeBytes) {
    refuse("document-archive-invalid", "Document archive decryption failed; not enough space to stage the decrypted document tree.");
  }
}

/**
 * decrypt (backup.sh:128-130 / restore.sh:145-147): rejects an envelope
 * that is too short or missing the `Salted__` header before any
 * cryptographic operation, and reports a decryption failure (wrong key,
 * truncated/tampered ciphertext) with the same generic refusal the Bash
 * scripts give, never a raw OpenSSL diagnostic (guarantees #19-20).
 *
 * What this cannot promise (#659): AES-256-CBC carries no authentication
 * tag — deliberately, because the envelope must stay byte-compatible with
 * `openssl enc -pbkdf2` as backup.sh writes it — so a wrong key is only
 * *noticed* when PKCS#7 unpadding fails on the final block. Roughly 1 wrong
 * key in 256 decrypts to garbage whose last byte is a plausible pad, and
 * that garbage is returned rather than refused. The contract is therefore:
 * a wrong key never yields the original plaintext, and is usually — not
 * always — refused.
 *
 * Detecting a wrong document KEK is not this function's job, and does not
 * depend on the coin flip. validateBackupManifestAndAuth refuses `wrong-key`
 * on the manifest's `document_kek_sha256` fingerprint before decryption is
 * ever attempted, and verifyBundleHmac authenticates manifest + checksums
 * under the same KEK. Behind both, validateBackupBundleContents hands
 * whatever comes out of here to validateDocumentArchiveEntries, which
 * refuses garbage because it is not a tar. Closing the gap at this layer —
 * authenticating the payload envelope itself — is a bundle-format decision,
 * not a fix here.
 */
export function decryptDocumentArchive(envelope: Buffer, documentKekHex: string): Buffer {
  const headerBytes = DOCUMENT_ARCHIVE_MAGIC.length + DOCUMENT_ARCHIVE_SALT_BYTES;
  if (envelope.length < headerBytes || !envelope.subarray(0, DOCUMENT_ARCHIVE_MAGIC.length).equals(DOCUMENT_ARCHIVE_MAGIC)) {
    refuse("document-archive-invalid", "Document archive decryption failed.");
  }
  const salt = envelope.subarray(DOCUMENT_ARCHIVE_MAGIC.length, headerBytes);
  const ciphertext = envelope.subarray(headerBytes);
  const { key, iv } = deriveDocumentArchiveKeyIv(documentKekHex, salt);
  try {
    const decipher = createDecipheriv("aes-256-cbc", key, iv);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    refuse("document-archive-invalid", "Document archive decryption failed.");
  } finally {
    key.fill(0);
    iv.fill(0);
  }
}

export interface BackupManifestFields {
  createdAt: string;
  databaseDump: string;
  documentsArchive: string;
  documentsEncryption: string;
  documentKekSha256: string;
}

/** Mirrors backup.sh:160-167's `cat > manifest <<EOF` block field-for-field and in the same order. */
export function buildBackupManifest(fields: BackupManifestFields): string {
  return buildManifest([
    ["format_version", BACKUP_BUNDLE_FORMAT_VERSION],
    ["created_at", fields.createdAt],
    ["database_dump", fields.databaseDump],
    ["documents_archive", fields.documentsArchive],
    ["documents_encryption", fields.documentsEncryption],
    ["document_kek_sha256", fields.documentKekSha256],
  ]);
}

/**
 * The member-set and link/special-file checks from backup.sh's validate_bundle
 * (:109-115) and restore.sh's validate_bundle_layout (:116-128). Throws
 * before any extraction is attempted.
 */
export function validateBackupBundleLayout(tarPath: string): void {
  requirePlainTar(tarPath);
  const members = [...listTarMembers(tarPath)].sort();
  const expected = [...BACKUP_BUNDLE_MEMBERS].sort();
  if (members.length !== expected.length || !members.every((name, index) => name === expected[index])) {
    refuse("unexpected-members", "Bundle does not contain the expected recovery files.");
  }
  const entries = listTarEntriesVerbose(tarPath);
  if (entries.some((entry) => entry.typeChar !== "-")) {
    refuse("link-or-special-entry", "Bundle contains a link or special file.");
  }
}

/* objects/ holds documents; previews/ the kept page previews (#1838,
   ADR-0046 point 7: in the backup, same tree, same shape as
   storage.ts writes them). */
const OBJECT_PATH_PATTERN = /^\.\/(?:objects|previews)\/([a-f0-9]{2})\/([a-f0-9]{2})\/([a-f0-9]{64})\.bin$/;
const STAGING_PATH_PATTERN = /^\.\/staging\/[a-f0-9]{64}\.bin$/;
const SCAFFOLD_PATHS = new Set(["." , "./", "./objects", "./objects/", "./previews", "./previews/", "./staging", "./staging/"]);
const OBJECT_PREFIX_DIR_PATTERN = /^\.\/(?:objects|previews)\/[a-f0-9]{2}\/?$/;
const OBJECT_PREFIX_SUBDIR_PATTERN = /^\.\/(?:objects|previews)\/[a-f0-9]{2}\/[a-f0-9]{2}\/?$/;

/**
 * validate_document_archive (backup.sh:77-100 / restore.sh:89-114): every
 * entry must be exactly the directory scaffolding, `objects/xx/yy/<hash>.bin`
 * or `previews/xx/yy/<key>.bin` (#1838) with the first four characters
 * matching its own `xx/yy` directory
 * (#9), or `staging/<hash>.bin` (#8); anything else — including a link or
 * special file (#10) — is refused.
 */
export function validateDocumentArchiveEntries(entries: readonly TarEntry[]): void {
  for (const entry of entries) {
    const name = entry.name;
    if (SCAFFOLD_PATHS.has(name) || OBJECT_PREFIX_DIR_PATTERN.test(name) || OBJECT_PREFIX_SUBDIR_PATTERN.test(name)) {
      continue;
    }
    if (STAGING_PATH_PATTERN.test(name)) continue;
    const objectMatch = OBJECT_PATH_PATTERN.exec(name);
    if (objectMatch) {
      const [, dirA, dirB, hash] = objectMatch;
      if (`${dirA}${dirB}` !== hash.slice(0, 4)) {
        refuse("misplaced-object", "Document archive contains a misplaced object.");
      }
      continue;
    }
    refuse("link-or-special-entry", "Document archive contains an unexpected path.");
  }
  if (entries.some((entry) => entry.typeChar !== "-" && entry.typeChar !== "d")) {
    refuse("link-or-special-entry", "Document archive contains a link or special file.");
  }
}

/**
 * The format-version, key-fingerprint and HMAC checks of
 * validateBackupManifestAndAuth, over an extracted directory holding at least
 * `manifest`, `checksums.sha256` and `manifest.hmac`: once this returns, the
 * checksum list is authenticated under `documentKekHex`. Returns the
 * manifest text and the key's fingerprint.
 */
export function authenticateBackupManifest(extractedDir: string, documentKekHex: string): { manifest: string; fingerprint: string } {
  const manifestPath = `${extractedDir}/manifest`;
  const checksumsPath = `${extractedDir}/checksums.sha256`;
  const hmacPath = `${extractedDir}/manifest.hmac`;
  const manifest = readFileSync(manifestPath, "utf8");

  if (!manifestDeclares(manifest, "format_version", BACKUP_BUNDLE_FORMAT_VERSION)) {
    refuse("unsupported-format-version", "Unsupported bundle format.");
  }
  const fingerprint = documentKekFingerprint(documentKekHex);
  if (!manifestDeclares(manifest, "document_kek_sha256", fingerprint)) {
    refuse("wrong-key", "Bundle was encrypted with a different document KEK.");
  }

  const checksumsContent = readFileSync(checksumsPath);
  const manifestAndChecksums = Buffer.concat([readFileSync(manifestPath), checksumsContent]);
  const hmac = readFileSync(hmacPath, "utf8");
  verifyBundleHmac(documentKekHex, manifestAndChecksums, hmac);
  return { manifest, fingerprint };
}

/**
 * Verifies a backup bundle's manifest, HMAC, and checksums against an
 * already-extracted directory (caller has run validateBackupBundleLayout and
 * extractTar first). Mirrors backup.sh:118-125 / restore.sh:140-148, minus
 * the pg_restore --list and document-archive-decrypt steps (see module
 * comment) — those remain the caller's responsibility until a later slice.
 */
export function validateBackupManifestAndAuth(extractedDir: string, documentKekHex: string): BackupManifestFields {
  const { manifest, fingerprint } = authenticateBackupManifest(extractedDir, documentKekHex);

  verifyChecksumsFile(extractedDir, `${extractedDir}/checksums.sha256`);

  return {
    createdAt: readManifestField(manifest, "created_at") ?? "",
    databaseDump: readManifestField(manifest, "database_dump") ?? "",
    documentsArchive: readManifestField(manifest, "documents_archive") ?? "",
    documentsEncryption: readManifestField(manifest, "documents_encryption") ?? "",
    documentKekSha256: fingerprint,
  };
}

/**
 * Every legitimate checksums.sha256 member name is a single plain filename
 * (backup.sh's `database.dump`/`documents.tar.enc`/etc., or
 * export-recovery-bundle.sh's `orbit-backup.tar`/`document-kek.enc`) — never
 * a path with a directory component. Rejecting anything else before it ever
 * reaches sha256File closes a path-traversal hole (#383): for the outer
 * recovery bundle, checksums.sha256 is deliberately *not* HMAC-authenticated
 * (see the module comment above verifyRecoveryBundleChecksums) and is read
 * before the passphrase/document-KEK are ever verified, so an attacker-
 * crafted `orbit-recovery-*.tar` handed to an operator could otherwise name
 * `../../../etc/passwd`-style entries and turn `orbit import-recovery-bundle`
 * into an existence/content-guessing oracle (or a hang against a device like
 * `/dev/zero`) for paths entirely outside the extraction directory.
 */
const SAFE_CHECKSUM_MEMBER_NAME_PATTERN = /^[^/\\]+$/;

/**
 * The `<digest>  <name>` lines of a checksums file, refused as a corrupt
 * member when the list is empty, a line is malformed, or a name is not a
 * plain filename (#383).
 */
function readChecksumEntries(checksumsPath: string): { digest: string; memberName: string }[] {
  const content = readFileSync(checksumsPath, "utf8");
  const lines = content.split("\n").filter((line) => line.length > 0);
  if (lines.length === 0) refuse("checksum-mismatch", "A bundle member is corrupt.");
  return lines.map((line) => {
    const match = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    if (!match) refuse("checksum-mismatch", "A bundle member is corrupt.");
    const [, digest, memberName] = match;
    if (!SAFE_CHECKSUM_MEMBER_NAME_PATTERN.test(memberName) || memberName === "." || memberName === "..") {
      refuse("checksum-mismatch", "A bundle member is corrupt.");
    }
    return { digest, memberName };
  });
}

function requireChecksumMatches(extractedDir: string, expectedDigest: string, memberName: string): void {
  let actualDigest: string;
  try {
    actualDigest = sha256File(`${extractedDir}/${memberName}`);
  } catch {
    refuse("checksum-mismatch", "A bundle member is corrupt.");
  }
  if (actualDigest !== expectedDigest) {
    refuse("checksum-mismatch", "A bundle member is corrupt.");
  }
}

/**
 * `sha256sum --check --status`-equivalent: every `<digest>  <name>` line in
 * checksumsPath must match the actual file's digest under extractedDir, or
 * the bundle is refused (backup.sh #17 / restore.sh preflight/checksum).
 */
export function verifyChecksumsFile(extractedDir: string, checksumsPath: string): void {
  for (const { digest, memberName } of readChecksumEntries(checksumsPath)) {
    requireChecksumMatches(extractedDir, digest, memberName);
  }
}

/**
 * One member's checks from verifyChecksumsFile: the list must name
 * `memberName`, and every line naming it must match its digest under
 * extractedDir; the other members are not read. Refused as verifyChecksumsFile
 * refuses a corrupt member.
 */
export function verifyChecksumsFileMember(extractedDir: string, checksumsPath: string, memberName: string): void {
  const entries = readChecksumEntries(checksumsPath).filter((entry) => entry.memberName === memberName);
  if (entries.length === 0) refuse("checksum-mismatch", "A bundle member is corrupt.");
  for (const { digest } of entries) {
    requireChecksumMatches(extractedDir, digest, memberName);
  }
}

// ---------------------------------------------------------------------------
// BackupDockerAdapter — the thin, injectable edge over the handful of
// operations that genuinely need a live Postgres deployment (`pg_restore
// --list`, `pg_dump`, the document-tar collection, and stopping/starting
// `orbit-app` around a point-in-time backup). Mirrors the plan's "thin
// injected adapter" shape (docs/adr-notes/296-backup-port-plan.md): the
// orchestration functions below (validateBackupBundleContents,
// createBackupBundle) depend only on this interface, so they are fully
// testable with an in-memory fake. The shipped implementation is
// src/lib/in-container-adapter.ts (#1211): the engine runs inside the
// deployment and reaches Postgres and the document volume directly.
// ---------------------------------------------------------------------------

export interface BackupDockerAdapter {
  /** compose.sh:147/176-177 — `compose stop/start orbit-app`, for a cross-resource point-in-time backup. */
  stopApp(): void;
  startApp(): void;
  /** backup.sh:149-152 — `pg_dump` piped to `outputPath`; refuses on a nonzero exit or an empty result (#24). */
  dumpDatabase(outputPath: string): void;
  /** backup.sh:126-127,153 — `pg_restore --list` against `dumpPath`; a boolean predicate, matching Bash's non-distinguishing "invalid" refusal on any nonzero exit (#18,#25). */
  pgRestoreListOk(dumpPath: string): boolean;
  /** backup.sh:154 — `tar -C /var/lib/orbit/documents -cf -` collected via a one-off `orbit-app` container, written to `outputPath`. */
  collectDocumentsArchive(outputPath: string): void;
  /**
   * Records that a recovery bundle export just completed (#968, slice 1 of
   * #966): one `audit_log` row (`entity_type = 'recovery_bundle'`,
   * `action = 'recovery_bundle_exported'`), written the same way `dumpDatabase`
   * reaches Postgres — a `psql` call against `orbit-db` from inside the
   * deployment (#1211). Carries no bundle content, no passphrase and no key material —
   * `changes` is the empty object — because the fact and the timestamp are
   * everything the administration card needs, and everything the issue's
   * "nothing about the bundle or its passphrase is persisted" line allows.
   */
  recordRecoveryBundleExported(): void;
}

function openWriteSecretDescriptor(path: string, mode: number = SECURE_FILE_MODE): number {
  const descriptor = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, mode);
  fchmodSync(descriptor, mode);
  applyHostOwnership(path);
  return descriptor;
}

/**
 * Completes backup.sh's validate_bundle end-to-end (:118-131): everything
 * validateBackupManifestAndAuth already covers (manifest/HMAC/checksums),
 * plus the `pg_restore --list` liveness check on the embedded database dump
 * (#18) and decrypting + re-validating the document archive against the
 * same path allow-list (#19-20). `extractedDir` is caller-managed scratch
 * space (already produced by extractTar), matching
 * validateBackupManifestAndAuth's own convention.
 */
export function validateBackupBundleContents(
  extractedDir: string,
  documentKekHex: string,
  adapter: Pick<BackupDockerAdapter, "pgRestoreListOk">,
): BackupManifestFields {
  const fields = validateBackupManifestAndAuth(extractedDir, documentKekHex);

  if (!adapter.pgRestoreListOk(join(extractedDir, "database.dump"))) {
    refuse("database-archive-invalid", "The bundle database dump is invalid.");
  }

  const envelopePath = join(extractedDir, "documents.tar.enc");
  requireCapacityForDocumentArchive(envelopePath, extractedDir);
  const documentsTarPath = join(extractedDir, "documents.tar");
  decryptDocumentArchiveToFile(envelopePath, documentKekHex, documentsTarPath);
  validateDocumentArchiveEntries(listTarEntriesVerbose(documentsTarPath));

  return fields;
}

/**
 * `mv --no-clobber`-equivalent publish, but race-free: `link` succeeds
 * atomically only if `finalPath` does not already exist (POSIX `EEXIST`),
 * unlike a `stat`-then-`rename` check, which has a window an attacker could
 * win. `temporaryPath` and `finalPath` must be on the same filesystem
 * (both under the backup directory, matching backup.sh:139-140,173-175's own
 * same-directory `.installing` convention). Divergence from backup.sh flagged
 * in docs/adr-notes/296-backup-port-plan.md: `mv --no-clobber`'s own
 * existence check is not itself race-free; this is a race-free mechanism for
 * the same never-overwrite-an-existing-backup behavior (guarantee #32).
 */
export function publishBundleAtomically(temporaryPath: string, finalPath: string): void {
  try {
    linkSync(temporaryPath, finalPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      refuse("bundle-already-exists", "A backup with this name already exists.");
    }
    throw error;
  }
  unlinkSync(temporaryPath);
  // A link is metadata: fsync the directory so the final name survives a
  // power loss, not just the (already fsynced) data.
  fsyncPath(dirname(finalPath));
}

export interface CreateBackupBundleResult {
  finalTarPath: string;
  manifestFields: BackupManifestFields;
}

/**
 * Ports backup.sh's create_bundle (:135-179) end-to-end: stop the app for a
 * cross-resource point-in-time backup (#22), dump the database and collect
 * the document archive via the injected adapter, encrypt the documents
 * (#27) and delete the plaintext immediately (#28), build and HMAC-sign the
 * manifest+checksums (#29-30), package the five-member tar, validate it
 * (#31), and publish it atomically without clobbering an existing
 * same-named backup (#32-33) — always restarting the app on the way out
 * (#23,#34), success or failure, matching the EXIT-trap discipline of the
 * Bash original via `finally`.
 *
 * `backupDirectory` must already exist as the private (0700) work directory
 * (backup.sh:136-138) — creating it is the caller's responsibility, same
 * convention as extractedDir elsewhere in this module. `createdAt` is
 * injected (not read from `Date.now()` internally) to keep this function
 * deterministic and testable, matching the module's existing philosophy of
 * injected facts over inline probing.
 */
export function createBackupBundle(
  backupDirectory: string,
  finalTarPath: string,
  documentKekHex: string,
  adapter: BackupDockerAdapter,
  createdAt: string,
): CreateBackupBundleResult {
  const workDir = mkdtempSync(join(backupDirectory, ".orbit-backup."));
  applyHostOwnership(workDir);
  const temporaryPath = `${finalTarPath}.installing`;
  let published = false;

  adapter.stopApp();
  try {
    const dbDumpPath = join(workDir, "database.dump");
    const documentsTarPath = join(workDir, "documents.tar");
    const encryptedDocumentsPath = join(workDir, "documents.tar.enc");
    const manifestPath = join(workDir, "manifest");
    const checksumsPath = join(workDir, "checksums.sha256");
    const hmacPath = join(workDir, "manifest.hmac");

    adapter.dumpDatabase(dbDumpPath);
    if (!adapter.pgRestoreListOk(dbDumpPath)) {
      refuse("database-archive-invalid", "The bundle database dump is invalid.");
    }

    adapter.collectDocumentsArchive(documentsTarPath);
    validateDocumentArchiveEntries(listTarEntriesVerbose(documentsTarPath));

    // #383: streamed rather than readRegularFileNoFollow + encryptDocumentArchive
    // + writeSecretFile — that shape held the plaintext documents.tar, its
    // ciphertext, and a concatenated header+ciphertext copy in memory
    // simultaneously (~4x the plaintext size), which OOMs real household
    // document trees well before any single member hits sha256File's old
    // 2 GiB ceiling. encryptDocumentArchiveToFile produces byte-identical
    // output one bounded chunk at a time.
    encryptDocumentArchiveToFile(documentsTarPath, documentKekHex, encryptedDocumentsPath);
    unlinkSync(documentsTarPath);

    const fingerprint = documentKekFingerprint(documentKekHex);
    const manifestFields: BackupManifestFields = {
      createdAt,
      databaseDump: "database.dump",
      documentsArchive: "documents.tar.enc",
      documentsEncryption: DOCUMENT_ARCHIVE_ENCRYPTION_ALGORITHM,
      documentKekSha256: fingerprint,
    };
    const manifest = buildBackupManifest(manifestFields);
    const checksums =
      `${sha256File(dbDumpPath)}  database.dump\n` + `${sha256File(encryptedDocumentsPath)}  documents.tar.enc\n`;
    writeSecretFile(checksumsPath, checksums);
    const manifestAndChecksums = Buffer.concat([Buffer.from(manifest), Buffer.from(checksums)]);
    const hmac = computeBundleHmac(documentKekHex, manifestAndChecksums);
    writeSecretFile(hmacPath, hmac);
    writeSecretFile(manifestPath, manifest);

    createTar(workDir, temporaryPath, [...BACKUP_BUNDLE_MEMBERS]);
    listTarMembers(temporaryPath); // backup.sh #31: validate the completed bundle before treating it as the deliverable.

    publishBundleAtomically(temporaryPath, finalTarPath);
    published = true;

    return { finalTarPath, manifestFields };
  } finally {
    if (!published) {
      try {
        unlinkSync(temporaryPath);
      } catch {
        // Nothing to clean up if the tar was never produced.
      }
    }
    rmSync(workDir, { recursive: true, force: true });
    adapter.startApp();
  }
}

// ---------------------------------------------------------------------------
// Recovery bundle ("orbit-recovery-<timestamp>.tar") — export/import-recovery-bundle.sh
// ---------------------------------------------------------------------------

export const RECOVERY_BUNDLE_FORMAT_VERSION = "1";

/** import-recovery-bundle.sh #7: exactly these four members, no more, no fewer. */
export const RECOVERY_BUNDLE_MEMBERS = ["checksums.sha256", "document-kek.enc", "manifest", "orbit-backup.tar"] as const;

/** Mirrors export-recovery-bundle.sh:64's `printf` manifest exactly. */
export function buildRecoveryManifest(): string {
  return buildManifest([
    ["format_version", RECOVERY_BUNDLE_FORMAT_VERSION],
    ["key_encryption", RECOVERY_KEY_ENCRYPTION_ALGORITHM],
  ]);
}

/**
 * The member-set and link/special-file checks from
 * import-recovery-bundle.sh:55-63 (guarantees #5-7). Throws before any
 * extraction is attempted, with the same stable "preflight/archive failed"-
 * class refusal the Bash script gives (test_recovery_bundle_diagnostics
 * asserts no raw tar diagnostics or member names ever leak through this
 * layer).
 */
export function validateRecoveryBundleLayout(tarPath: string): void {
  requirePlainTar(tarPath);
  const members = [...listTarMembers(tarPath)].sort();
  const expected = [...RECOVERY_BUNDLE_MEMBERS].sort();
  if (members.length !== expected.length || !members.every((name, index) => name === expected[index])) {
    refuse("unexpected-members", "The recovery bundle does not contain the expected files.");
  }
  const entries = listTarEntriesVerbose(tarPath);
  if (entries.some((entry) => entry.typeChar !== "-")) {
    refuse("link-or-special-entry", "The recovery bundle contains a link or special file.");
  }
}

/**
 * checksums.sha256 verification for the recovery bundle
 * (import-recovery-bundle.sh #9). Note: unlike the inner backup bundle, the
 * recovery bundle's own checksums.sha256 is *not* HMAC-signed — see Flags in
 * docs/adr-notes/296-backup-port-plan.md. It only detects accidental
 * corruption at this layer; real tamper-evidence for the payload comes from
 * the inner bundle's own HMAC (verified downstream) and for the wrapped KEK
 * from the ORBKEK envelope's own AES-GCM authentication tag.
 */
export function verifyRecoveryBundleChecksums(extractedDir: string): void {
  verifyChecksumsFile(extractedDir, `${extractedDir}/checksums.sha256`);
}

export function validateRecoveryManifestFormatVersion(extractedDir: string): void {
  const manifest = readFileSync(`${extractedDir}/manifest`, "utf8");
  if (!manifestDeclares(manifest, "format_version", RECOVERY_BUNDLE_FORMAT_VERSION)) {
    refuse("unsupported-format-version", "The recovery bundle format is unsupported.");
  }
}

/** export-recovery-bundle.sh #7: passphrase and its confirmation entry must match exactly. */
export function passphrasesMatch(passphrase: string, confirmation: string): boolean {
  return passphrase === confirmation;
}

export function requireMatchingPassphrase(passphrase: string, confirmation: string): void {
  if (!passphrasesMatch(passphrase, confirmation)) {
    refuse("passphrase-mismatch", "Recovery passphrases do not match.");
  }
}

export function requireValidPassphrase(passphrase: string): void {
  if (!isValidPassphrase(passphrase)) {
    refuse("passphrase-too-short", `Use a recovery passphrase of at least ${MIN_RECOVERY_PASSPHRASE_LENGTH} characters.`);
  }
}

// Re-exported for tests that need to assert on raw predicates without
// duplicating the logic above.
export const internal = {
  runTar,
  deriveRecoveryKey,
  requireCapacityForDocumentArchive,
};
