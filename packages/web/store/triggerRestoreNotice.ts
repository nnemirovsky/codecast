import { toast } from "sonner";
import { tActive } from "@codecast/shared/i18n";

/** A restore that leaves a schedule paused (its time passed, or it was paused already) says so: it will not run until resumed. */
export function noticeRestorePaused(): void {
  toast(tActive("Restored, and paused. Resume runs it"), { id: "trigger-restore-paused" });
}
