import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { run, has } from "./exec.ts";
import { addAccount, isLoggedOut, sameUser, savedAccounts } from "./accounts.ts";
import { saveGlobal, type GlobalConfig, type ProjectConfig } from "./config.ts";
import type { TokenCheck } from "./github.ts";
import { ask, DeployError, log, spin } from "./ui.ts";

const API = "https://api.vercel.com";

export class Vercel {
  constructor(public token: string, public teamId: string | null = null) {}

  async req<T>(path: string, init: RequestInit & { query?: Record<string, string | undefined> } = {}): Promise<{ status: number; data: T }> {
    const url = new URL(API + path);
    for (const [k, v] of Object.entries(init.query ?? {})) if (v !== undefined) url.searchParams.set(k, v);
    if (this.teamId) url.searchParams.set("teamId", this.teamId);
    const res = await fetch(url, {
      ...init,
      headers: { Authorization: `Bearer ${this.token}`, ...(init.body ? { "Content-Type": "application/json" } : {}) },
    });
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { raw: text };
    }
    return { status: res.status, data };
  }

  /** Who the token belongs to, telling a bad token apart from a network problem. */
  async check(): Promise<TokenCheck> {
    try {
      const r = await this.req<{ user: { username: string } }>("/v2/user");
      if (r.status === 200) return { state: "ok", user: r.data.user.username };
      return { state: r.status === 401 || r.status === 403 ? "rejected" : "unreachable" };
    } catch {
      return { state: "unreachable" };
    }
  }

  async teams() {
    const r = await this.req<{ teams: { id: string; slug: string; name: string }[] }>("/v2/teams");
    return r.status === 200 ? r.data.teams : [];
  }

  /** All projects connected to this GitHub repo (one repo can feed several Vercel projects). */
  async findProjectsByRepo(owner: string, repo: string) {
    const r = await this.req<{ projects: VercelProject[] }>("/v10/projects", { query: { repoUrl: `https://github.com/${owner}/${repo}`, limit: "100" } });
    return (r.data?.projects ?? []).filter((p) => p.link?.type === "github" && `${p.link.org}/${p.link.repo}`.toLowerCase() === `${owner}/${repo}`.toLowerCase());
  }

  async findProjectByRepo(owner: string, repo: string) {
    return (await this.findProjectsByRepo(owner, repo))[0] ?? null;
  }

  async getProject(idOrName: string) {
    const r = await this.req<VercelProject>(`/v9/projects/${encodeURIComponent(idOrName)}`);
    return r.status === 200 ? r.data : null;
  }

  async createProject(name: string, framework: string | null, owner: string, repo: string) {
    const r = await this.req<VercelProject & { error?: { message: string } }>("/v11/projects", {
      method: "POST",
      body: JSON.stringify({ name, framework, gitRepository: { type: "github", repo: `${owner}/${repo}` } }),
    });
    if (r.status >= 300) throw new DeployError(`Could not create Vercel project "${name}"`, gitHint(r.data?.error?.message));
    return r.data;
  }

  async linkRepo(projectId: string, owner: string, repo: string) {
    const r = await this.req<{ error?: { message: string } }>(`/v9/projects/${projectId}/link`, {
      method: "POST",
      body: JSON.stringify({ type: "github", repo: `${owner}/${repo}` }),
    });
    if (r.status >= 300) throw new DeployError("Could not connect the Vercel project to GitHub", gitHint(r.data?.error?.message));
  }

  async upsertEnv(projectId: string, vars: Record<string, string>) {
    const body = Object.entries(vars).map(([key, value]) => ({
      key,
      value,
      type: "encrypted",
      target: ["production", "preview", "development"],
    }));
    if (!body.length) return;
    const r = await this.req<{ error?: { message: string } }>(`/v10/projects/${projectId}/env`, {
      method: "POST",
      query: { upsert: "true" },
      body: JSON.stringify(body),
    });
    if (r.status >= 300) throw new DeployError("Could not set Vercel environment variables", r.data?.error?.message);
  }

  async deploymentForCommit(projectId: string, sha: string) {
    const r = await this.req<{ deployments: VercelDeploymentSummary[] }>("/v6/deployments", { query: { projectId, limit: "20" } });
    return r.data?.deployments?.find((d) => d.meta?.githubCommitSha === sha) ?? null;
  }

  async deployment(id: string) {
    const r = await this.req<VercelDeployment>(`/v13/deployments/${id}`);
    return r.data;
  }

  /** Stream build log lines until the deployment's log stream closes. */
  async streamEvents(id: string, onLine: (text: string) => void, signal?: AbortSignal) {
    const url = new URL(`${API}/v3/deployments/${id}/events`);
    url.searchParams.set("follow", "1");
    url.searchParams.set("limit", "-1");
    if (this.teamId) url.searchParams.set("teamId", this.teamId);
    const res = await fetch(url, { headers: { Authorization: `Bearer ${this.token}` }, signal });
    if (!res.ok || !res.body) return false;
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const l of lines) {
        // follow=1 streams one JSON object per line; without it the API returns a JSON array split over lines.
        const item = l.trim().replace(/^[\[,]+|[\],]+$/g, "");
        if (!item) continue;
        try {
          const ev = JSON.parse(item);
          const text = ev?.payload?.text ?? ev?.text;
          if (typeof text === "string" && (ev.type === "stdout" || ev.type === "stderr" || ev.type === "command")) {
            for (const t of text.split("\n")) onLine(t);
          }
        } catch {
          /* skip non-JSON keepalives */
        }
      }
    }
    return true;
  }
}

