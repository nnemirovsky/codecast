// What an account switch says about the blocked sessions that stay on a provider profile: a session pinned to one
// restarts with the others and continues on its profile, never on the account. The web's toast and the command line say
// it with the same words, from the `on_profile` count the server answers (`accountSwitch.requestAccountSwitch`).

/** The clause that follows the count of sessions moved onto the account, or "" when none stays on a profile. */
export function keptOnProfileClause(kept: number | undefined): string {
  return kept && kept > 0 ? `, ${kept} on a provider profile will continue on ${kept === 1 ? "that profile" : "their profiles"}` : "";
}
