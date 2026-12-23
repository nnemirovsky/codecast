import { toast } from "sonner";
import { tActive } from "@codecast/shared/i18n";

/** A restore that finds the trigger's time already past leaves it paused, which the person would not guess from the row. */
export function noticeRestorePaused(): void {
  toast(tActive("Paused: its time passed. Resume runs it now"), { id: "trigger-restore-paused" });
}
