// A directory with an `opencode` that is the fake (fakeOpencodeBin.ts), for tests that start a server process.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export function fakeOpencode(version = "2.5.1"): { dir: string; binary: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "oc-fake-"));
  const binary = path.join(root, "opencode");
  const script = path.join(import.meta.dir, "fakeOpencodeBin.ts");
  fs.writeFileSync(binary, `#!/bin/sh\nFAKE_OPENCODE_VERSION=${version} exec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  return { dir: root, binary, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}
