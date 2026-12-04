# Hardware for Switchboard

Switchboard needs one hub per site and runs a small floor service on each machine whose agents you want on the Staff page.

## The hub: we supply it

Your hub arrives ready: a Raspberry Pi 5 with Switchboard installed, named `switchboard` on your network. You plug it in, open the link on the card in the box, and enter the install code from your welcome email. On that first start it looks at the devices on your network and emails you until setup is finished. What happens, in order, is in [first-boot.md](first-boot.md).

| Part | What we use |
| --- | --- |
| Computer | Raspberry Pi 5, 4 GB |
| Storage | 32 GB microSD card, A2 class, or an NVMe drive on an M.2 HAT (lasts longer) |
| Power | For PoE, a Pi 5-compatible PoE HAT and a switch or injector meeting that HAT's stated PoE standard and power budget; otherwise the official Raspberry Pi 27 W USB-C power supply |
| Case | A case with a fan, such as the official Raspberry Pi 5 case |
| Network | A network cable to your router |

Keep it somewhere it can stay on, with a cable to your router. It uses about as much power as a phone charger.

The Pi 5 does not accept PoE without a compatible HAT. Verify the fitted HAT, cooling, case clearance and its manufacturer's power instructions before shipping; do not assume every PoE HAT supports a Pi 5 or connect multiple power sources unless its instructions permit it. The switch or injector must supply the required standard and available power on that port. No software check can report a box that never receives power.

We keep no way into your hub: SSH is turned off before it ships. When you want help, you start a remote support session from your Staff page, and it ends when you say or when its time is up.

## Your other machines: floors

Install a floor on each machine you want on the Staff page. The owner gets the one-line install command from **Add a floor** on the Staff page.

| | Recommended |
| --- | --- |
| Operating system | 64-bit Linux with systemd: Debian 12 or 13, Ubuntu 22.04 or later, Linux Mint 21 or later, or Raspberry Pi OS (64-bit) |
| Processor | amd64 (Intel, AMD) or arm64 (Raspberry Pi 4 and 5, other 64-bit ARM boards) |
| Memory and disk | Anything that runs your agents; the floor service itself uses about 40 MB of memory and 120 MB of disk |
| Network | The same network as the hub |

Tested so far: Debian 13 on a Raspberry Pi 5 and Linux Mint 22.3 on a laptop.

Not yet supported: Windows, macOS, 32-bit systems. Agents that run somewhere else entirely, such as Claude routines, join as subcontractors and need no floor.

## Using your own hub instead

You can use a machine you already have as the hub, if it

- meets the floor requirements above,
- has at least 2 GB of memory and 10 GB of free disk,
- stays on, with a cable to your router where you can.

We install it with one command and your install code instead of shipping a box.

## What crosses your network

- Floors talk to the hub on your network, on port 7420.
- The hub connects to the configured provider hostname over HTTPS for updates, health and support you start; allow its configured port (normally TCP 443), DNS and time synchronization. Browsers and floors need access to the hub's customer-provided HTTPS hostname on TCP 7420 and must trust its certificate.
- Nothing needs a port opened on your router.
