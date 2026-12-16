# ATEM CCU Preview

Version 1.1.0. Press the preview button or iris lever on a Panasonic remote camera panel (tested design: AK-HRP1010G) and a Blackmagic ATEM switcher puts that camera on **Preview** on a chosen M/E, or routes it to a chosen **aux output**. Runs on a Raspberry Pi, reading each panel's PREVIEW dry-contact output on a GPIO pin. See [CHANGELOG.md](CHANGELOG.md).

Designed to run alongside [ATEM USB Tally](https://github.com/mighty-meerkat/atem-usb-tally) on the same Pi: it uses its own port (3001), service (`ccu-preview`) and user, and can control a different switcher.

## Features
- Up to 11 panel inputs (every GPIO pin that is free on a stock Pi 4), each with its own GPIO pin, name, on/off switch and switcher input. Panels are added and removed in the web UI.
- Target: Preview on any M/E, or any aux output. The M/E, aux and input lists are read from the connected switcher.
- Live light per panel showing when its contact is closed, and a Test button per panel.
- Debounced inputs: one press sends one command.
- Web UI on port **3001**: switcher IP, target, panel mapping, status, live log and log download.

## Wiring
Each panel's PREVIEW connector closes a dry contact between P.VIEW COM and P.VIEW1 while the button or lever is pressed (check the panel manual and confirm with a multimeter: the contacts should close on press and carry no voltage).

The 11 GPIO pins below are free on a stock Raspberry Pi 4 (not used for I2C, SPI, serial, the HAT ID chip or boot). The first six are the defaults for panels 1–6; the rest are offered in order when you add panels.

| GPIO | Header pin | Default |
|---|---|---|
| GPIO17 | 11 | Panel 1 |
| GPIO27 | 13 | Panel 2 |
| GPIO22 | 15 | Panel 3 |
| GPIO23 | 16 | Panel 4 |
| GPIO24 | 18 | Panel 5 |
| GPIO25 | 22 | Panel 6 |
| GPIO4 | 7 | |
| GPIO5 | 29 | |
| GPIO6 | 31 | |
| GPIO16 | 36 | |
| GPIO26 | 37 | |

- P.VIEW1 of each panel goes to its GPIO pin. Every P.VIEW COM goes to ground: all of them can share one Pi GND pin (any of 6, 9, 14, 20, 25, 30, 34, 39), since each closed contact carries well under 0.1 mA. Bring that one GND wire to a ground bar or terminal strip and land the panel grounds there.
- Internal pull-ups are enabled by the software: open = high, pressed = low. **Never connect a voltage to a GPIO pin**; Pi GPIO is 3.3 V only.
- The web UI only offers the 11 pins in the table. If a fan is speed-controlled from one of them, don't use that pin for a panel.
- For runs longer than a few metres, add a 1 kΩ series resistor per input or use an optocoupler input board.

## Installation (new installations only)
On a Raspberry Pi with Raspberry Pi OS and internet access, run:

```bash
curl -fsSL https://raw.githubusercontent.com/mighty-meerkat/atem-ccu-preview/main/install.sh | sudo bash
```

This installs Node.js and the GPIO tools (`gpiod`) if needed, downloads the newest release, installs it to `/opt/atem-ccu-preview` with its own service user (in the `gpio` group), sets up the `ccu-preview` service and keeps logs across reboots. It refuses to run on a Pi that already has the `ccu-preview` service.

Then open `http://<Pi-IP>:3001`, save the switcher IP, choose the target and map each panel to its camera, and click **Save panels and target**.

To install from a downloaded copy instead, run `sudo bash install.sh` in the repository folder. To install a specific release: `curl -fsSL .../install.sh | sudo bash -s -- v1.0.0`.

## Updating
```bash
curl -fsSL https://raw.githubusercontent.com/mighty-meerkat/atem-ccu-preview/main/update.sh | sudo bash
```

The updater downloads the newest tagged release, backs up the current version to `backups/` beside `preview.js` (the last 5 are kept), installs the new version and restarts the service. If the new version does not start cleanly, it restores the previous version automatically. `config.json` and the service file are not changed.

Options (add after `sudo bash -s --`): `--check` (show versions only), `vX.Y.Z` (install a specific release, including an older one), `--force` (reinstall the same version).

## Web UI
- **Switcher:** IP address and connection status (with the switcher model).
- **Target:** *Preview on* an M/E, or *Aux output*. Applies to all panels. Shows what is currently on the target. Inputs the switcher doesn't allow on the chosen target are marked "(not available)".
- **Panels:** on/off, name, GPIO pin (with its header pin number) and switcher input per panel; **+ Add panel** and ✕ to add or remove panels, up to 11. The light shows a closed contact (useful for checking wiring). **Test** sends that panel's camera as if pressed. Changes take effect after **Save panels and target**.
- **Status:** GPIO monitor status, last press and web log size.
- **Download log:** full history from the systemd journal.

Settings are saved in `config.json` beside `preview.js`.

## Service management
`sudo systemctl status ccu-preview`, `sudo systemctl restart ccu-preview`, `journalctl -u ccu-preview -f`.

## Limitations and testing
- Tested against a simulated switcher and simulated GPIO (presses, contact bounce, target and pin changes, offline switcher, libgpiod v1 and v2). Not yet tested with the panels connected.
- The installer has been tested against a simulated Pi, not yet on a real one.
- Presses are ignored while the switcher is disconnected (logged, not queued).
- Web interface has no authentication or TLS. Do not expose it to the internet or untrusted networks.
- License: MIT. See [LICENSE](LICENSE).
