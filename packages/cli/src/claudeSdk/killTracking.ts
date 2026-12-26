// Every session id a conversation is tracked under, for a kill to clear.
//
// A fork's resume is tracked (resumeInFlight) under the id its command named, and the rebuild of a
// fork from an earlier message changes the session id while it starts. A kill then reads the new
// id from the conversation cache and the command, and clears the resume under that one, while the
// resume is still tracked under the old `forked-...` id: the kill finds nothing to end and the fork
// comes up beside it. So a kill clears the resume under every id the conversation has been known by,
// and under the ones the command carries.

/** The ids `cache` (session id to conversation id) holds for the conversation, and the ones given. */
export function sessionIdsOfConversation(cache: Record<string, string>, conversationId: string, ...given: Array<string | undefined>): string[] {
  const ids = new Set<string>();
  for (const [sessionId, conversation] of Object.entries(cache)) if (conversation === conversationId) ids.add(sessionId);
  for (const id of given) if (id) ids.add(id);
  return [...ids];
}
