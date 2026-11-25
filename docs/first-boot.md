# First boot on the tenant's network

A hub leaves here already installed, named `switchboard`, and not enrolled. SSH is off. The customer plugs the network cable into their router, then plugs in power. This is the order of what follows. Nothing here opens a port on their router, and nothing here is a remote shell.

The hub keeps device names and addresses. The provider receives the phase, a list of issue codes, and a count of each kind of device. Mail is written from those, plus the contact name and address already stored for the tenant.

## 1. Power and the cable

Raspberry Pi OS boots. `switchboard-hub.service` waits for `network-online.target`, then starts as the user `switchboard` and listens on port 7420.

If the cable has no address yet, the run records **power** and the issue `no_link`, and tries again. It cannot email anyone until it can reach the provider.

## 2. Power

The install run records **power**. This happens once, the first time the process looks.

## 3. Link

When the Ethernet port has a global IPv4 address, the run records **link**. No gateway is the issue `no_gateway`.

## 4. First scan

The hub reads its neighbour table (`ip neigh`) and, when Avahi is installed, multicast DNS for a few seconds. It then tries port 7420 on those neighbours only, to notice another Switchboard hub. It does not walk the subnet.

Each device is one of: router (the default gateway), computer, printer, phone, tablet, media, speaker, storage, other hub, or unknown. A neighbour that has not said what it is stays unknown. The hub itself is left out.

The run records **scan**. If `ip` or Avahi is missing, the issue is `scan_limited` or `mdns_quiet`. Those do not by themselves hold setup back.

## 5. Reach

The hub calls the provider's `/_health`. On an answer it records **reach**. No answer is `provider_unreachable`. A clock more than five minutes off the provider's, or a clock set before 2024, is `clock_off`. A disk with under 1 GB free is `disk_low`.

## 6. Ready

With a scan done and the provider answering (or no provider configured, on a bench), the run records **ready**. The setup wizard at the link on the card shows the events so far, the issues, and the devices, with their names. That page still needs the one-time setup token.

## 7. Second scan

About 45 seconds later the hub looks once more, because the neighbour table is often empty in the first seconds. After this second pass it stops looking. This is not a continuous scan. If those two passes saw no computer and no tablet, the note is `no_computer`.

## 8. Mail starts

**With a box token.** Prepare a box on the tenant's page, and pass the token to `provision-pi.sh --ship`. The token is not an install code. On each look, until the hub enrols, it calls `POST /api/hub/arrive` with the token and the install report. mail-bot emails `contact_email`.

**Without a box token.** The provider does not know which tenant the Pi belongs to until the install code is used. Mail starts at the first check-in after enrolment, which is the next step.

mail-bot sends when the report changes, and again every 24 hours while setup is unfinished. A failed send is tried on the next report. With no `SMTP_URL`, the letter is stored and not sent.

A second hub on the same network is `second_hub`. Setup does not count as finished while that, or any other blocking issue, is open.

## 9. Enrol

The customer opens the link, enters the install code, and the hub records **enrol**. Check-ins take over from arrive. The check-in still carries the version and the two counts, and now also the install report.

## 10. Owner

The customer creates the owner account. The hub records **owner**. The setup token is spent.

## 11. Complete

When there is an owner and no blocking issue, the run records **complete**. mail-bot sends one letter, "Switchboard is set up", and stops. A blocking issue that shows up later steps the phase back, and the progress letters resume until it is clear again.

## What the letters say

Progress: where the run is, how many of each kind of device it saw, and the text of each open issue. The last letter says setup is finished and that the messages stop.

## Blocking and not

Blocking, mail continues: `no_link`, `no_gateway`, `clock_off`, `disk_low`, `provider_unreachable`, `second_hub`, `setup_expired`, `setup_missing`.

Noted, and mail can stop once the owner exists: `scan_limited`, `mdns_quiet`, `no_computer`.
