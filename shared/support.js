// What remote support may do at each level. Both the backend and the hub
// check every request against this list on their own, so neither has to
// trust the other.
//
//   view  read the Staff page as the owner sees it
//   act   also give instructions and change staff profiles
//
// Never, at any level: sign-offs, accounts, adding floors, diagnostics,
// setup, or remote support itself.

export const LEVELS = ["view", "act"];
export const MINUTES = [30, 60, 240];

const VIEW = new Set(["GET /api/agents", "GET /api/floors", "GET /api/commands", "GET /api/site", "GET /api/me"]);
const ACT = new Set([...VIEW, "POST /api/commands", "POST /api/profile"]);

export function allowed(level, method, path) {
  const key = `${method} ${path}`;
  if (level === "act") return ACT.has(key);
  if (level === "view") return VIEW.has(key);
  return false;
}
