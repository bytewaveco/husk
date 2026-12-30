/**
 * Read-only map of virtual filesystem paths to UTF-8 text contents.
 */
export type Files = Readonly<Record<string, string>>;

/**
 * Per-filesystem quota overrides passed to {@link filesystem}.
 *
 * Any omitted field inherits the runtime's configured limits
 * (`maxFiles`, `maxFileBytes`, `maxFileOperations`, `maxPathBytes`).
 */
export interface FilesystemLimits {
  /** Maximum number of files (input, temporary, and output) stored simultaneously. */
  readonly maxFiles?: number | undefined;
  /** Maximum combined UTF-8 byte length of all stored file contents. */
  readonly maxBytes?: number | undefined;
  /** Maximum combined file read and write operations permitted in one execution. */
  readonly maxOperations?: number | undefined;
  /** Maximum UTF-8 byte length of any virtual filesystem path. */
  readonly maxPathBytes?: number | undefined;
}

/**
 * Configuration options for {@link filesystem}.
 */
export interface FilesystemOptions {
  /** Read-only UTF-8 text files seeded under `/input/`. */
  readonly files?: Files | undefined;
  /** Exact `/output/...` paths that guest code is allowed to write and export. */
  readonly outputs: readonly string[];
  /** Previously exported output snapshot to seed into the new execution. */
  readonly snapshot?: Files | undefined;
  /** Optional per-filesystem quota overrides (falls back to runtime limits when omitted). */
  readonly limits?: FilesystemLimits | undefined;
}

/**
 * Immutable virtual filesystem configuration passed to `request.filesystem`.
 */
export interface Filesystem {
  /** Initial files seeded into the broker's in-memory virtual filesystem. */
  readonly files: readonly { readonly path: string; readonly text: string }[];
  /** Explicit allowlist of `/output/...` paths permitted for writes and export. */
  readonly outputs: readonly string[];
  /** Explicit per-filesystem file count cap, or `undefined` to inherit runtime limits. */
  readonly maxFiles?: number | undefined;
  /** Explicit per-filesystem total byte cap, or `undefined` to inherit runtime limits. */
  readonly maxBytes?: number | undefined;
  /** Explicit per-filesystem read/write operation cap, or `undefined` to inherit runtime limits. */
  readonly maxOps?: number | undefined;
  /** Explicit per-filesystem path length cap in bytes, or `undefined` to inherit runtime limits. */
  readonly maxPathBytes?: number | undefined;
}

/**
 * Builds an immutable virtual {@link Filesystem} configuration for a Husk execution.
 *
 * - Read-only input files must live under `/input/`.
 * - Guest scratch files may be written under `/tmp/` and are discarded after execution.
 * - Exportable files must be explicitly listed in `outputs` under `/output/`.
 * - Quota fields omitted from `options.limits` inherit from the executing runtime's
 *   `maxFiles`, `maxFileBytes`, `maxFileOperations`, and `maxPathBytes` limits.
 *
 * @param options - Seed files, allowed outputs, optional snapshot, and optional quota overrides.
 * @returns A frozen {@link Filesystem} ready to pass on `request.filesystem`.
 * @throws {TypeError} If any input file is outside `/input/` or any snapshot entry is not listed in `outputs`.
 */
export function filesystem(options: FilesystemOptions): Filesystem {
  const { maxFiles, maxBytes, maxOperations, maxPathBytes } = options.limits ?? {};
  const outputs = Object.freeze([...options.outputs]);
  const files = Object.entries(options.files ?? {}).map(([path, text]) => {
    if (!path.startsWith("/input/")) {
      throw new TypeError(
        `Input file "${path}" must be under "/input/". Place writable paths in outputs ("/output/...") or write temporary files to "/tmp/".`,
      );
    }
    return Object.freeze({ path, text });
  });
  for (const [path, text] of Object.entries(options.snapshot ?? {})) {
    if (!outputs.includes(path)) {
      throw new TypeError(
        `Snapshot path "${path}" must also be listed in "outputs" so it is explicitly granted to the execution.`,
      );
    }
    files.push(Object.freeze({ path, text }));
  }
  return Object.freeze({
    files: Object.freeze(files),
    outputs,
    ...(maxFiles !== undefined ? { maxFiles } : {}),
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    ...(maxOperations !== undefined ? { maxOps: maxOperations } : {}),
    ...(maxPathBytes !== undefined ? { maxPathBytes } : {}),
  });
}
