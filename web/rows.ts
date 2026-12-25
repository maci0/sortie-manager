/** What the rows of the machine list say, and what the line above them says once for all of them. */
import type { Item } from "./types.ts";

/** Where a machine comes from and what it runs, the parts that differ most first: repository, its owner, hub, branch, profile. */
export const traits = (i: Pick<Item, "repo" | "branch" | "profile">, hub: string): string[] =>
  [i.repo, i.repo?.split("/").slice(0, -1).join("/"), hub, i.branch, i.profile].map((t) => (t ?? "").normalize("NFC"));

/** The traits that all of these machines have, "" for each that differs. A single machine shares nothing. */
export function sharedTraits([first = [], ...rest]: string[][]): string[] {
  return first.map((t, n) => (rest.length && rest.every((r) => r[n] === t) ? t : ""));
}

/** The line above the rows. */
export function sharedLine([repo, owner, ...others]: string[]): string {
  const line = [repo || owner, ...others].filter(Boolean).join(" · ");
  return line && `all ${line}`;
}

/** The second line of one row: only what neither its name nor the line above it nor its group heading says. */
export function rowLine([repo = "", owner, ...others]: string[], common: string[], name: string, group = "", id = ""): string {
  const short = owner && owner === common[1] ? repo.slice(owner.length + 1) : repo;
  return [short === name || repo === common[0] ? "" : short, ...others.map((t, n) => (t === common[n + 2] ? "" : t)), id]
    .filter((t) => t && t !== group).join(" · ");
}
