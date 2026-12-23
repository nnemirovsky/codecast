import { triggerRunCanWrite } from "@codecast/shared/contracts/triggerAgent";
import { ShortcutTooltip } from "../KeyboardShortcutsHelp";

/** "read-only" beside a trigger whose spawned runs cannot change anything: the trigger says so or its definition does. */
export function TriggerReadOnlyChip({ task, hint }: { task: Parameters<typeof triggerRunCanWrite>[0]; hint?: string }) {
  if (triggerRunCanWrite(task)) return null;
  return (
    <ShortcutTooltip label="Read-only run — investigates and reports, changes nothing" hint={hint}>
      <span className="px-1.5 py-px rounded border font-medium border-sol-cyan/40 text-sol-cyan/90 bg-sol-cyan/10">
        read-only
      </span>
    </ShortcutTooltip>
  );
}
