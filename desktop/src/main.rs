//! UAS desktop (CC-003): a window around the same web dashboard.
//!
//! It starts `uas serve --port 0`, waits for the line with the dashboard
//! link, and opens that link. The dashboard and its API share one origin, so
//! the local API works the same as in a browser. Closing the app stops the
//! server. Set `UAS_BIN` to use a `uas` that is not on your PATH.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use tauri::{Manager, RunEvent, Url, WebviewWindow};

/// The `uas serve` process, stopped when the app exits.
struct Server(Mutex<Option<Child>>);

/// The link in a line like `UAS dashboard:  http://127.0.0.1:5000/#token=k`.
/// Only a link to this machine is taken.
fn dashboard_url(line: &str) -> Option<&str> {
    let url = line.strip_prefix("UAS dashboard:")?.trim();
    (url.starts_with("http://127.0.0.1:") || url.starts_with("http://localhost:")).then_some(url)
}

fn start_server() -> std::io::Result<Child> {
    let bin = std::env::var("UAS_BIN").unwrap_or_else(|_| "uas".into());
    // ponytail: a login + interactive shell, so an app opened from Finder finds `uas` on the
    // user's PATH (set in ~/.zshrc); a bundled sidecar `uas` would remove this step.
    #[cfg(not(windows))]
    let mut cmd = {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into());
        let mut c = Command::new(shell);
        // `$0` is the program name, passed as an argument: never pasted into the script.
        c.args(["-lic", r#"exec "$0" serve --port 0"#, &bin]);
        c
    };
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", &bin, "serve", "--port", "0"]);
        c
    };
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
}

/// Put a message in place of the page.
fn show(window: &WebviewWindow, message: &str) {
    // Debug formatting gives a quoted, escaped string that is also valid JavaScript.
    let _ = window.eval(format!("document.body.textContent = {message:?}"));
}

fn main() {
    let app = tauri::Builder::default()
        .setup(|app| {
            let window = app
                .get_webview_window("main")
                .expect("the main window is in tauri.conf.json");
            let mut child = match start_server() {
                Ok(child) => child,
                Err(err) => {
                    show(
                        &window,
                        &format!("Could not start uas: {err}. Set UAS_BIN to the uas program."),
                    );
                    return Ok(());
                }
            };
            let stdout = child.stdout.take().expect("stdout is piped");
            app.manage(Server(Mutex::new(Some(child))));
            std::thread::spawn(move || {
                let mut opened = false;
                // Read to the end, so the server never blocks on a full pipe.
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    if let Some(url) = dashboard_url(&line).and_then(|u| Url::parse(u).ok()) {
                        eprintln!(
                            "UAS desktop: opening {}",
                            url.origin().ascii_serialization()
                        ); // never the key
                        opened = window.navigate(url).is_ok();
                    } else if line.starts_with("Press Ctrl+C") && !opened {
                        show(
                            &window,
                            "uas serve found no dashboard build. Run: npm run dashboard:build",
                        );
                    }
                }
                show(
                    &window,
                    "The UAS server stopped. Run `uas serve` in a terminal to see why.",
                );
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("could not build the UAS desktop app");
    app.run(|app, event| {
        if let RunEvent::Exit = event {
            if let Some(server) = app.try_state::<Server>() {
                if let Some(mut child) = server.0.lock().expect("server lock").take() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::dashboard_url;

    #[test]
    fn takes_only_a_local_dashboard_link() {
        let line = "UAS dashboard:  http://127.0.0.1:51234/#token=abc";
        assert_eq!(
            dashboard_url(line),
            Some("http://127.0.0.1:51234/#token=abc")
        );
        assert_eq!(
            dashboard_url("UAS dashboard: http://localhost:8787/#token=k"),
            Some("http://localhost:8787/#token=k")
        );
        assert_eq!(
            dashboard_url("UAS dashboard: https://evil.example/#token=k"),
            None
        );
        assert_eq!(
            dashboard_url("UAS API:        http://127.0.0.1:51234/api/v1"),
            None
        );
        assert_eq!(dashboard_url("Press Ctrl+C to stop."), None);
    }
}
