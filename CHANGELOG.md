# Changelog

## v1.1.0 — 2026-12-16
- Up to 11 panels: add and remove panels in the web UI, using every GPIO pin that is free on a stock Pi 4 (4, 5, 6, 16, 17, 22, 23, 24, 25, 26, 27). New panels get the next unused pin.
- The GPIO dropdown shows each pin's physical header pin number.
- Test buttons are disabled until an added or removed panel is saved.
- README: full pin table, and shared ground wiring.

## v1.0.0 — 2026-12-16
- First release.
- Six Panasonic remote panel PREVIEW dry-contact inputs on Raspberry Pi GPIO (default GPIO 17, 27, 22, 23, 24, 25), read with libgpiod's `gpiomon` (v1 and v2 supported), with pull-ups and debouncing.
- A press puts the panel's mapped camera on Preview of a chosen M/E, or routes it to a chosen aux output.
- Web UI on port 3001: switcher IP, target (M/E or aux, lists read from the switcher), per-panel name, on/off, GPIO pin and switcher input, live contact lights, Test buttons, status, live log and log download.
- One-line install and update scripts, with backup and automatic rollback on update.
