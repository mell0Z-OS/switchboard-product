# Hardware for Adsumus

Adsumus needs one hub per site and runs a small floor service on each machine whose agents you want on the Staff page.

## The hub: we supply it

Your hub arrives ready: a Raspberry Pi 5 with Adsumus installed, named `adsumus` on your network. Hang the wall mount, connect the network cable to a PoE port, open the link on the card in the box, and enter the install code from your welcome email.

The first 7–10 sites get one of these boxes each. What the box is for, the parts for those sites, and what the first release includes are in [pilot.md](pilot.md). Later releases are in [rollout.md](rollout.md).

| Part | What we use |
| --- | --- |
| Computer | Raspberry Pi 5, 4 GB |
| Storage | 512 GB M.2 2242 NVMe, installed on the Pi |
| Power | A PoE HAT. The network cable powers the hub from a PoE switch or injector. |
| Case | A wall mount |
| Screens | Two 0.98 in banner OLEDs, and one 67 mm × 28 mm 4-pin OLED, built into the wall mount |
| Network | A network cable from the wall mount to that PoE port |

Keep it on the wall, with that cable connected. The screens show that the hub is up, its name on the network, and that the link is up. It uses about as much power as a phone charger.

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
- The hub makes one outbound connection to us, over HTTPS, for updates, health and support you start.
- Nothing needs a port opened on your router.
