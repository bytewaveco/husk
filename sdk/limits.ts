export const limits = Object.freeze({
  concurrency: 8,
  timeoutMs: 5000,
  codeBytes: 65536,
  inputBytes: 65536,
  outputBytes: 262144,
  hostCalls: 64,
  filesystemBytes: 4194304,
  files: 256,
  fileOperations: 1024,
});
