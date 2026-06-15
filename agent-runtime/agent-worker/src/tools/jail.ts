// SECURITY-SWEEP — filesystem jail for the agent's file tools.
//
// The file tools (Read/Write/Edit/MultiEdit/Glob/Grep) used to resolve ARBITRARY absolute paths:
// `Read /proc/self/environ`, `Read /run/agent/api-token`, `Read /etc/shadow`, `Write /etc/cron.d/…`
// all worked. The agent/model is UNTRUSTED, so an absolute path it controls must NOT be able to
// reach the worker's secrets (the NATS creds, the runtime-api service token at /run/agent/api-token,
// provider keys exposed via /proc/<pid>/environ) or anything else outside its own workspace tree.
// childEnv.ts already strips secrets from the SHELL tools' child env; this closes the FILE tools so
// they are safe regardless of what lives in the process environment.
//
// CONTAINMENT MODEL — strict, no escape hatch:
//   • The jail root is the agent's working directory (ctx.cwd — `/workspace` inside the sandbox).
//   • Every file path a tool touches (read OR write target) is resolved against that root and must
//     stay inside it AFTER symlink resolution.
//   • Rejected: `..` traversal that climbs above the root, absolute paths outside the root, and
//     symlinks whose real target lands outside the root (TOCTOU-resistant: we resolve the realpath
//     of the deepest EXISTING ancestor, so a symlink anywhere along the path is followed and checked).
//   • No allowlist of system paths — the file tools never need one. `/proc`, `/run`, `/etc`, `/sys`,
//     `$HOME` outside the workspace, etc. are all unreachable. (A shell — Bash/serve — can still read
//     anything; that surface is handled by the env-strip in childEnv.ts, not the jail. The jail makes
//     the FILE tools safe on their own.)

import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

/** Thrown when a tool target escapes the workspace jail. Tools map this to an `errorResult`. */
export class JailEscapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JailEscapeError';
  }
}

/** `child` is `root` itself or strictly inside it (both already absolute + normalized). */
function isInside(root: string, child: string): boolean {
  if (child === root) return true;
  const rel = relative(root, child);
  // `relative` returns '' for equal paths, a path starting with '..' for an escape, and an
  // absolute path when the two are on different roots (Windows drive / UNC — not us, but total).
  return rel !== '' && !rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel);
}

/** Resolve the realpath of the deepest EXISTING ancestor of `abs`, so a symlink anywhere along the
 *  path (including the final, not-yet-created component for a Write) is followed and checked. The
 *  non-existent leaf segments are re-appended lexically — they cannot themselves be symlinks. */
async function realpathOfExistingPrefix(abs: string): Promise<string> {
  const tail: string[] = [];
  let cur = abs;
  // Climb until realpath succeeds (the deepest component that exists on disk).
  for (;;) {
    try {
      const real = await realpath(cur);
      return tail.length ? resolve(real, ...tail.reverse()) : real;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      // ENOENT / ENOTDIR → this component doesn't exist (yet); peel it off and try its parent.
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
      const parent = dirname(cur);
      if (parent === cur) {
        // Reached the filesystem root and nothing resolved — treat the lexical path as final.
        return resolve(abs);
      }
      tail.push(cur.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
      cur = parent;
    }
  }
}

/**
 * Resolve `input` to an absolute path that is PROVEN to live inside the workspace root (`ctx.cwd`),
 * following symlinks. Throws {@link JailEscapeError} for any path that escapes — `..` traversal,
 * an absolute path outside the root, or a symlink pointing out of the root.
 *
 * Use this for EVERY filesystem target in a file tool (both the read source and the write
 * destination). `root` is the agent's working directory; it is itself realpath-normalized so a
 * symlinked workspace root (e.g. /workspace → /var/lib/…) compares correctly.
 */
export async function resolveJailedPath(input: string, root: string): Promise<string> {
  if (!input) throw new JailEscapeError('path is required');

  // 1. Lexical resolve against the root (absolute inputs are taken as-is, then checked below).
  const lexical = isAbsolute(input) ? resolve(input) : resolve(root, input);

  // 2. Normalize both sides through realpath (resolves symlinks + `.`/`..`). The root must exist;
  //    if it doesn't we cannot safely contain anything, so that is a hard error.
  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch (err) {
    throw new JailEscapeError(`workspace root is unavailable (${(err as Error).message})`);
  }
  const realTarget = await realpathOfExistingPrefix(lexical);

  // 3. Contain: the real target must be the root or strictly within it.
  if (!isInside(realRoot, realTarget)) {
    throw new JailEscapeError(
      `path escapes the workspace (${root}) — refused. Resolved target '${realTarget}' is outside the agent workspace. ` +
        'File tools can only access files under the workspace directory.',
    );
  }
  return realTarget;
}