function gitHint(msg?: string) {
  return [msg, "Make sure the Vercel GitHub App can see this repo: https://github.com/apps/vercel/installations/new"].filter(Boolean).join("\n");
}

export interface VercelProject {
  id: string;
  name: string;
  link?: { type: string; org: string; repo: string; productionBranch?: string };
  targets?: { production?: { alias?: string[]; url?: string } };
}

interface VercelDeploymentSummary {
  uid: string;
  url: string;
  state?: string;
  readyState?: string;
  meta?: { githubCommitSha?: string };
}

export interface VercelDeployment {
  id: string;
  url: string;
  readyState: "QUEUED" | "BUILDING" | "INITIALIZING" | "READY" | "ERROR" | "CANCELED";
  alias?: string[];
  errorMessage?: string;
  inspectorUrl?: string;
}

// ---------- token discovery ----------

function cliDataDirs() {
  const home = homedir();
  const dirs = [
    join(process.env.XDG_DATA_HOME || join(home, ".local", "share"), "com.vercel.cli"),
    join(home, "Library", "Application Support", "com.vercel.cli"),
    join(home, ".vercel"),
    join(home, ".now"),
  ];
  if (process.env.LOCALAPPDATA) dirs.push(join(process.env.LOCALAPPDATA, "com.vercel.cli", "Data"));
  if (process.env.APPDATA) dirs.push(join(process.env.APPDATA, "com.vercel.cli", "Data"), join(process.env.APPDATA, "com.vercel.cli"));
  return dirs;
}

function readCliAuth(): { token: string; expiresAt?: number } | null {
  for (const dir of cliDataDirs()) {
    const f = join(dir, "auth.json");
    if (!existsSync(f)) continue;
    try {
      const j = JSON.parse(readFileSync(f, "utf8"));
      if (j.token) return { token: j.token, expiresAt: j.expiresAt };
    } catch {
      /* ignore */
    }
  }
  return null;
}

/** The team the Vercel CLI currently has selected, used as the default scope. */
export function cliCurrentTeam(): string | null {
  for (const dir of cliDataDirs()) {
    const f = join(dir, "config.json");
    if (!existsSync(f)) continue;
    try {
      return JSON.parse(readFileSync(f, "utf8")).currentTeam ?? null;
    } catch {
      /* ignore */
    }
  }
  return null;
}

export async function tokenFromCli(): Promise<string | null> {
  let auth = readCliAuth();
  if (!auth) return null;
  const expMs = auth.expiresAt ? (auth.expiresAt < 1e12 ? auth.expiresAt * 1000 : auth.expiresAt) : null;
  if (expMs && expMs < Date.now() + 60_000 && (await has("vercel"))) {
    // `vercel whoami` refreshes an expired CLI login in place.
    await run(["vercel", "whoami"]);
    auth = readCliAuth();
  }
  return auth?.token ?? null;
}

