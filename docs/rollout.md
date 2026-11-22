# Release board

What the 7–10 pilot sites are promised is release 1.0, written out in [pilot.md](pilot.md). Each release after that is a target. None of them is part of the pilot box.

```text
1.0 Pilot box  →  1.1 Direct the session  →  1.2 Routines and alerts  →  1.3 The rest of the computer
```

## 1.0 Pilot box

The cut line for the 7–10. The hub is a Raspberry Pi 5 we supply, with a PoE HAT, a 512 GB M.2 2242 NVMe, and a wall mount that carries two 0.98 in banner OLEDs and one 67 mm × 28 mm 4-pin OLED. The panels show hub status only. Linux floors install from the Staff page. A Mac or Windows computer checks in, shows its Claude Code sessions and subagents, and follows the hub’s version. Details, the parts list, and the ship gates are in [pilot.md](pilot.md).

Left for later:

- Instructions, start over, and pull off the job for a discovered Claude Code session.
- The same orders on a Mac or Windows floor. Those floors are report-only.
- Launchd jobs and Windows services.
- Claude routines as subcontractors.
- Email or push when a hub goes quiet.
- HTTPS on the Staff page.
- A second hub on the same network.

## 1.1 Direct the session

A floor can pass instructions, start over, and pull off the job to a discovered Claude Code session. Linux first, then Mac and Windows.

The permission model has to be decided before this starts: how a floor starts or messages a session, and what it is allowed to do. That is the open Direction item in the README.

Left for later: routines, alerts, HTTPS, launchd and Windows services, a second hub on one network.

## 1.2 Routines and alerts

- Claude routines join as subcontractors after a live fire against claude.ai. The connector is built; the live check still needs a real routine API token. A test against a stand-in is not this release.
- A quiet hub raises an email. The console already shows the alert.
- The Staff page can be served over local HTTPS, so a browser on the customer’s network can trust `adsumus.local`.

Left for later: launchd and Windows services, and a second hub on one network.

## 1.3 The rest of the computer

- Launchd jobs on a Mac, and Windows services, show up for the same staff-or-equipment review that Linux systemd services already have.
- Two hubs on one network no longer both answer to `adsumus.local`. The pilot boxes already carry the 512 GB 2242 NVMe, the PoE HAT, and the three OLEDs.
