/**
 * LLM-provider credential store: <configDir>/credentials.json (0600, dir 0700).
 * Separate from config.json. Writes are atomic (temp file + rename) and the
 * target is never followed through a symlink. Secret values are never logged.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { CliError } from "./output.js";

export type StoredCredential =
  | { type: "api_key"; apiKey: string; baseUrl?: string; savedAt: string }
  | {
      type: "oauth";
      accessToken: string;
      refreshToken?: string;
      expiresAt?: number;
      scope?: string;
      extra?: Record<string, string>;
      savedAt: string;
    };

export interface CredentialFile {
  version: 1;
  providers: Record<string, StoredCredential>;
}

// Same rule as config.ts; computed lazily so tests can redirect it.
function configDir(): string {
  return process.env.SUWAPPU_CONFIG_DIR || path.join(os.homedir(), ".config", "suwappu");
}

export function credentialsPath(): string {
  return path.join(configDir(), "credentials.json");
}

/**
 * The directory holding credentials must belong to this user and must not be
 * writable by anyone else — otherwise another local user could swap the files
 * in it. Fails closed. (No-op on platforms without POSIX uids.)
 */
export function assertPrivateDir(dir: string): void {
  if (typeof process.getuid !== "function") return;
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) {
    throw new CliError("insecure_config_dir", `Refusing to use ${dir}: not a real directory.`);
  }
  if (st.uid !== process.getuid()) {
    throw new CliError("insecure_config_dir", `Refusing to use ${dir}: it is owned by another user.`);
  }
  if ((st.mode & 0o022) !== 0) {
    throw new CliError("insecure_config_dir", `Refusing to use ${dir}: it is writable by other users (chmod 700 it).`);
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Serializes every read-modify-write of the credentials file across processes,
 * so one process cannot write back a stale copy over a token another process
 * just rotated. Held for milliseconds; a lock older than 30s is from a dead
 * process and is broken atomically (rename, so only one breaker wins).
 */
function withCredentialsLock<T>(fn: () => T): T {
  const dir = configDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = path.join(dir, "credentials.lock");
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, "wx", 0o600));
      break;
    } catch {
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 30_000) {
          const grave = `${lock}.stale-${randomBytes(6).toString("hex")}`;
          fs.renameSync(lock, grave);
          fs.unlinkSync(grave);
          continue;
        }
      } catch {
        // lock vanished or another process broke it first — retry
      }
      if (Date.now() > deadline) {
        throw new CliError("credentials_busy", "Another suwappu process is updating credentials. Try again.");
      }
      sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lock);
    } catch {
      /* already gone */
    }
  }
}

function empty(): CredentialFile {
  return { version: 1, providers: {} };
}

function isSymlink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Parses the file; `corrupt` is true when it exists but is unusable. */
function load(): { file: CredentialFile; corrupt: boolean } {
  const p = credentialsPath();
  let raw: string;
  try {
    if (isSymlink(p)) return { file: empty(), corrupt: false };
    raw = fs.readFileSync(p, "utf8");
  } catch {
    return { file: empty(), corrupt: false };
  }
  try {
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.version === 1 &&
      parsed.providers &&
      typeof parsed.providers === "object" &&
      !Array.isArray(parsed.providers)
    ) {
      return { file: parsed as CredentialFile, corrupt: false };
    }
  } catch {
    /* fall through */
  }
  return { file: empty(), corrupt: true };
}

export function readCredentials(): CredentialFile {
  return load().file;
}

export function getCredential(id: string): StoredCredential | undefined {
  const providers = readCredentials().providers;
  return Object.prototype.hasOwnProperty.call(providers, id) ? providers[id] : undefined;
}

function writeAtomic(file: CredentialFile): void {
  const dir = configDir();
  const target = credentialsPath();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* not the owner — assertPrivateDir below rejects it */
  }
  assertPrivateDir(dir);

  if (isSymlink(target)) {
    throw new CliError("insecure_credentials_path", `Refusing to write credentials through a symlink: ${target}`);
  }
  const { corrupt } = load();
  if (corrupt) {
    // Preserve whatever the user had rather than silently overwriting it.
    fs.renameSync(target, `${target}.corrupt-${Date.now()}`);
  }

  const tmp = path.join(dir, `.credentials.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(file, null, 2)}\n`);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, target);
    fs.chmodSync(target, 0o600);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  }
}

export function setCredential(id: string, cred: StoredCredential): void {
  withCredentialsLock(() => {
    const file = readCredentials();
    file.providers[id] = cred;
    writeAtomic(file);
  });
}

export function deleteCredential(id: string): boolean {
  return withCredentialsLock(() => {
    const file = readCredentials();
    if (!Object.prototype.hasOwnProperty.call(file.providers, id)) return false;
    delete file.providers[id];
    writeAtomic(file);
    return true;
  });
}

/** Env var wins over the stored file. OAuth entries are not returned here. */
export function resolveProviderApiKey(info: {
  id: string;
  envVar: string;
}): { apiKey: string; source: "env" | "file" } | undefined {
  const envVal = process.env[info.envVar];
  if (envVal) return { apiKey: envVal, source: "env" };
  const cred = getCredential(info.id);
  if (cred && cred.type === "api_key" && cred.apiKey) return { apiKey: cred.apiKey, source: "file" };
  return undefined;
}
