// The lead: the one member of staff the Conversation tab talks to, and the
// staff who apply changes (the lead's orders to them always wait for sign-off).
// Both are the owner's choices, kept in meta as agent ids.

export class Lead {
  constructor(db) {
    this.q = {
      get: db.prepare("SELECT value FROM meta WHERE key = ?"),
      put: db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value"),
      clear: db.prepare("DELETE FROM meta WHERE key = ?"),
    };
  }

  // { agentId } or null. The agent may not be reported at the moment.
  get() {
    const agentId = this.q.get.get("lead_agent")?.value;
    return agentId ? { agentId } : null;
  }

  set(agentId) {
    if (agentId === null) this.q.clear.run("lead_agent");
    else this.q.put.run("lead_agent", agentId);
  }

  appliesChanges() {
    try {
      const ids = JSON.parse(this.q.get.get("applies_changes")?.value ?? "[]");
      return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
    } catch {
      return [];
    }
  }

  setAppliesChanges(ids) {
    this.q.put.run("applies_changes", JSON.stringify(ids));
  }
}
