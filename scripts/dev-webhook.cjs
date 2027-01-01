const { spawnSync } = require("node:child_process");
const dotenv = require("dotenv");

// Read local settings without passing unrelated app credentials to ngrok.
const local = {};
dotenv.config({ path: [".env.local", ".env"], processEnv: local });

const domain = (process.env.NGROK_DOMAIN ?? local.NGROK_DOMAIN ?? "").trim();
if (domain && /[:/?#@\\\s]/.test(domain)) {
  console.error("NGROK_DOMAIN must be a hostname only, without a scheme, port or path.");
  process.exit(1);
}

const args = domain ? ["http", `--url=${domain}`, "3000"] : ["http", "3000"];
const result = spawnSync("ngrok", args, { stdio: "inherit" });

if (result.error) {
  console.error(
    result.error.code === "ENOENT"
      ? "ngrok was not found. Install the ngrok CLI and add it to your PATH."
      : result.error.message
  );
}
process.exitCode = result.status ?? 1;
