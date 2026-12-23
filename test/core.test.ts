import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detect, defaultCommands } from "../src/detect.ts";
import { parseDotenv, ensureEnvFile } from "../src/env.ts";
import { parseGithubRemote } from "../src/git.ts";
import { commitMessage } from "../src/deploy.ts";
import type { GlobalConfig } from "../src/config.ts";
import { shq } from "../src/ssh.ts";

function fixture(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "dpie-"));
  for (const [f, c] of Object.entries(files)) writeFileSync(join(dir, f), c);
  return dir;
}
const pkg = (deps: Record<string, string>, scripts: Record<string, string> = {}) => JSON.stringify({ dependencies: deps, scripts });

test("detects Next.js with pnpm", () => {
  const d = detect(fixture({ "package.json": pkg({ next: "16" }, { build: "next build", start: "next start" }), "pnpm-lock.yaml": "" }));
  expect(d.candidates[0]!.stack).toBe("nextjs");
  expect(d.packageManager).toBe("pnpm");
  expect(defaultCommands("nextjs", "pnpm", d)).toEqual({ install: "pnpm install", build: "pnpm run build", start: "pnpm run start -- -p $PORT" });
});

test("detects Vite, Hono, Express", () => {
  expect(detect(fixture({ "package.json": pkg({ vite: "7" }) })).candidates[0]!.stack).toBe("vite");
  expect(detect(fixture({ "package.json": pkg({ hono: "4" }), "bun.lock": "" })).packageManager).toBe("bun");
  expect(detect(fixture({ "package.json": pkg({ express: "5" }), "yarn.lock": "" })).candidates[0]!.stack).toBe("express");
});

test("Dockerfile + framework gives two candidates", () => {
  const d = detect(fixture({ "package.json": pkg({ next: "16" }), Dockerfile: "FROM node", "compose.yml": "" }));
  expect(d.candidates.map((c) => c.stack)).toEqual(["nextjs", "docker"]);
  expect(d.composeFile).toBe("compose.yml");
});

test("plain HTML", () => {
  const d = detect(fixture({ "index.html": "<h1>hi</h1>" }));
  expect(d.candidates[0]!.stack).toBe("html");
  expect(defaultCommands("html", "npm", d).install).toBe("");
});

test("dotenv parsing", () => {
  expect(parseDotenv(`# c\nA=1\nexport B="two words"\nC='x#y' \nD=val # comment\nE=\n bad line`)).toEqual({ A: "1", B: "two words", C: "x#y", D: "val", E: "" });
});

test("env file is cloned from .env when missing", () => {
  const dir = fixture({ ".env": "X=1\n" });
  expect(ensureEnvFile(dir, ".deploy.env")).toBe(true);
  expect(readFileSync(join(dir, ".deploy.env"), "utf8")).toBe("X=1\n");
  expect(ensureEnvFile(fixture({}), ".deploy.env")).toBe(false);
});

test("github remote parsing", () => {
  expect(parseGithubRemote("https://github.com/a/b.git")).toEqual({ owner: "a", repo: "b" });
  expect(parseGithubRemote("git@github.com:a/b-c.git")).toEqual({ owner: "a", repo: "b-c" });
  expect(parseGithubRemote("https://gitlab.com/a/b")).toBeNull();
  expect(parseGithubRemote("git@github-work:a/b.git")).toEqual({ owner: "a", repo: "b" });
  expect(parseGithubRemote("ssh://git@github.com/a/b.git")).toEqual({ owner: "a", repo: "b" });
});

test("finds GitHub remotes under any name, and adds one when missing", async () => {
  const { githubRemotes, remoteFor } = await import("../src/git.ts");
  const dir = fixture({});
  Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: dir });
  Bun.spawnSync(["git", "remote", "add", "main", "https://github.com/a/b.git"], { cwd: dir });
  Bun.spawnSync(["git", "remote", "add", "origin", "https://gitlab.com/x/y.git"], { cwd: dir });
  expect((await githubRemotes(dir)).map((r) => r.name)).toEqual(["main"]);
  expect(await remoteFor(dir, "a", "b")).toBe("main");
  expect(await remoteFor(dir, "a", "new")).toBe("github"); // origin is taken by gitlab
  expect((await githubRemotes(dir)).map((r) => `${r.name}:${r.repo}`).sort()).toEqual(["github:new", "main:b"]);
});

