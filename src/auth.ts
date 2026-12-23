import { addAccount, isLoggedOut, logoutAccount, PROVIDER_LABEL, sameUser, savedAccounts, setDefaultAccount, type Provider, type SavedAccount } from "./accounts.ts";
import { loadGlobal, saveGlobal, type GlobalConfig } from "./config.ts";
import { askGithubToken, checkGithubToken, localGithubAccounts, type TokenCheck } from "./github.ts";
import { ask, DeployError, log, p, pc, spin } from "./ui.ts";
import { askVercelToken, cliVercelAccount, envVercelAccount, tokenFromCli, Vercel } from "./vercel.ts";

const PROVIDERS: Provider[] = ["github", "vercel"];
const isProvider = (s?: string): s is Provider => PROVIDERS.includes(s as Provider);
const interactive = () => !!process.stdin.isTTY && !!process.stdout.isTTY;

export interface AccountRow {
  provider: Provider;
  user: string;
  isDefault: boolean;
  source: string;
  state: TokenCheck["state"];
}

async function checkAccount(provider: Provider, a: SavedAccount): Promise<TokenCheck> {
  if (provider === "github") return checkGithubToken(a.token!);
  const token = a.source === "cli" ? await tokenFromCli() : a.token;
  return token ? new Vercel(token).check() : { state: "rejected" };
}

async function accountRows(g: GlobalConfig): Promise<AccountRow[]> {
  const jobs = PROVIDERS.flatMap((provider) =>
    savedAccounts(g, provider).map(async (a, i): Promise<AccountRow> => {
      const r = await checkAccount(provider, a);
      if (r.state === "ok") a.user = r.user;
      return { provider, user: a.user ?? "unknown", isDefault: i === 0, source: a.source === "cli" ? "Vercel CLI" : "token", state: r.state };
    }),
  );
  return Promise.all(jobs);
}

/** The accounts table: one block per provider, columns aligned across both. */
export function renderAccounts(rows: AccountRow[]): string {
  const width = Math.max(0, ...rows.map((r) => r.user.length)) + 2;
  const status = { ok: pc.green("active"), rejected: pc.red("expired"), unreachable: pc.yellow("offline") };
  const dot = { ok: pc.green("●"), rejected: pc.red("●"), unreachable: pc.yellow("●") };
  return PROVIDERS.map((provider) => {
    const mine = rows.filter((r) => r.provider === provider);
    const lines = mine.map((r) => {
      const name = r.user.padEnd(width);
      const pad = " ".repeat(9 - { ok: 6, rejected: 7, unreachable: 7 }[r.state]);
      return `${dot[r.state]} ${r.isDefault ? pc.bold(name) : name}${status[r.state]}${pad}${pc.dim(r.source.padEnd(12))}${r.isDefault ? pc.cyan("default") : ""}`.trimEnd();
    });
    return [pc.bold(PROVIDER_LABEL[provider]), ...(lines.length ? lines : [pc.dim("○ not signed in")])].join("\n");
  }).join("\n\n");
}

async function showAccounts(g: GlobalConfig) {
  // No animation when the output is piped.
  const s = interactive() ? p.spinner() : null;
  s?.start("Checking accounts");
  const rows = await accountRows(g);
  s?.clear();
  p.note(renderAccounts(rows), "Accounts", { format: (l) => l });
  return rows;
}

const pickProvider = (message: string, among: Provider[] = PROVIDERS) =>
  among.length === 1 ? Promise.resolve(among[0]!) : ask.select<Provider>(message, among.map((x) => ({ value: x, label: PROVIDER_LABEL[x] })));

async function login(g: GlobalConfig, provider: Provider) {
  const label = PROVIDER_LABEL[provider];
  const saved = savedAccounts(g, provider);
  const found: (SavedAccount & { user: string; from: string })[] = await spin(
    `Looking for ${label} logins on this machine`,
    async () => {
      if (provider === "github") return (await localGithubAccounts()).map((a) => ({ user: a.user, token: a.token, from: a.source }));
      const [cli, env] = await Promise.all([cliVercelAccount(), envVercelAccount()]);
      return [
        ...(cli ? [{ user: cli.user, source: "cli" as const, from: "Vercel CLI" }] : []),
        ...(env && !sameUser(env.user, cli?.user) ? [{ ...env, source: "manual" as const, from: "$VERCEL_TOKEN" }] : []),
      ];
    },
    (as) => (as.length ? `Found ${as.map((a) => `${a.user} ${pc.dim(`(${a.from})`)}`).join(", ")}` : `No ${label} login found on this machine`),
  );
  const fresh = found.filter((a) => !saved.some((s) => sameUser(s.user, a.user)));

  let account: SavedAccount & { user: string };
  const choice = fresh.length
    ? await ask.select(`How do you want to sign in to ${label}?`, [
        ...fresh.map((a) => ({ value: `use:${a.user}`, label: `Use ${a.user}`, hint: `from ${a.from}${isLoggedOut(g, provider, a.user) ? ", logged out earlier" : ""}` })),
        { value: "token", label: "Paste a token", hint: "for any other account" },
      ])
    : "token";
  if (choice !== "token") {
    const { from: _from, ...a } = fresh.find((x) => `use:${x.user}` === choice)!;
    account = a;
  } else if (provider === "github") {
    account = await askGithubToken();
  } else {
    account = { source: "manual", ...(await askVercelToken()) };
  }

  const known = saved.some((s) => sameUser(s.user, account.user));
  addAccount(g, provider, account);
  const isDefault = () => sameUser(savedAccounts(g, provider)[0]?.user, account.user);
  if (!known && !isDefault() && (await ask.confirm(`Make ${account.user} the default ${label} account?`, false))) setDefaultAccount(g, provider, account.user);
  saveGlobal(g);
  log.success(`${known ? "Updated" : "Signed in to"} ${label} ${known ? "token of" : "as"} ${pc.bold(account.user)}${isDefault() ? pc.dim(" (default)") : ""}`);
}

