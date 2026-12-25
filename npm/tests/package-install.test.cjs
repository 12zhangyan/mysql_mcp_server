"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const manifest = require("../../package.json");
const { virtualenvPython } = require("../lib/launcher.cjs");

function checked(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
    ...options,
  });
  assert.equal(
    result.status,
    0,
    `${command} ${args.join(" ")} failed\n${result.error || ""}\n${
      result.stdout || ""
    }\n${result.stderr || ""}`,
  );
  return result;
}

// `npm run` exports user config such as allow-scripts as npm_config_* variables;
// npm 11 rejects that one as a flag in project installs. These use --ignore-scripts.
const npmEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => name.toLowerCase() !== "npm_config_allow_scripts",
  ),
);

function runNpm(args, options = {}) {
  const npmOptions = { env: npmEnv, ...options };
  return process.platform === "win32"
    ? checked(
        process.env.ComSpec || "cmd.exe",
        ["/d", "/s", "/c", "npm.cmd", ...args],
        npmOptions,
      )
    : checked("npm", args, npmOptions);
}

test(
  "packed npm artifact installs and bootstraps the bundled Python wheel",
  { timeout: 300_000 },
  () => {
    const root = path.resolve(__dirname, "..", "..");
    const temporary = fs.mkdtempSync(
      path.join(os.tmpdir(), "mysql-mcp-npm-install-"),
    );
    try {
      const packed = runNpm(["pack", "--pack-destination", temporary], {
        cwd: root,
      });
      const filename = packed.stdout.trim().split(/\r?\n/).at(-1);
      assert.match(filename, /\.tgz$/);
      const tarball = path.join(temporary, filename);
      runNpm(["install", "--prefix", temporary, "--ignore-scripts", tarball]);

      const publicShim = path.join(
        temporary,
        "node_modules",
        ".bin",
        process.platform === "win32"
          ? "readonly-db-mcp.cmd"
          : "readonly-db-mcp",
      );
      assert.ok(fs.existsSync(publicShim));
      const shimVersion = checked(publicShim, ["--launcher-version"], {
        shell: process.platform === "win32",
      });
      assert.equal(shimVersion.stdout.trim(), manifest.version);

      const launcher = path.join(
        temporary,
        "node_modules",
        manifest.name,
        "npm",
        "bin",
        "mysql-mcp-server-readonly.cjs",
      );
      const version = checked(process.execPath, [launcher, "--launcher-version"]);
      assert.equal(version.stdout.trim(), manifest.version);

      const runtimeCache = path.join(temporary, "runtime-cache");
      // MCP clients start the server in the user's project. Modules there that
      // share a name with ones the bootstrap or server imports must not load.
      const project = path.join(temporary, "project");
      fs.mkdirSync(project);
      for (const name of ["venv", "pip", "sqlglot", "anyio"]) {
        fs.writeFileSync(
          path.join(project, `${name}.py`),
          `raise SystemExit("${name}.py from the working directory was imported")\n`,
        );
      }
      const firstRun = checked(process.execPath, [launcher], {
        cwd: project,
        input: "",
        timeout: 240_000,
        env: {
          ...process.env,
          MYSQL_MCP_NPM_CACHE_DIR: runtimeCache,
        },
      });
      assert.equal(firstRun.stdout, "", "bootstrap output leaked into MCP stdout");
      assert.match(firstRun.stderr, /Successfully installed/);

      const runtimePython = virtualenvPython(
        path.join(runtimeCache, manifest.version, "venv"),
      );
      assert.ok(fs.existsSync(runtimePython));
      const installed = checked(runtimePython, [
        "-c",
        "import mysql_mcp_server; print(mysql_mcp_server.__version__)",
      ]);
      assert.equal(installed.stdout.trim(), manifest.version);
      const studio = checked(process.execPath, [launcher, "studio", "--help"], {
        cwd: project,
        env: { ...process.env, MYSQL_MCP_NPM_CACHE_DIR: runtimeCache },
      });
      assert.match(studio.stdout, /--profiles-file/);
      assert.match(studio.stdout, /--no-browser/);
      checked(runtimePython, [
        "-c",
        "from importlib.resources import files; root = files('mysql_mcp_server') / 'studio_ui'; assert all((root / file).is_file() for file in ('index.html', 'studio.css', 'studio.js'))",
      ]);
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  },
);
