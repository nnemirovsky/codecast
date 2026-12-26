// The real `cast` against a stub server: a live flow's switches, `flow publish`
// and the Slack verbs act on the calling session's own team, "Acme", while its
// person has "Home" open.
// Run (from packages/cli): bun test src/flowSlackWorkspace.cli.test.ts
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const ACME = "k57teamacmeaaaaaaaaaaaaaaaaaaaaa";
const HOME = "k57teamhomeaaaaaaaaaaaaaaaaaaaaa";

async function cast(argv: string[], opts: { workspace?: string | null; featuresIn?: string } = {}) {
  const { workspace = `team:${ACME}`, featuresIn = ACME } = opts;
  const calls: Array<{ path: string; body: any }> = [];
  const features = (id: string) => ({ line: id === featuresIn, chat: id === featuresIn });
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch: async (req) => {
      const at = new URL(req.url).pathname;
      calls.push({ path: at, body: structuredClone(await req.json().catch(() => ({}))) });
      if (at === "/cli/teams") return Response.json({ teams: [{ _id: ACME, name: "Acme", features: features(ACME) }, { _id: HOME, name: "Home", features: features(HOME) }], active_team_id: HOME, user_id: "u1" });
      if (at === "/cli/workflows/workspace-facts") return Response.json({ workspace });
      if (at === "/cli/chat/slack/status") return Response.json({ installation: null, links: [] });
      if (at === "/cli/flow/live/hold") return Response.json({ hold: { until: Date.now() + 5_400_000, why: "a test" } });
      if (at === "/cli/workflows/upsert") return Response.json({ updated: false });
      return Response.json({});
    },
  });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "flow-slack-workspace-"));
  try {
    fs.mkdirSync(path.join(home, ".codecast"));
    fs.writeFileSync(path.join(home, ".codecast", "config.json"), JSON.stringify({ auth_token: "test-token", convex_url: `http://127.0.0.1:${server.port}` }));
    const repo = path.join(home, "repo");
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo, "probe.cast"), `digraph probe {\n  graph [goal="A probe"]\n  start [shape=Mdiamond]\n  exit [shape=Msquare]\n  work [label="Work", prompt="Do it"]\n  start -> work -> exit\n}\n`);
    const child = Bun.spawn([process.execPath, "--no-env-file", path.join(import.meta.dir, "main.ts"), ...argv], {
      cwd: repo, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 40_000, killSignal: "SIGKILL",
      env: { PATH: process.env.PATH!, HOME: home, NODE_ENV: "test", CODECAST_NO_AUTOSTART: "1", CODECAST_CWD: repo, CODECAST_SESSION_ID: "s1" },
    });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, text: out + err, sent: (route: string) => calls.filter((c) => c.path === route).map((c) => c.body) };
  } finally {
    server.stop(true);
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const TEAM_VERBS: Array<{ argv: string[]; route: string }> = [
  { argv: ["flow", "hold", "90m", "a test"], route: "/cli/flow/live/hold" },
  { argv: ["flow", "unhold"], route: "/cli/flow/live/unhold" },
  { argv: ["flow", "bar", "--off"], route: "/cli/flow/live/bar" },
  { argv: ["flow", "on"], route: "/cli/flow/live/on" },
  { argv: ["flow", "off"], route: "/cli/flow/live/off" },
  { argv: ["chat", "slack", "ls"], route: "/cli/chat/slack/status" },
];

for (const { argv, route } of TEAM_VERBS) {
  const name = `cast ${argv.slice(0, argv[0] === "chat" ? 3 : 2).join(" ")}`;
  test.concurrent(`${name} acts on the session's own team, not the one its person has open`, async () => {
    const r = await cast(argv);
    expect(r.sent(route).map((b) => b.team_id)).toEqual([ACME]);
  }, 60_000);

  test.concurrent(`${name} does nothing when the session's workspace cannot be read, and offers only teams`, async () => {
    const r = await cast(argv, { workspace: null });
    expect([r.code, r.sent(route)]).toEqual([1, []]);
    expect(r.text).toContain(`could not be read. Pass --team <name|id>:\n  Acme  ${ACME}\n  Home  ${HOME}`);
    expect(r.text).not.toContain("personal  your own workspace");
  }, 60_000);
}

test.concurrent("--team still names another team for a live flow's switch", async () => {
  const r = await cast(["flow", "off", "--team", "Home"]);
  expect(r.sent("/cli/flow/live/off").map((b) => b.team_id)).toEqual([HOME]);
}, 60_000);

test.concurrent("cast flow publish checks Flows on the team it publishes to", async () => {
  const on = await cast(["flow", "publish", "probe.cast"]);
  expect(on.text).not.toContain("not enabled");
  expect(on.sent("/cli/workflows/upsert").map((b) => b.publish)).toEqual([{ workspace: "team", team_id: ACME }]);
  // On only in the team its person has open: the session's own team has no pool to join.
  const off = await cast(["flow", "publish", "probe.cast"], { featuresIn: HOME });
  expect([off.code, off.sent("/cli/workflows/upsert")]).toEqual([1, []]);
  expect(off.text).toContain("Flows is not enabled for this team");
}, 90_000);
