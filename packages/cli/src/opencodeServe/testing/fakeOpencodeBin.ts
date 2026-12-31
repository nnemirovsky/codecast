// The `opencode` binary of the tests: `opencode serve --hostname H --port P` starts the fake 2.x server (fakeServe.ts)
// with the password from the environment and says where it listens, as OpenCode does. `--version` answers 2.5.1.
// FAKE_OPENCODE_ENV_OUT names a file that gets the whole environment the child was given.
// FAKE_OPENCODE_PASSWORD_OUT names a file the child writes the password it was given to, so a test can read what the
// real one would hold; FAKE_OPENCODE_ARGV_OUT names a file that gets the argv.
import * as fs from "node:fs";
import { startFakeServe } from "./fakeServe.js";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log(process.env.FAKE_OPENCODE_VERSION ?? "2.5.1");
  process.exit(0);
}
if (process.env.FAKE_OPENCODE_ARGV_OUT) fs.writeFileSync(process.env.FAKE_OPENCODE_ARGV_OUT, JSON.stringify(args));
const password = process.env.OPENCODE_SERVER_PASSWORD ?? "";
if (process.env.FAKE_OPENCODE_PASSWORD_OUT) fs.writeFileSync(process.env.FAKE_OPENCODE_PASSWORD_OUT, `${password}|${process.env.OPENCODE_PASSWORD ?? ""}`);
if (process.env.FAKE_OPENCODE_ENV_OUT) fs.writeFileSync(process.env.FAKE_OPENCODE_ENV_OUT, JSON.stringify(process.env));
const server = startFakeServe({ password });
console.log(`opencode server listening on ${server.url}`);
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => { server.stop(); process.exit(0); });
setInterval(() => {}, 1 << 30);
