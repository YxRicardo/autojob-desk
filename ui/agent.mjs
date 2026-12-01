// How each agent CLI is found and launched with the Playwright browser attached.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const AGENTS = { claude: "Claude Code", codex: "Codex", antigravity: "Google Antigravity" };

// Codex is installed by npm into this project, so it can be updated here and is found before any other copy.
const CODE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROJECT_BIN = join(CODE_ROOT, "node_modules", ".bin");
const PROJECT_CODEX_PACKAGE = "@openai/codex";

const SHELL_EXTENSIONS = [".cmd", ".bat"];

/** Orders dotted version names ("2.1.10" after "2.1.9"); anything that is not a plain version is ignored by the caller. */
function compareVersions(a, b) {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function subdirs(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

/**
 * Where the Claude desktop app keeps its bundled CLI. A Microsoft Store (MSIX) install redirects its AppData writes
 * into the package folder, and only the app's own processes see them at the plain AppData path; this tool, started
 * by a double-click, sees them only inside the package folder.
 */
function desktopClaudeRoots() {
  const appData = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
  const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
  const packages = join(localAppData, "Packages");
  return [
    join(appData, "Claude", "claude-code"),
    ...subdirs(packages)
      .filter((name) => name.startsWith("Claude_"))
      .map((name) => join(packages, name, "LocalCache", "Roaming", "Claude", "claude-code")),
  ];
}

/** The newest bundled claude.exe, from <root>\<version>\<build>\claude.exe, or undefined. */
function findDesktopClaude() {
  const found = [];
  for (const root of desktopClaudeRoots()) {
    for (const version of subdirs(root).filter((name) => /^\d+(\.\d+)*$/.test(name))) {
      for (const build of subdirs(join(root, version))) {
        const path = join(root, version, build, "claude.exe");
        if (existsSync(path)) found.push({ version, path, mtime: statSync(path).mtimeMs });
      }
    }
  }
  // Highest version first; among builds of one version, the most recently written.
  found.sort((a, b) => compareVersions(b.version, a.version) || b.mtime - a.mtime);
  return found[0]?.path;
}

/** Absolute path to an agent CLI, or undefined. Only PATHEXT matches: npm drops an extensionless sh script beside the .cmd. */
function findExecutable(name) {
  const extensions = (process.env.PATHEXT ?? ".EXE;.CMD;.BAT")
    .split(";")
    .filter(Boolean)
    .map((ext) => ext.toLowerCase());
  const dirs = (process.env.PATH ?? "")
    .split(delimiter)
    .map((dir) => dir.replace(/^"|"$/g, ""))
    .filter(Boolean);
  // Claude's native installer puts it here, and not every PATH has it.
  dirs.push(join(homedir(), ".local", "bin"));
  if (name === "codex") dirs.unshift(PROJECT_BIN);
  if (name === "agy" && process.platform === "win32") {
    dirs.push(join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "agy", "bin"));
  }

  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = join(dir, name + ext);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }
  // Last resort: the copy bundled with the Claude desktop app, which is not on PATH.
  return name === "claude" ? findDesktopClaude() : undefined;
}

function agentExecutable(agent) {
  return findExecutable(agent === "antigravity" ? "agy" : agent);
}

export function availableAgents() {
  return Object.fromEntries(Object.keys(AGENTS).map((agent) => [agent, Boolean(agentExecutable(agent))]));
}

