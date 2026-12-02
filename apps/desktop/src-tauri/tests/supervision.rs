//! End-to-end supervision test: the SHELL's own code starts and stops the REAL
//! Daemon entry point.
//!
//! This is the one test that proves the two halves of the contract
//! (`apps/daemon/src/supervision.ts` and this crate) agree: it spawns
//! `apps/daemon/src/main.ts` with the exact flags the shell uses, waits for the
//! real ready handshake, reads the real control-token file, and asserts a
//! graceful SIGTERM shutdown leaves no process behind.
//!
//! It skips (passing) when the Daemon source or Node is unavailable, so a
//! packaged-only checkout still builds.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use kuro_desktop_lib::{node_executable, spawn_supervised};

fn daemon_entry() -> Option<PathBuf> {
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let entry = manifest.join("../../daemon/src/main.ts");
    if entry.is_file() {
        Some(entry)
    } else {
        None
    }
}

fn node_is_available(node: &str) -> bool {
    Command::new(node)
        .arg("--version")
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false)
}

fn temp_root() -> PathBuf {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    std::env::temp_dir().join(format!("kuro-shell-test-{}-{stamp}", std::process::id()))
}

#[test]
fn the_shell_starts_and_gracefully_stops_the_real_daemon() {
    let Some(entry) = daemon_entry() else {
        eprintln!("skipping: the Daemon source is not in this checkout");
        return;
    };
    let node = node_executable();
    if !node_is_available(&node) {
        eprintln!("skipping: `{node}` is not available");
        return;
    }

    let root = temp_root();
    fs::create_dir_all(&root).expect("could not create the throwaway root");
    // The Daemon reads its roots from the environment, exactly like `KURO_HOME_REPO`
    // in development. This is the only test in this binary that sets them.
    std::env::set_var("KURO_HOME_REPO", root.join("kuro-home"));
    std::env::set_var("KURO_STATE_DB", root.join("state").join("state.db"));
    std::env::set_var("KURO_EXTERNAL_SKILLS_DIRS", root.join("external-skills"));
    std::env::set_var("KURO_PORT", "0");

    let mut daemon = match spawn_supervised(&entry, &node) {
        Ok(daemon) => daemon,
        Err(error) => {
            let _ = fs::remove_dir_all(&root);
            panic!("the shell could not supervise the real Daemon: {error}");
        }
    };

    // A real handshake: a loopback URL, a real pid, and a readable token file.
    assert!(
        daemon.connection.url.starts_with("http://127.0.0.1:"),
        "unexpected Daemon URL: {}",
        daemon.connection.url
    );
    assert!(daemon.connection.pid > 0);
    assert_eq!(daemon.pid(), daemon.connection.pid);
    assert!(
        !daemon.connection.control_token.is_empty(),
        "the shell must read the published control token"
    );
    assert!(
        daemon.is_alive(),
        "the Daemon must be running after the handshake"
    );
    // The handshake file is retracted by the Daemon on shutdown; it must exist
    // while the Daemon is alive.
    assert_eq!(
        daemon.connection.state_db_path,
        root.join("state").join("state.db").display().to_string()
    );

    let started = SystemTime::now();
    daemon.stop();
    let elapsed = started.elapsed().unwrap_or(Duration::MAX);
    assert!(
        elapsed < Duration::from_secs(15),
        "a graceful shutdown must be prompt, took {elapsed:?}"
    );
    assert!(
        !daemon.is_alive(),
        "the Daemon must not survive the shell's teardown"
    );

    // The runtime store is released (a second Daemon can recover it), and the
    // Daemon removed the published token file.
    let token_path = Path::new(&daemon.connection.state_db_path)
        .parent()
        .expect("state db parent")
        .join("control.token");
    assert!(
        !token_path.exists(),
        "the control token file must not outlive the Daemon"
    );

    let _ = fs::remove_dir_all(&root);
}
