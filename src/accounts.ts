import type { GlobalConfig } from "./config.ts";

/**
 * The saved accounts of each provider: one default plus any number of others.
 * Everything here only edits the config object; callers decide when to save it.
 */
export type Provider = "github" | "vercel";
export const PROVIDER_LABEL: Record<Provider, string> = { github: "GitHub", vercel: "Vercel" };

export interface SavedAccount {
  user?: string;
  /** Missing for source=cli, where the token is read from the Vercel CLI on every run. */
  token?: string;
  source?: "manual" | "cli";
}

const EXTRA = { github: "githubAccounts", vercel: "vercelAccounts" } as const;
export const sameUser = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** Saved accounts, the default one first. */
export function savedAccounts(g: GlobalConfig, provider: Provider): SavedAccount[] {
  const def = g[provider] as SavedAccount | undefined;
  return [...(def ? [def] : []), ...((g[EXTRA[provider]] as SavedAccount[] | undefined) ?? [])];
}

function write(g: GlobalConfig, provider: Provider, list: SavedAccount[]) {
  const [def, ...rest] = list;
  const slots = g as unknown as Record<string, unknown>;
  if (def) slots[provider] = def;
  else delete slots[provider];
  if (rest.length) slots[EXTRA[provider]] = rest;
  else delete slots[EXTRA[provider]];
}

/** Add an account, or replace the saved one of the same user in place. Undoes an earlier logout. */
export function addAccount(g: GlobalConfig, provider: Provider, account: SavedAccount & { user: string }) {
  const list = savedAccounts(g, provider);
  const at = list.findIndex((a) => sameUser(a.user, account.user) || (a.source === "cli" && account.source === "cli"));
  if (at >= 0) list[at] = account;
  else list.push(account);
  write(g, provider, list);
  const out = (g.loggedOut?.[provider] ?? []).filter((u) => !sameUser(u, account.user));
  if (g.loggedOut) g.loggedOut = { ...g.loggedOut, [provider]: out };
}

export function dropAccount(g: GlobalConfig, provider: Provider, account: SavedAccount) {
  write(g, provider, savedAccounts(g, provider).filter((a) => a !== account));
}

/**
 * Remove a user and remember it, so a login found in gh, git or the Vercel CLI doesn't bring it back.
 * If it was the default, the next account takes over.
 */
export function logoutAccount(g: GlobalConfig, provider: Provider, user: string) {
  write(g, provider, savedAccounts(g, provider).filter((a) => !sameUser(a.user, user)));
  const out = (g.loggedOut?.[provider] ?? []).filter((u) => !sameUser(u, user));
  g.loggedOut = { ...g.loggedOut, [provider]: [...out, user] };
}

export function setDefaultAccount(g: GlobalConfig, provider: Provider, user: string) {
  const list = savedAccounts(g, provider);
  const hit = list.find((a) => sameUser(a.user, user));
  if (!hit) return false;
  write(g, provider, [hit, ...list.filter((a) => a !== hit)]);
  return true;
}

export const isLoggedOut = (g: GlobalConfig, provider: Provider, user: string) => !!g.loggedOut?.[provider]?.some((u) => sameUser(u, user));
