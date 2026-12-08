# First boot on the tenant's network

A hub leaves here already installed and not enrolled. SSH is off. The customer connects the fitted Pi 5-compatible PoE HAT to a suitable powered switch or injector; see [hardware.md](hardware.md). Nothing here opens a port on their router, and nothing here is a remote shell.

The customer supplies a hostname, matching certificate chain and unencrypted private key before provisioning. They must arrange DNS to the hub and certificate trust on browsers and floor machines. Never bypass a certificate warning. A customer CA must also be trusted by the floor's Node runtime. Certificate renewal and DNS are the customer's responsibility. The hub serves HTTPS on port 7420 when configured with `SWITCHBOARD_TLS_CERT` and `SWITCHBOARD_TLS_KEY`. Existing installations without these settings still use HTTP and must not be used for setup on an untrusted network.

Provisioning stops the hub and clears the preparation network's first-boot observations before shipment; the enabled service starts on the next boot. It does not erase the setup token or other data. Setup and enrollment state persists across a restart. The browser keeps an unfinished setup token in session storage so a refresh in the same tab can resume; the token is removed after completion. An expired setup link can be replaced locally with a keyboard and screen using `sudo switchboard-hub setup-link --host <customer-hostname>`; it cannot be regenerated after an owner exists. An expired or spent install code requires a new code from the provider.

The hub keeps device names and addresses. The provider receives the phase, a list of issue codes, and a count of each kind of device. Mail is written from those, plus the contact name and address already stored for the tenant.

## 1. Power and the cable

Raspberry Pi OS boots. `switchboard-hub.service` waits for `network-online.target`, then starts as the user `switchboard` and listens on port 7420.

If the cable has no address yet, the run records **power** and the issue `no_link`, and tries again. It cannot email anyone until it can reach the provider. If no power light comes on, check the PoE source, port budget and cable; the hub cannot send an alert when unpowered. LED behavior depends on the Pi and HAT, and is not a setup-progress indicator.

## 2. Power

The install run records **power**. This happens once, the first time the process looks.

## 3. Link

When the Ethernet port has a global IPv4 address, the run records **link**. No gateway is the issue `no_gateway`.

## 4. First scan

The hub reads its neighbour table (`ip neigh`) and, when Avahi is installed, multicast DNS for a few seconds. It then tries port 7420 on those neighbours only, to notice another Switchboard hub. It does not walk the subnet.

To disable device discovery before shipment, pass `--no-discovery` to provisioning. The hub still checks its own address and gateway but does not browse mDNS, read neighbours, or probe other devices. In that mode it cannot detect another hub. Discovery is not continuous and its absence of results does not prove a device is absent.

Each device is one of: router (the default gateway), computer, printer, phone, tablet, media, speaker, storage, other hub, or unknown. A neighbour that has not said what it is stays unknown. The hub itself is left out.

The run records **scan**. If `ip` or Avahi is missing, the issue is `scan_limited` or `mdns_quiet`. Those do not by themselves hold setup back.

## 5. Reach

The hub calls the provider's `/_health`. On an answer it records **reach**. A DNS resolution error is `dns_error`; other failures, including firewall or TLS errors, are `provider_unreachable`. A clock more than five minutes off the provider's, or a clock set before 2024, is `clock_off`. A disk with under 1 GB free is `disk_low`. On a Pi, the hub also checks the thermal sensor and `vcgencmd get_throttled` when available: current undervoltage and temperatures at or above 80°C are warnings, as is an unavailable hardware check. These checks do not prove the PoE source is sufficient.

## 6. Ready

With a scan done and the provider answering (or no provider configured, on a bench), the run records **ready**. The setup wizard at the link on the card shows the events so far, the issues, and the devices, with their names. That page still needs the one-time setup token.

## 7. Second scan

About 45 seconds later the hub looks once more, because the neighbour table is often empty in the first seconds. After this second pass it stops looking. This is not a continuous scan. If those two passes saw no computer and no tablet, the note is `no_computer`.

## 8. Mail starts

**With a box token.** Prepare a box on the tenant's page, and pass the token to `provision-pi.sh --ship`. The token is not an install code. On each look, until the hub enrols, it calls `POST /api/hub/arrive` with the token and the install report. mail-bot emails `contact_email`.

The install code must belong to the same tenant as the box token. The provider checks both in the code-spending transaction. Upgrade the provider before shipping this version: the hub refuses to spend a code against an older provider that cannot confirm support for box binding. This binds the prepared box to a tenant, not a physical identity attestation.

**Without a box token.** The provider does not know which tenant the Pi belongs to until the install code is used. Mail starts at the first check-in after enrolment, which is the next step.

mail-bot sends when the report changes, and again every 24 hours while setup is unfinished. A failed send is tried on the next report. With no mailbox set on the backend (`SMTP_URL`, or `SMTP_HOST`/`SMTP_USER`/`SMTP_PASS`), the letter is stored and not sent.

A second hub on the same network is `second_hub`. Setup does not count as finished while that, or any other blocking issue, is open.

## 9. Enrol

The customer opens the link, enters the install code, and the hub records **enrol**. Check-ins take over from arrive. The check-in still carries the version and the two counts, and now also the install report.

## 10. Owner

The customer creates the owner account. The hub records **owner**. The setup token is spent.

## 11. Complete

When there is an owner and no blocking issue, the run records **complete**. mail-bot sends one letter, "Switchboard is set up", and stops. A blocking issue that shows up later steps the phase back, and the progress letters resume until it is clear again.

The wizard confirms whether the new owner session can be read and points to **Add a floor**. A created owner account does not imply that updates have finished or that every connectivity check passed.

## What the letters say

Progress: where the run is, how many of each kind of device it saw, and the text of each open issue. The last letter says setup is finished and that the messages stop.

## Blocking and not

Blocking, mail continues: `no_link`, `no_gateway`, `network_check_failed`, `clock_off`, `disk_low`, `provider_unreachable`, `dns_error`, `second_hub`, `setup_expired`, `setup_missing`.

Noted, and mail can stop once the owner exists: `scan_limited`, `mdns_quiet`, `no_computer`, `temperature_high`, `power_low`, `hardware_unknown`.