/** One line of plain text the agent TUI can take: no newline submits early, no quote or % breaks cmd.exe. */
export function cleanPrompt(text) {
  return String(text)
    .replace(/[\r\n]+/g, " ")
    .replace(/"/g, "'")
    .replace(/%/g, " percent")
    .trim();
}

/**
 * Sites pick their language from the Accept-Language header and navigator.languages, which follow the Windows
 * display language (zh-CN here). Playwright's `locale` overrides both for every page, and --lang sets the browser's
 * own UI language, so multilingual employers and boards serve their English version.
 */
export const BROWSER_LOCALE = "en-US";

function browserConfigPath(root) {
  const configDir = join(root, ".agent");
  mkdirSync(configDir, { recursive: true });
  const path = join(configDir, "playwright-browser.json");
  // initPage opens the agent's window minimized, so it does not come to the front; the takeover brings it back (scripts/browser-window.cjs).
  const config = { browser: { contextOptions: { locale: BROWSER_LOCALE }, launchOptions: { args: [`--lang=${BROWSER_LOCALE}`] }, initPage: [join(CODE_ROOT, "scripts", "browser-window.cjs")] } };
  writeFileSync(path, JSON.stringify(config, null, 2), "utf8");
  return path;
}

// The installed Google Chrome. Its profile is kept apart from the older Edge one (.browser-profile): a browser
// should not open a profile another browser created.
export const BROWSER_CHANNEL = "chrome";
export const BROWSER_PROFILE_DIR = ".browser-profile-chrome";

export function browserArgs(root, { outputDir, uiPort, handoverFile } = {}) {
  // A persistent profile keeps board logins between runs. The agent's browser never reaches this UI, where the
  // user approves each final submit. Playwright MCP runs inside scripts/browser-mcp.mjs, which keeps the window usable
  // for the user: no fixed page size, and normal file choosers once the UI server writes handoverFile.
  const port = Number(uiPort) || 4200;
  return [
    join(CODE_ROOT, "scripts", "browser-mcp.mjs"),
    ...(handoverFile ? ["--handover-file", handoverFile] : []),
    "--config",
    browserConfigPath(root),
    "--browser",
    BROWSER_CHANNEL,
    "--snapshot-mode",
    "none",
    "--user-data-dir",
    join(root, BROWSER_PROFILE_DIR),
    "--output-dir",
    outputDir ?? join(root, ".playwright-output"),
    "--blocked-origins",
    [`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`].join(";"),
  ];
}

/**
 * The command the agent CLI runs when it ends a turn, so the UI server can ask the user on Telegram (scripts/agent-turn.mjs).
 * Forward slashes and double quotes read the same in cmd.exe and in the Git Bash that Claude Code runs hooks with.
 */
function turnHookCommand(agent, event, { port, token }) {
  const quote = path => `"${path.replace(/\\/g, "/")}"`;
  return [quote(process.execPath), quote(join(CODE_ROOT, "scripts", "agent-turn.mjs")), agent, event, String(Number(port) || 4200), workerToken(token)].join(" ");
}

/** Claude Code settings with the turn hooks; they only report to the UI server and never block or change what the agent does. */
function claudeHookSettings(configDir, notify) {
  const path = join(configDir, "claude-hooks.json");
  const command = event => [{ hooks: [{ type: "command", command: turnHookCommand("claude", event, notify), timeout: 10 }] }];
  writeFileSync(path, JSON.stringify({ hooks: { Stop: command("stop"), Notification: command("notification") } }, null, 2), "utf8");
  return path;
}

/** Names of the MCP servers in the user's own Codex config.toml; only plain names, which a -c path can spell. */
function userCodexMcpServers() {
  let text;
  try {
    text = readFileSync(join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml"), "utf8");
  } catch {
    return [];
  }
  const names = [...text.matchAll(/^[ \t]*\[[ \t]*mcp_servers[ \t]*\.[ \t]*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([A-Za-z0-9_-]+))/gm)]
    .map((match) => match[1] ?? match[2] ?? match[3]);
  return [...new Set(names)].filter((name) => /^[A-Za-z0-9_-]+$/.test(name));
}

/**
 * The user's own Codex brings other browsers: its plugins (chrome, browser, computer-use) and the desktop app's
 * node_repl server drive the user's everyday Chrome, where screenshots never reach workDir/browser and the UI origin is
 * not blocked. Sessions from this UI get only the project's Playwright browser, as --strict-mcp-config does for Claude.
 * Codex ignores an unknown feature name but refuses to start when a -c path names an MCP server it has no command for,
 * so only servers listed in the user's config.toml are switched off.
 */
function codexIsolationArgs() {
  const features = ["plugins", "apps", "browser_use", "computer_use", "node_repl"].flatMap((name) => ["-c", `features.${name}=false`]);
  const servers = userCodexMcpServers()
    .filter((name) => name !== "playwright")
    .flatMap((name) => ["-c", `mcp_servers.${name}.enabled=false`]);
  return [...features, ...servers];
}

/** Antigravity loads these files from the terminal's workspace. Preserve any independently configured entries. */
function writeAntigravityConfig(path, group, name, entry, ownsEntry) {
  const config = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const entries = group ? (config[group] ??= {}) : config;
  if (Object.hasOwn(entries, name) && !ownsEntry(entries[name])) {
    throw new Error(`Google Antigravity 的配置 ${path} 已有同名设置（${name}）。`);
  }
  entries[name] = entry;
  const json = JSON.stringify(config, null, 2) + "\n";
  if (!existsSync(path) || readFileSync(path, "utf8") !== json) writeFileSync(path, json, "utf8");
}

function antigravityEnvironment(root, { workspace = root, browser = true, outputDir, uiPort, handoverFile, notifyToken } = {}) {
  const configDir = join(workspace, ".agents");
  mkdirSync(configDir, { recursive: true });
  const hookScript = join(CODE_ROOT, "scripts", "agent-turn.mjs");
  const hook = event => ({
    command: [process.execPath, hookScript].map(path => `"${path.replace(/\\/g, "/")}"`).join(" ") + ` antigravity ${event}`,
    timeout: 10,
  });
  writeAntigravityConfig(join(configDir, "hooks.json"), null, "auto-job", {
    PreToolUse: [{ matcher: "*", hooks: [hook("tool")] }],
    Stop: [hook("stop")],
  }, entry => entry?.Stop?.[0]?.command?.endsWith('/scripts/agent-turn.mjs" antigravity stop'));
  const browserScript = join(CODE_ROOT, "scripts", "browser-mcp.mjs");
  writeAntigravityConfig(join(configDir, "mcp_config.json"), "mcpServers", "playwright", {
    command: process.execPath,
    args: [browserScript, "--antigravity-session"],
    disabled: !browser,
  }, entry => entry?.args?.[1] === "--antigravity-session" && entry.args[0] === browserScript);
  return {
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    AUTO_JOB_AGY_SESSION: browser ? "browser" : "screening",
    AUTO_JOB_AGY_BROWSER_ARGS: browser ? JSON.stringify(browserArgs(root, { outputDir, uiPort, handoverFile }).slice(1)) : "",
    AUTO_JOB_AGY_NOTIFY_TOKEN: notifyToken ? workerToken(notifyToken) : "",
    AUTO_JOB_AGY_PORT: String(Number(uiPort) || 4200),
  };
}

export function agentArgs(agent, root, { browser = true, outputDir, uiPort, handoverFile, applicationToken, sessionToken, notifyToken } = {}) {
  if (agent === "antigravity") return ["--mode", "accept-edits"];
  if (agent === "claude") {
    const configDir = join(root, ".agent");
    mkdirSync(configDir, { recursive: true });
    const configPath = join(configDir, browser ? "claude-mcp.json" : "claude-mcp-screening.json");
    const config = { mcpServers: browser ? { playwright: { command: process.execPath, args: browserArgs(root, { outputDir, uiPort, handoverFile }) } } : {} };
    writeFileSync(configPath, JSON.stringify(config, null, 2), "utf8");
    const hooks = notifyToken ? ["--settings", claudeHookSettings(configDir, { port: uiPort, token: notifyToken })] : [];
    // --mcp-config and --allowedTools take several values, so a single-value flag must follow them.
    return [
      "--mcp-config",
      configPath,
      "--strict-mcp-config",
      // Claude in Chrome would drive the user's own Chrome beside the Playwright browser.
      "--no-chrome",
      "--allowedTools",
      browser ? "mcp__playwright,Bash(node scripts/jobs.mjs:*),Bash(node scripts/applications.mjs:*),Bash(node scripts/accounts.mjs:*)" : "Bash(node scripts/jobs.mjs:*)",
      ...hooks,
      "--permission-mode",
      "auto",
    ];
  }

  // Codex adds the turn's JSON as the last argument of this program.
  const notify = notifyToken ? ["-c", `notify=[${[process.execPath, join(CODE_ROOT, "scripts", "agent-turn.mjs"), "codex", "turn",
    String(Number(uiPort) || 4200), workerToken(notifyToken)].map(arg => `'${arg}'`).join(",")}]`] : [];

  // A screening session has no browser context and never resumes an earlier conversation.
  if (!browser) return ["--no-alt-screen", ...codexIsolationArgs(), ...notify, "--approve-for-me"];

  // TOML literal strings (single quotes) need no escaping, so Windows paths pass through untouched.
  const tomlArgs = browserArgs(root, { outputDir, uiPort, handoverFile })
    .map((arg) => `'${arg}'`)
    .join(",");
  return [
    "--no-alt-screen",
    ...codexIsolationArgs(),
    "-c",
    `mcp_servers.playwright.command='${process.execPath}'`,
    "-c",
    `mcp_servers.playwright.args=[${tomlArgs}]`,
    "-c",
    "mcp_servers.playwright.startup_timeout_sec=60",
    ...notify,
    // Codex drops every variable named like *TOKEN* from the commands it runs. Hand back only this session's short-lived
    // tokens, so `applications.mjs` and `accounts.mjs` can prove which session they are; other secrets stay filtered.
    ...(applicationToken ? ["-c", `shell_environment_policy.set.AUTO_JOB_APPLICATION_TOKEN='${workerToken(applicationToken)}'`] : []),
    ...(sessionToken ? ["-c", `shell_environment_policy.set.AUTO_JOB_SESSION_TOKEN='${workerToken(sessionToken)}'`,
      "-c", `shell_environment_policy.set.AUTO_JOB_UI_PORT='${Number(uiPort) || 4200}'`] : []),
    // Account and application helpers need to reach the authenticated UI API on loopback.
    ...(sessionToken || applicationToken ? ["-c", "sandbox_workspace_write.network_access=true"] : []),
    "--sandbox", "workspace-write", "--ask-for-approval", "on-request",
  ];
}

/** Session and worker tokens are UUIDs; anything else must never reach a TOML string or a command line. */
function workerToken(token) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(token))) throw new Error("无效的投递会话授权。");
  return token;
}

