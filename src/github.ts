import { run, has } from "./exec.ts";
import { saveGlobal, type GlobalConfig } from "./config.ts";
import { addAccount, dropAccount, isLoggedOut, sameUser, savedAccounts } from "./accounts.ts";
import { ask, DeployError, log, spin } from "./ui.ts";

const API = "https://api.github.com";

async function gh<T>(token: string, path: string, init: RequestInit = {}): Promise<{ status: number; data: T }> {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "dpie-deploy",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
    },
  });
  const text = await res.text();
  return { status: res.status, data: (text ? JSON.parse(text) : null) as T };
}

export type TokenCheck = { state: "ok"; user: string } | { state: "rejected" } | { state: "unreachable" };

export async function checkGithubToken(token: string): Promise<TokenCheck> {
  try {
    const r = await gh<{ login: string }>(token, "/user");
    if (r.status === 200) return { state: "ok", user: r.data.login };
    return { state: r.status === 401 ? "rejected" : "unreachable" };
  } catch {
    return { state: "unreachable" };
  }
}

export async function whoami(token: string): Promise<string | null> {
  const r = await checkGithubToken(token);
  return r.state === "ok" ? r.user : null;
}

/** Candidate tokens from the local machine, in priority order. */
async function localTokens(owner?: string): Promise<{ source: string; token: string }[]> {
  const found: { source: string; token: string }[] = [];
  if (await has("gh")) {
    if (owner) {
      // gh can hold several logins; the repo owner's may not be the active one.
      const r = await run(["gh", "auth", "token", "--hostname", "github.com", "--user", owner]);
      if (r.code === 0 && r.stdout.trim()) found.push({ source: `gh CLI, ${owner}`, token: r.stdout.trim() });
    }
    const r = await run(["gh", "auth", "token"]);
    if (r.code === 0 && r.stdout.trim()) found.push({ source: "gh CLI", token: r.stdout.trim() });
  }
  if (await has("git")) {
    const r = await run(["git", "credential", "fill"], { input: "protocol=https\nhost=github.com\n\n" });
    const pw = r.stdout.match(/^password=(.+)$/m)?.[1]?.trim();
    if (r.code === 0 && pw) found.push({ source: "git credential helper", token: pw });
  }
  for (const k of ["GITHUB_TOKEN", "GH_TOKEN"]) {
    const v = process.env[k];
    if (v) found.push({ source: `$${k}`, token: v });
  }
  return found;
}

/** Working GitHub logins found on this machine (gh, git, env), one per user. */
export async function localGithubAccounts(): Promise<(GithubAccount & { source: string })[]> {
  const out: (GithubAccount & { source: string })[] = [];
  const tried = new Set<string>();
  for (const c of await localTokens()) {
    if (tried.has(c.token)) continue;
    tried.add(c.token);
    const user = await whoami(c.token);
    if (user && !out.some((a) => sameUser(a.user, user))) out.push({ ...c, user });
  }
  return out;
}

/** Resolve the default GitHub account: saved ones → gh → git credentials → env → ask. */
export async function resolveGithubToken(global: GlobalConfig, opts: { interactive: boolean }): Promise<GithubAccount> {
  for (const a of savedAccounts(global, "github")) {
    const r = await checkGithubToken(a.token!);
    if (r.state === "ok") return { token: a.token!, user: r.user };
    if (r.state === "unreachable") throw new DeployError("Could not reach GitHub", "Check your connection and try again.");
    log.warn(`The saved GitHub token${a.user ? ` of ${a.user}` : ""} no longer works, looking for another one`);
    dropAccount(global, "github", a);
  }

  const found = await spin(
    "Looking for a GitHub login (gh, git, env)",
    async () => (await localGithubAccounts()).find((a) => !isLoggedOut(global, "github", a.user)) ?? null,
    (r) => (r ? `GitHub: signed in as ${r.user} (from ${r.source})` : "No GitHub login found on this machine"),
  );
  if (!found && !opts.interactive) throw new DeployError("No working GitHub token", "Run `deploy login github` to add an account.");
  const account = found ? { token: found.token, user: found.user } : await askGithubToken();
  rememberAccount(global, account);
  return account;
}

/** Ask until GitHub accepts the token. Does not save it. */
export async function askGithubToken(): Promise<GithubAccount> {
  while (true) {
    const token = await ask.secret("GitHub token (classic with `repo` scope, or fine-grained with Contents + Administration)");
    const r = await spin("Checking token", () => checkGithubToken(token), (x) => (x.state === "ok" ? `Token belongs to ${x.user}` : "Token check failed"));
    if (r.state === "ok") return { token, user: r.user };
    log.error(r.state === "rejected" ? "That token was rejected by GitHub, try again" : "Could not reach GitHub, try again");
  }
}

export type GithubAccount = { token: string; user: string };

async function canPush(token: string, owner: string, repo: string) {
  const r = await gh<{ permissions?: { push?: boolean } }>(token, `/repos/${owner}/${repo}`);
  return r.status === 200 && !!r.data.permissions?.push;
}

function rememberAccount(global: GlobalConfig, a: GithubAccount) {
  addAccount(global, "github", a);
  saveGlobal(global);
}

/**
 * Find an account that can push to this repo: saved accounts (the repo owner's first), then gh, git
 * credentials and env. Returns null when none of them can.
 */
export async function accountForRepo(global: GlobalConfig, owner: string, repo: string): Promise<GithubAccount | null> {
  const isOwner = (u?: string) => sameUser(u, owner);
  const saved = savedAccounts(global, "github") as { token: string; user?: string }[];
  saved.sort((a, b) => Number(isOwner(b.user)) - Number(isOwner(a.user)));
  const tried = new Set<string>();
  for (const a of saved) {
    tried.add(a.token);
    if (await canPush(a.token, owner, repo)) return { token: a.token, user: a.user ?? (await whoami(a.token)) ?? owner };
  }
  for (const { token } of await localTokens(owner)) {
    if (tried.has(token)) continue;
    tried.add(token);
    if (!(await canPush(token, owner, repo))) continue;
    const user = await whoami(token);
    if (!user || isLoggedOut(global, "github", user)) continue;
    rememberAccount(global, { token, user });
    return { token, user };
  }
  return null;
}

/** Ask for a token until one can push to this repo, and remember it. */
export async function askTokenForRepo(global: GlobalConfig, owner: string, repo: string): Promise<GithubAccount> {
  while (true) {
    const token = await ask.secret(`GitHub token that can push to ${owner}/${repo}`);
    const user = await whoami(token);
    if (!user) log.error("That token was rejected by GitHub, try again");
    else if (!(await canPush(token, owner, repo))) log.error(`${user} can't push to ${owner}/${repo}, try another token`);
    else {
      rememberAccount(global, { token, user });
      return { token, user };
    }
  }
}

export async function createRepo(token: string, name: string, isPrivate: boolean) {
  const r = await gh<{ full_name: string; clone_url: string; message?: string; errors?: { message: string }[] }>(token, "/user/repos", {
    method: "POST",
    body: JSON.stringify({ name, private: isPrivate, auto_init: false }),
  });
  if (r.status !== 201) {
    const detail = r.data?.errors?.map((e) => e.message).join(", ") || r.data?.message;
    throw new DeployError(`Could not create GitHub repo "${name}"`, detail);
  }
  return r.data;
}

export const httpsRemote = (owner: string, repo: string) => `https://github.com/${owner}/${repo}.git`;
export const tokenRemote = (token: string, owner: string, repo: string) => `https://x-access-token:${token}@github.com/${owner}/${repo}.git`;
