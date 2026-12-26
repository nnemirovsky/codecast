// Whose a machine is: the one ownership test every device-targeted write uses, and every reader that says whether such
// a write would be accepted (deployTargetsState's can_rollback). A leaf, so readers take it without startQueue's graph.
import type { Id } from "../_generated/dataModel";

/** The user's own device row by device id, or null. */
export async function ownDevice(ctx: { db: any }, userId: Id<"users">, deviceId: string) {
  return await ctx.db
    .query("devices")
    .withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", deviceId))
    .first();
}

/**
 * Why a session without memory cannot go to this machine, or null when it can (or the session has memory, or no machine
 * is named). The machine says what it can do: its daemon reports `no_memory_launch` in its heartbeat settings, and a
 * machine that says nothing (an older Codecast, which has no code that reads the flag) cannot. Without this such a
 * machine would start the session with memory and answer with a plain success.
 */
export function noMemoryRefusal(device: { device_id?: string; label?: string; display_name?: string; settings?: { no_memory_launch?: boolean } } | null | undefined, noMemory: unknown, deviceId?: string | null): string | null {
  if (noMemory !== true || (!device && !deviceId)) return null;
  if (device?.settings?.no_memory_launch === true) return null;
  return `${device?.display_name || device?.label || deviceId} cannot start a session without memory yet, because its Codecast is too old. Update Codecast there and try again.`;
}

/** noMemoryRefusal for a machine named by its id (the user's own device row is read only for a session without memory). */
export async function noMemoryDeviceProblem(ctx: { db: any }, userId: Id<"users">, deviceId: string | null | undefined, noMemory: unknown): Promise<string | null> {
  if (noMemory !== true || !deviceId) return null;
  return noMemoryRefusal(await ownDevice(ctx, userId, deviceId), noMemory, deviceId);
}

/** `deviceId` as it came, or a throw with the refusal when a session without memory is sent to a machine that cannot start one. */
export async function noMemoryTarget<T extends string | null | undefined>(ctx: { db: any }, userId: Id<"users">, deviceId: T, noMemory: unknown): Promise<T> {
  const problem = await noMemoryDeviceProblem(ctx, userId, deviceId, noMemory);
  if (problem) throw new Error(problem);
  return deviceId;
}