function quoteForCmd(arg) {
  return arg === "" || /[\s&|<>^(),;=']/.test(arg) ? `"${arg}"` : arg;
}

/** A command line for child_process.spawn; a .cmd shim needs cmd.exe. */
function spawnCommand(executable, args, extra = {}) {
  if (SHELL_EXTENSIONS.includes(extname(executable).toLowerCase())) {
    const commandLine = [executable, ...args].map(quoteForCmd).join(" ");
    return { executable, file: process.env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c", `"${commandLine}"`], verbatim: true, ...extra };
  }
  return { executable, file: executable, args, verbatim: false, ...extra };
}

/**
 * A one-off command (such as `--version` or `update`) for child_process.spawn, run with the same executable that
 * sessions use. Returns undefined when the agent is not installed. The project's own Codex is not updated by
 * `codex update` (which cannot tell how it was installed) but by npm, inside this folder.
 */
export function buildCommand(agent, args) {
  const executable = agentExecutable(agent);
  if (!executable) {
    return undefined;
  }
  const isProjectCodex = agent === "codex" && executable.toLowerCase().startsWith(PROJECT_BIN.toLowerCase());
  if (isProjectCodex && args.length === 1 && args[0] === "update") {
    const npm = findExecutable("npm");
    return npm
      ? spawnCommand(npm, ["install", `${PROJECT_CODEX_PACKAGE}@latest`, "--save-exact", "--no-audit", "--no-fund"], { cwd: CODE_ROOT })
      : undefined;
  }
  return spawnCommand(executable, args);
}

/** The file and arguments to hand node-pty, or undefined when the agent is not installed. */
export function buildLaunch(agent, root, prompt, options = {}) {
  const executable = agentExecutable(agent);
  if (!executable) {
    return undefined;
  }

  const args = agentArgs(agent, root, options);
  const extra = agent === "antigravity" ? { env: antigravityEnvironment(root, options) } : {};
  if (prompt) {
    if (agent === "antigravity") args.push("--prompt-interactive");
    args.push(prompt);
  }

  if (SHELL_EXTENSIONS.includes(extname(executable).toLowerCase())) {
    // A .cmd shim needs cmd.exe; /s plus the outer quotes keep cmd from stripping the inner ones.
    const commandLine = [executable, ...args].map(quoteForCmd).join(" ");
    return { file: process.env.ComSpec ?? "cmd.exe", args: `/d /s /c "${commandLine}"`, ...extra };
  }
  return { file: executable, args, ...extra };
}
