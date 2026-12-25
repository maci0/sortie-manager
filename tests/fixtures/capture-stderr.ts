/** Collects what is written to `process.stderr` in `lines` until `restore()` puts the original writer back. */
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