export type VercelAccount = { token: string; user: string };

/** The account the Vercel CLI is signed in to, if its login works. */
export async function cliVercelAccount(): Promise<VercelAccount | null> {
  const token = await tokenFromCli();
  if (!token) return null;
  const r = await new Vercel(token).check();
  return r.state === "ok" ? { token, user: r.user } : null;
}

/** The account behind $VERCEL_TOKEN, if it is set and works. */
export async function envVercelAccount(): Promise<VercelAccount | null> {
  const token = process.env.VERCEL_TOKEN;
  if (!token) return null;
  const r = await new Vercel(token).check();
  return r.state === "ok" ? { token, user: r.user } : null;
}

/**
 * Every working Vercel account, the default first: saved ones, then the Vercel CLI login and
 * $VERCEL_TOKEN (saved when new). Asks for a token when there are none.
 */
export async function vercelAccounts(global: GlobalConfig, opts: { interactive: boolean }): Promise<VercelAccount[]> {
  const before = JSON.stringify(global);
  let unreachable = false;
  const accounts = await spin(
    "Checking Vercel accounts",
    async () => {
      const out: VercelAccount[] = [];
      const add = (a: VercelAccount) => {
        if (!isLoggedOut(global, "vercel", a.user) && !out.some((x) => sameUser(x.user, a.user))) out.push(a);
      };
      const saved = savedAccounts(global, "vercel");
      for (const s of saved) {
        const token = s.source === "cli" ? await tokenFromCli() : s.token;
        if (!token) continue;
        const r = await new Vercel(token).check();
        if (r.state === "unreachable") unreachable = true;
        if (r.state !== "ok") continue;
        s.user = r.user; // the CLI may have switched to another login since last time
        add({ token, user: r.user });
      }
      if (!saved.some((s) => s.source === "cli")) {
        const cli = await cliVercelAccount();
        if (cli && !isLoggedOut(global, "vercel", cli.user) && !out.some((a) => sameUser(a.user, cli.user))) {
          addAccount(global, "vercel", { source: "cli", user: cli.user });
          add(cli);
        }
      }
      const env = await envVercelAccount();
      if (env && !isLoggedOut(global, "vercel", env.user) && !out.some((a) => sameUser(a.user, env.user))) {
        addAccount(global, "vercel", { source: "manual", ...env });
        add(env);
      }
      return out;
    },
    (as) => (as.length ? `Vercel: signed in as ${as.map((a) => a.user).join(", ")}` : "No working Vercel login found"),
  );
  if (!accounts.length) {
    if (unreachable) throw new DeployError("Could not reach Vercel", "Check your connection and try again.");
    if (!opts.interactive) throw new DeployError("No working Vercel token", "Run `deploy login vercel` to add an account.");
    const a = await askVercelToken();
    addAccount(global, "vercel", { source: "manual", ...a });
    accounts.push(a);
  }
  if (JSON.stringify(global) !== before) saveGlobal(global);
  return accounts;
}

/** Ask until Vercel accepts the token. Does not save it. */
export async function askVercelToken(): Promise<VercelAccount> {
  while (true) {
    const token = await ask.secret("Vercel token (create one at https://vercel.com/account/tokens)");
    const r = await spin("Checking token", () => new Vercel(token).check(), (x) => (x.state === "ok" ? `Token belongs to ${x.user}` : "Token check failed"));
    if (r.state === "ok") return { token, user: r.user };
    log.error(r.state === "rejected" ? "That token was rejected by Vercel, try again" : "Could not reach Vercel, try again");
  }
}

/**
 * The account to deploy a project with: one that can open the project (the one saved in deploy.json
 * first), otherwise the saved one, otherwise the default.
 */
export async function accountForProject(accounts: VercelAccount[], v: ProjectConfig["vercel"]): Promise<VercelAccount | null> {
  const ordered = [...accounts].sort((a, b) => Number(sameUser(b.user, v?.account)) - Number(sameUser(a.user, v?.account)));
  if (v?.projectId) {
    for (const a of ordered) if (await new Vercel(a.token, v.teamId ?? null).getProject(v.projectId)) return a;
  }
  if (v?.account) return ordered.find((a) => sameUser(a.user, v.account)) ?? null;
  return ordered[0] ?? null;
}
