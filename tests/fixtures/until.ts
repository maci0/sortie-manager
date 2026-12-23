/** Polls until `cond` holds. It has no limit of its own: the test's timeout ends a wait that never comes true, so `--timeout` covers a slow host. */
export async function until(cond: () => boolean | Promise<boolean>): Promise<void> {
  while (!(await cond())) await Bun.sleep(10);
}
