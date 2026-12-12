/**
 * Shared stderr capture for log assertions: intercept `process.stderr.write`, collect
 * chunks into `lines`, and restore the original writer with `restore()`. One definition
 * instead of a copy per test file that can drift.
 */
export function captureStderr(): { lines: string[]; restore(): void } {
  const lines: string[] = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  return {
    lines,
    restore: () => {
      process.stderr.write = orig;
    },
  };
}
