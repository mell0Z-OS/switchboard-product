# Handoff: build the Conversation tab

Written 8 December 2026 at the end of the design session. Pick up from here
on any machine or Claude account.

## Where things are

- Repo `mellonbot/switchboard`, branch **`feat/conversation-tab`** (from
  `main` at `1f75eef`). It holds only documents so far:
  - Spec (approved by Ethan): `docs/superpowers/specs/2026-12-08-conversation-tab-design.md`
  - Plan (11 tasks): `docs/superpowers/plans/2026-12-08-conversation-tab.md`
  - Parked spec, not to be built yet: `docs/superpowers/specs/2026-11-25-threads-and-lenses-design.md`
- Nothing has been built. Start at Task 1.

## What Ethan decided

- The Conversation tab is mostly Ethan **asking the lead (the chief of staff)
  questions** and **telling it what to do; it delegates**. Ethan does not pick
  staff or write orders.
- **Between staff** = watching handoffs that already happen (reports, orders,
  proposals, decisions, status) shown as a conversation. Staff do not message
  each other.
- Built **into the product** with a generic "lead" setting, not lab-only.
- The lead's orders to staff who **apply changes** (the operator) **always
  wait for Ethan's sign-off.**
- Order of the four 8 December requests: (1) this Conversation tab, which also
  covers moving the chief of staff's orders to staff; (2) a clearer view of
  what has already happened; (3) a local-model-or-cloud label on every task;
  then (4) the parked threads-and-lenses **Dev testing** tab, which is shown
  only on pilot hubs, reached from a "Powered by Mell0Z" footer link, with a
  feedback drawer for ~10 pilot customers. Two questions for Ethan are open at
  the top of that spec.

## Recommended way to build

Subagent-driven (superpowers:subagent-driven-development): a fresh
implementer per task and a reviewer after each. Tasks 4–8 depend tightly on
each other's names, and a mistake could let an order skip sign-off. **Ethan
chose subagent-driven** on 8 December; no need to ask again.

## Things to know before starting

- Run tests with `npm test --workspace hub` and `npm test --workspace floor`.
  Node ≥ 22.13.
- `~/switchboard-team` (team scripts, chief-of-staff instructions, reports)
  lives on **HQ** and is **not a git repo**. Task 11 changes it in place on HQ
  only after a hub and floor release carrying Tasks 1–10 is installed there.
  Back it up to `~/switchboard-team/backups/` first. Run `hostname` before
  touching anything (expect `HQ`).
- HQ's floor config is `~/.config/switchboard/floor.json` on HQ: every team
  role is an agent with unit `team-<role>` and direct hook
  `bin/dispatch <role>`.
- Another branch, **`feat/hub-screens`** (the three OLED screens), is in
  progress and **not pushed** on the laptop it was started on. It touches
  `hub/src/app.js` (adds `GET /api/display`) and `hub/src/display.js`, and adds
  no migration. Expect a small merge in `app.js` whichever lands second.
- Ethan's house rules: code moves through GitHub, never `scp`; one clone per
  repo per machine at `~/Projects/<repo>`; commit messages end with the
  co-author line; never merge a PR yourself.

## Prompt to start the next session

> Read `docs/superpowers/handoffs/2026-12-08-conversation-tab.md` on branch
> `feat/conversation-tab` of mellonbot/switchboard, then the spec and plan it
> names. Build the plan subagent-driven (superpowers:subagent-driven-development),
> from Task 1. Stop before Task 11 (HQ team scripts) and check with me.
