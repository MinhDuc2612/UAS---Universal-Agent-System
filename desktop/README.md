# UAS desktop (CC-003)

The same dashboard in its own window, built with Tauri 2. The app starts `uas serve`, opens the dashboard link it prints, and stops the server when you close the app. The dashboard and the API share one origin, so the local API works as in a browser.

You need:

- Rust (`cargo`).
- `uas` on your PATH, or `UAS_BIN` set to the `uas` program.
- A fresh build of the `uas` folder: `npm run compile` (it builds the CLI and the dashboard). `uas serve` shows the dashboard build next to the CLI, so an old build shows an old dashboard.

Run it: `cd desktop && cargo run`

Make the app bundle (`.app` and `.dmg` on macOS): `cargo install tauri-cli --version "^2" --locked`, then `cd desktop && cargo tauri build`.