type Target = { provider: Provider; user: string };

/** Work out which account a command is about from its arguments, asking only for what is missing. */
async function pickAccount(g: GlobalConfig, args: string[], message: string, include: (isDefault: boolean) => boolean = () => true): Promise<Target | null> {
  const rest = [...args];
  const provider = isProvider(rest[0]) ? (rest.shift() as Provider) : undefined;
  const name = rest.shift();
  if (rest.length) throw new DeployError(`Unexpected argument: ${rest[0]}`, "See `deploy --help`.");
  const all = PROVIDERS.flatMap((x) => savedAccounts(g, x).map((a, i) => ({ provider: x, user: a.user, isDefault: i === 0 })))
    .filter((a): a is Target & { isDefault: boolean } => !!a.user && (!provider || a.provider === provider));

  const options = name ? all.filter((a) => sameUser(a.user, name)) : all.filter((a) => include(a.isDefault));
  if (name && !options.length) throw new DeployError(`No saved ${provider ? `${PROVIDER_LABEL[provider]} ` : ""}account called "${name}"`, "Run `deploy auth` to see your accounts.");
  if (!options.length) return null;
  if (name && options.length === 1) return options[0]!;
  if (!interactive()) throw new DeployError("Which account?", "Name the provider and the user, e.g. `deploy logout github octocat`.");
  const pick = await ask.select(
    message,
    options.map((a, i) => ({ value: String(i), label: `${PROVIDER_LABEL[a.provider].padEnd(8)}${a.user}`, hint: a.isDefault ? "default" : undefined })),
  );
  return options[Number(pick)]!;
}

async function logout(g: GlobalConfig, args: string[]) {
  const t = await pickAccount(g, args, "Which account do you want to log out?");
  if (!t) return log.info("No saved accounts to log out");
  const label = PROVIDER_LABEL[t.provider];
  const wasDefault = sameUser(savedAccounts(g, t.provider)[0]?.user, t.user);
  logoutAccount(g, t.provider, t.user);
  saveGlobal(g);
  log.success(`Logged out of ${label} account ${pc.bold(t.user)}`);
  const next = savedAccounts(g, t.provider)[0]?.user;
  if (wasDefault && next) log.info(`${next} is now the default ${label} account`);
  log.message(pc.dim(`Only deploy forgets it. ${t.provider === "github" ? "gh and git" : "The Vercel CLI"} stay${t.provider === "github" ? "" : "s"} signed in.`));
}

async function makeDefault(g: GlobalConfig, args: string[]) {
  const t = await pickAccount(g, args, "Which account should be the default?", (isDefault) => !isDefault);
  if (!t) return log.info("There is no other account to switch to. Add one with `deploy login`");
  setDefaultAccount(g, t.provider, t.user);
  saveGlobal(g);
  log.success(`${pc.bold(t.user)} is now the default ${PROVIDER_LABEL[t.provider]} account`);
}

/** `deploy auth`: the accounts table with a menu under it. */
async function screen(g: GlobalConfig) {
  while (true) {
    await showAccounts(g);
    if (!interactive()) return;
    const has = PROVIDERS.some((x) => savedAccounts(g, x).length > 0);
    const canSwitch = PROVIDERS.some((x) => savedAccounts(g, x).length > 1);
    const what = await ask.select("What do you want to do?", [
      { value: "done", label: "Done" },
      { value: "login", label: "Add an account" },
      ...(canSwitch ? [{ value: "default", label: "Change the default", hint: "used for new repos and projects" }] : []),
      ...(has ? [{ value: "logout", label: "Log out an account" }] : []),
    ]);
    if (what === "done") return;
    if (what === "login") await login(g, await pickProvider("Which service?"));
    if (what === "default") await makeDefault(g, []);
    if (what === "logout") await logout(g, []);
  }
}

export const AUTH_COMMANDS = ["auth", "login", "logout"];

export async function runAuth(command: string, args: string[]) {
  const g = loadGlobal();
  // Configs from before 0.1.4 don't say who the Vercel CLI login belongs to.
  const unnamed = savedAccounts(g, "vercel").find((a) => a.source === "cli" && !a.user);
  if (unnamed) {
    const cli = await cliVercelAccount();
    if (cli) {
      unnamed.user = cli.user;
      saveGlobal(g);
    }
  }
  if (command === "login") {
    if (args.length > 1 || (args[0] && !isProvider(args[0]))) throw new DeployError(`Unknown service: ${args.join(" ")}`, "Use `deploy login github` or `deploy login vercel`.");
    if (!interactive()) throw new DeployError("`deploy login` needs an interactive terminal");
    await login(g, isProvider(args[0]) ? args[0] : await pickProvider("Which service?"));
  } else if (command === "logout") {
    await logout(g, args);
  } else if (!args.length) {
    await screen(g);
  } else if (args[0] === "list" && args.length === 1) {
    await showAccounts(g);
  } else if (args[0] === "default") {
    await makeDefault(g, args.slice(1));
  } else {
    throw new DeployError(`Unknown command: auth ${args.join(" ")}`, "Use `deploy auth`, `deploy auth list` or `deploy auth default [user]`.");
  }
}
