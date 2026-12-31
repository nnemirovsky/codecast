import * as fs from "node:fs";
import * as path from "node:path";

/**
 * A rebuild ordered into a folder other than the one this SDK session runs in
 * (a folder move, ct-103570). Its transcript can't be resumed there, so the
 * daemon drops the binding and reconstitutes the session in the new folder.
 * The same folder by another spelling (a symlink) is not a move.
 */
export function resumeLeavesSdkFolder(bindingCwd: string | undefined, projectPath: unknown, forceReconstitute: boolean): boolean {
  if (!forceReconstitute || !bindingCwd || typeof projectPath !== "string" || !projectPath) return false;
  const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  return real(bindingCwd) !== real(projectPath);
}
