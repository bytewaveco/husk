export type Files = Readonly<Record<string, string>>;
export interface FilesystemOptions {
  files?: Files;
  outputs: readonly string[];
  snapshot?: Files;
  limits?: { maxFiles?: number; maxBytes?: number; maxOperations?: number };
}
export interface Filesystem {
  readonly files: readonly { readonly path: string; readonly text: string }[];
  readonly outputs: readonly string[];
  readonly maxFiles: number;
  readonly maxBytes: number;
  readonly maxOps: number;
}

export function filesystem(options: FilesystemOptions): Filesystem {
  const { maxFiles = 128, maxBytes = 4194304, maxOperations = 256 } = options.limits ?? {};
  const outputs = Object.freeze([...options.outputs]);
  const files = Object.entries(options.files ?? {}).map(([path, text]) => {
    if (!path.startsWith("/input/")) throw TypeError("Input files must be under /input/");
    return Object.freeze({ path, text });
  });
  for (const [path, text] of Object.entries(options.snapshot ?? {})) {
    if (!outputs.includes(path)) throw TypeError("Snapshot path must be an explicit output");
    files.push(Object.freeze({ path, text }));
  }
  return Object.freeze({
    files: Object.freeze(files),
    outputs,
    maxFiles,
    maxBytes,
    maxOps: maxOperations,
  });
}