test("commit message and shell quoting", () => {
  expect(commitMessage(new Date(2026, 10, 25, 14, 30))).toBe("dpie-deploy: 2026-11-25 14:30");
  expect(shq("it's")).toBe(`'it'\\''s'`);
});

test("picks the GitHub account that can push to the repo", async () => {
  const { accountForRepo } = await import("../src/github.ts");
  const realFetch = globalThis.fetch;
  const realEnv = process.env.GITHUB_TOKEN;
  const calls: string[] = [];
  globalThis.fetch = (async (_url: any, init: any) => {
    const token = init.headers.Authorization.replace("Bearer ", "");
    calls.push(token);
    // t-reader sees the repo but can't push; t-one can't see it at all.
    if (token === "t-one") return new Response("{}", { status: 404 });
    return Response.json({ permissions: { push: token === "t-two" } });
  }) as any;
  try {
    const two = { token: "t-two", user: "Two" };
    const one = { token: "t-one", user: "one" };
    expect(await accountForRepo({ servers: [], github: one, githubAccounts: [two] }, "two", "app")).toEqual(two);
    expect(calls).toEqual(["t-two"]); // the owner's account goes first
    const reader = { token: "t-reader", user: "reader" };
    expect(await accountForRepo({ servers: [], github: one, githubAccounts: [reader, two] }, "some-org", "app")).toEqual(two);
    // A login found on this machine is ignored after `deploy logout`.
    process.env.GITHUB_TOKEN = "t-two";
    globalThis.fetch = (async () => Response.json({ login: "two", permissions: { push: true } })) as any;
    expect(await accountForRepo({ servers: [], loggedOut: { github: ["Two"] } }, "two", "app")).toBeNull();
  } finally {
    if (realEnv === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = realEnv;
    globalThis.fetch = realFetch;
  }
});

test("accounts: add, switch default, log out", async () => {
  const { addAccount, isLoggedOut, logoutAccount, savedAccounts, setDefaultAccount } = await import("../src/accounts.ts");
  const g: GlobalConfig = { servers: [], github: { token: "1", user: "one" } };
  const users = () => savedAccounts(g, "github").map((a) => a.user);
  addAccount(g, "github", { token: "2", user: "two" });
  expect(users()).toEqual(["one", "two"]);
  addAccount(g, "github", { token: "1b", user: "One" }); // same user: token replaced, still the default
  expect(g.github).toEqual({ token: "1b", user: "One" });
  expect(setDefaultAccount(g, "github", "two")).toBe(true);
  expect(setDefaultAccount(g, "github", "nobody")).toBe(false);
  expect(users()).toEqual(["two", "One"]);
  logoutAccount(g, "github", "TWO"); // the next one becomes the default
  expect(users()).toEqual(["One"]);
  expect(isLoggedOut(g, "github", "two")).toBe(true);
  expect(isLoggedOut(g, "vercel", "two")).toBe(false);
  addAccount(g, "github", { token: "2", user: "two" });
  expect(isLoggedOut(g, "github", "two")).toBe(false);
  logoutAccount(g, "github", "one");
  logoutAccount(g, "github", "two");
  expect(g.github).toBeUndefined();
  expect(g.githubAccounts).toBeUndefined();
  const old: GlobalConfig = { servers: [], vercel: { source: "cli" } }; // no user, as saved by 0.1.3
  addAccount(old, "vercel", { source: "cli", user: "v" });
  expect(savedAccounts(old, "vercel")).toEqual([{ source: "cli", user: "v" }]);
});

test("picks the Vercel account that can open the project", async () => {
  const { accountForProject } = await import("../src/vercel.ts");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any) => Response.json({ id: "p" }, { status: init.headers.Authorization === "Bearer b" ? 200 : 404 })) as any;
  try {
    const a = { token: "a", user: "a" };
    const b = { token: "b", user: "b" };
    expect(await accountForProject([a, b], { projectName: "x", projectId: "p" })).toEqual(b); // older deploy.json without account
    expect(await accountForProject([a, b], { projectName: "x", account: "B" })).toEqual(b);
    expect(await accountForProject([a, b], { projectName: "x" })).toEqual(a);
    expect(await accountForProject([a, b], { projectName: "x", account: "gone" })).toBeNull();
  } finally {
    globalThis.fetch = realFetch;
  }
});
