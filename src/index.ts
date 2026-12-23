#!/usr/bin/env bun
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import pkg from "../package.json" with { type: "json" };
import { AUTH_COMMANDS, runAuth } from "./auth.ts";
import { loadProject, LOGS_DIR, PROJECT_FILE, projectFile, saveProject } from "./config.ts";
import { runDeploy } from "./deploy.ts";
import { editMenu, initWizard, summary } from "./wizard.ts";
import { ask, CancelledError, DeployError, p, pc, record } from "./ui.ts";

const row = (cmd: string, text: string) => `  ${pc.cyan(cmd.padEnd(32))}${text}`;
const HELP = `
${pc.bgCyan(pc.black(" deploy "))} ${pc.dim(`v${pkg.version}`)}  Detect your stack and ship it to Vercel or your own server

${pc.bold("Deploy")}
${row("deploy", "Set up this folder the first time, then deploy")}
${row("deploy -y", "Deploy with saved settings, no questions")}
${row("deploy --edit", "Change saved settings, then deploy")}
${row("deploy --reset", `Delete ${PROJECT_FILE} and set up from scratch`)}
${row("deploy logs", "Show the log of the last deploy")}

${pc.bold("Accounts")}
${row("deploy auth", "See and manage your accounts")}
${row("deploy auth list", "Only show them")}
${row("deploy auth default [user]", "Choose the default account")}
${row("deploy login [github|vercel]", "Add an account")}
${row("deploy logout [user]", "Remove an account")}

${pc.bold("Files")}
${row(`./${PROJECT_FILE}`, "Settings of this project")}
${row("~/.deploy/config.json", "Accounts and saved servers")}
${row("~/.deploy/logs/<project>/", "Full log of every deploy")}

${pc.dim("deploy --version, deploy --help")}
`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      yes: { type: "boolean", short: "y" },
      edit: { type: "boolean", short: "e" },
      reset: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });

  if (values.help || positionals[0] === "help") return console.log(HELP);
  if (values.version) return console.log(pkg.version);

  const cwd = process.cwd();
  if (positionals[0] === "logs") return printLastLog(cwd);
  if (AUTH_COMMANDS.includes(positionals[0]!)) {
    p.intro(`${pc.bgCyan(pc.black(" deploy "))} ${pc.dim(positionals[0]!)}`);
    await runAuth(positionals[0]!, positionals.slice(1));
    p.outro(pc.dim("deploy --help for all commands"));
    return;
  }
  if (positionals.length) {
    console.log(`Unknown command: ${positionals.join(" ")}\n${HELP}`);
    process.exitCode = 1;
    return;
  }

  p.intro(`${pc.bgCyan(pc.black(" deploy "))} ${pc.dim(`v${pkg.version}`)}`);

  if (values.reset && existsSync(projectFile(cwd))) {
    rmSync(projectFile(cwd));
    p.log.info(`Removed ${PROJECT_FILE}`);
  }

  let cfg = loadProject(cwd);
  if (!cfg) {
    if (values.yes) throw new DeployError(`No ${PROJECT_FILE} here yet`, "Run `deploy` without -y once to set it up.");
    p.log.info(`No ${PROJECT_FILE} in this folder, let's set it up`);
    cfg = await initWizard(cwd);
    saveProject(cwd, cfg);
    p.log.success(`Saved ${PROJECT_FILE}`);
  } else if (values.edit) {
    cfg = await editMenu(cwd, cfg);
    saveProject(cwd, cfg);
  }

  if (!values.yes) {
    while (true) {
      p.note(summary(cfg), basename(cwd));
      if (await ask.confirm("Deploy with these settings?", true)) break;
      cfg = await editMenu(cwd, cfg);
      saveProject(cwd, cfg);
    }
  }

  await runDeploy(cwd, cfg, { yes: !!values.yes });
}

function printLastLog(cwd: string) {
  const name = loadProject(cwd)?.name ?? basename(cwd);
  const dir = join(LOGS_DIR, name);
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".log")) : [];
  if (!files.length) {
    console.log(`No deploy logs for "${name}" yet.`);
    return;
  }
  const latest = files.sort((a, b) => statSync(join(dir, b)).mtimeMs - statSync(join(dir, a)).mtimeMs)[0]!;
  console.log(pc.dim(`${join(dir, latest)}\n`));
  console.log(readFileSync(join(dir, latest), "utf8"));
}

main().catch((e) => {
  if (e instanceof CancelledError) {
    p.cancel("Cancelled");
    process.exit(130);
  }
  const msg = e instanceof Error ? e.message : String(e);
  record(`[error] ${msg}${e instanceof DeployError && e.hint ? `\n${e.hint}` : ""}`);
  p.log.error(pc.red(msg));
  if (e instanceof DeployError && e.hint) p.log.message(pc.dim(e.hint));
  else if (!(e instanceof DeployError) && process.env.DEBUG && e instanceof Error) console.error(e.stack);
  p.outro(pc.red(AUTH_COMMANDS.includes(process.argv[2] ?? "") ? "Nothing was changed" : "Deploy failed"));
  process.exit(1);
});
