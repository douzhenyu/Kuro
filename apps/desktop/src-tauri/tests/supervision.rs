//! End-to-end supervision tests: the SHELL's own code starts and stops the REAL
//! Daemon entry point.
//!
//! These are the tests that prove the two halves of the contract
//! (`apps/daemon/src/supervision.ts` and this crate) agree. They spawn the real
//! `apps/daemon` entry points, wait for the real ready handshake, read the real
//! control-token file, and drive the real HTTP API over a real socket.
//!
//! Both tests pass their configuration through `spawn_supervised_with_env`
//! instead of mutating this test binary's own process environment, and both set
//! `KURO_HARNESS_DISCOVERY=none` so a `cargo test` run never probes the host
//! `PATH` for coding CLIs.
//!
//! They skip (passing) when the Daemon source, Node, or Git is unavailable, so a
//! packaged-only checkout still builds.

use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use kuro_desktop_lib::{
    node_executable, process_is_alive, spawn_supervised_with_env, SupervisedDaemon,
};

fn daemon_entry() -> Option<PathBuf> {
    let entry = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../daemon/src/main.ts");
    entry.is_file().then_some(entry)
}

/// The fixture daemon that runs a REAL CLI adapter against a hanging Harness.
fn supervised_cli_daemon_entry() -> Option<PathBuf> {
    let entry = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../daemon/test/fixtures/supervisedCliDaemon.ts");
    entry.is_file().then_some(entry)
}

/// The SIGTERM-ignoring Harness CLI the orphan test drives.
fn hanging_harness() -> Option<PathBuf> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../daemon/test/fixtures/hangingHarness.mjs");
    path.is_file().then_some(path)
}

fn node_version(node: &Path) -> bool {
    Command::new(node)
        .arg("--version")
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false)
}

fn git_available() -> bool {
    Command::new("git")
        .arg("--version")
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false)
}

fn temp_root(label: &str) -> PathBuf {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    std::env::temp_dir().join(format!(
        "kuro-shell-test-{label}-{}-{stamp}",
        std::process::id()
    ))
}

/// The env a supervised Daemon needs, rooted inside one throwaway directory.
fn daemon_env(root: &Path) -> Vec<(String, String)> {
    vec![
        (
            "KURO_HOME_REPO".into(),
            path_string(&root.join("kuro-home")),
        ),
        (
            "KURO_STATE_DB".into(),
            path_string(&root.join("state").join("state.db")),
        ),
        (
            "KURO_EXTERNAL_SKILLS_DIRS".into(),
            path_string(&root.join("external-skills")),
        ),
        ("KURO_PORT".into(), "0".into()),
        // The Daemon must not probe the host PATH for coding CLIs in any test.
        ("KURO_HARNESS_DISCOVERY".into(), "none".into()),
    ]
}

fn path_string(path: &Path) -> String {
    path.display().to_string()
}

/// One HTTP/1.1 request over a real socket, returning `(status, body)`.
///
/// The Daemon speaks HTTP; using it here instead of a Rust HTTP dependency keeps
/// the crate's dependency list to what the shell itself needs.
fn http_request(port: u16, method: &str, path: &str, body: Option<&str>) -> (u16, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect to the Daemon");
    stream
        .set_read_timeout(Some(Duration::from_secs(30)))
        .unwrap();
    let payload = body.unwrap_or("");
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );
    stream.write_all(request.as_bytes()).unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).unwrap();
    let text = String::from_utf8_lossy(&raw).to_string();
    let status = text
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .expect("an HTTP status line");
    let body = text
        .split_once("\r\n\r\n")
        .map(|(_, body)| body.to_string())
        .unwrap_or_default();
    (status, body)
}

/// The port a supervised Daemon published in its connection URL.
fn daemon_port(daemon: &SupervisedDaemon) -> u16 {
    daemon
        .connection
        .url
        .rsplit(':')
        .next()
        .and_then(|port| port.parse::<u16>().ok())
        .expect("the handshake URL must carry a port")
}

fn wait_until(timeout: Duration, mut condition: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if condition() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    condition()
}

#[test]
fn the_shell_starts_and_gracefully_stops_the_real_daemon() {
    let Some(entry) = daemon_entry() else {
        eprintln!("skipping: the Daemon source is not in this checkout");
        return;
    };
    let Ok(node) = node_executable() else {
        eprintln!("skipping: no Node runtime was found");
        return;
    };
    if !node_version(&node) {
        eprintln!("skipping: `{}` is not usable", node.display());
        return;
    }

    let root = temp_root("lifecycle");
    fs::create_dir_all(&root).expect("could not create the throwaway root");

    // A host environment that points a Daemon at LIVE state: the shell must strip
    // every inherited `KURO_*` override, so none of these may reach the child.
    // (The child's own explicit environment is applied afterwards.)
    let hostile_token = root.join("hostile-token");
    fs::write(&hostile_token, "hostile-token-value").unwrap();
    std::env::set_var("KURO_CONTROL_TOKEN_FILE", &hostile_token);
    std::env::set_var("KURO_CONTROL_TOKEN", "hostile-token-value");
    std::env::set_var("KURO_STATE_DB", root.join("hostile").join("state.db"));

    let mut daemon = match spawn_supervised_with_env(&entry, &node, &daemon_env(&root)) {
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
    assert_eq!(
        daemon.connection.state_db_path,
        path_string(&root.join("state").join("state.db"))
    );

    // A real HTTP round trip over the socket the shell just discovered.
    let (status, body) = http_request(daemon_port(&daemon), "GET", "/health", None);
    assert_eq!(status, 200, "the Daemon must answer /health: {body}");
    assert!(body.contains("\"status\":\"ok\""), "{body}");

    let started = Instant::now();
    daemon.stop();
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(15),
        "a graceful shutdown must be prompt, took {elapsed:?}"
    );
    assert!(
        !daemon.is_alive(),
        "the Daemon must not survive the shell's teardown"
    );

    // The inherited hostile values were ignored: the Daemon used its OWN token
    // path, and the hostile token file was never read, rewritten, or deleted.
    assert_eq!(
        fs::read_to_string(&hostile_token).unwrap(),
        "hostile-token-value",
        "the inherited KURO_CONTROL_TOKEN_FILE must be neither used nor touched"
    );
    assert!(
        !root.join("hostile").exists(),
        "the inherited KURO_STATE_DB must not be created"
    );

    // The Daemon removed the published token file and retracted its handshake.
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

#[test]
fn stopping_the_shell_reaps_a_sigterm_ignoring_detached_harness() {
    let Some(entry) = supervised_cli_daemon_entry() else {
        eprintln!("skipping: the supervised CLI Daemon fixture is not in this checkout");
        return;
    };
    let Some(harness) = hanging_harness() else {
        eprintln!("skipping: the hanging Harness fixture is not in this checkout");
        return;
    };
    let Ok(node) = node_executable() else {
        eprintln!("skipping: no Node runtime was found");
        return;
    };
    if !node_version(&node) || !git_available() {
        eprintln!("skipping: Node or Git is not usable");
        return;
    }

    let root = temp_root("orphans");
    let repo = root.join("repo");
    fs::create_dir_all(&repo).expect("could not create the business repository");
    let git = |args: &[&str]| {
        let status = Command::new("git")
            .args(args)
            .current_dir(&repo)
            .status()
            .expect("run git");
        assert!(status.success(), "git {args:?} failed");
    };
    git(&["init", "--initial-branch=main", "."]);
    fs::write(repo.join("README.md"), "# Orphan test\n").unwrap();
    git(&["add", "--all"]);
    git(&[
        "-c",
        "user.name=Kuro Test",
        "-c",
        "user.email=test@kuro.local",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--no-verify",
        "-m",
        "chore: initial commit",
    ]);

    let pid_file = root.join("harness.pids.json");
    let worktrees = root.join("worktrees");
    let mut env = daemon_env(&root);
    env.extend([
        (
            "KURO_TEST_HOME_REPO".into(),
            path_string(&root.join("kuro-home")),
        ),
        (
            "KURO_TEST_STATE_DB".into(),
            path_string(&root.join("state").join("state.db")),
        ),
        ("KURO_TEST_WORKTREES".into(), path_string(&worktrees)),
        ("KURO_TEST_HARNESS_BINARY".into(), path_string(&harness)),
        ("KURO_TEST_PID_FILE".into(), path_string(&pid_file)),
    ]);

    let mut daemon = match spawn_supervised_with_env(&entry, &node, &env) {
        Ok(daemon) => daemon,
        Err(error) => {
            let _ = fs::remove_dir_all(&root);
            panic!("the shell could not supervise the CLI Daemon: {error}");
        }
    };
    let port = daemon_port(&daemon);

    // A Solo Project keeps the Mission on the Harness itself, so the process we
    // are about to observe is a real spawned CLI process group.
    let (status, body) = http_request(
        port,
        "POST",
        "/api/projects",
        Some(&format!(
            r#"{{"name":"Orphan Project","path":{},"agentId":"solo-engineer"}}"#,
            serde_json::to_string(&path_string(&repo)).unwrap()
        )),
    );
    assert!(
        status == 201,
        "project registration failed: {status} {body}"
    );
    let project_id = body
        .split("\"id\":\"")
        .nth(1)
        .and_then(|rest| rest.split('"').next())
        .expect("the Project id")
        .to_string();

    let (status, body) = http_request(
        port,
        "POST",
        "/api/missions",
        Some(&format!(
            r#"{{"projectId":"{project_id}","objective":"Hold the Harness open"}}"#
        )),
    );
    assert!(
        status == 202,
        "starting the Mission failed: {status} {body}"
    );

    // The Harness publishes its own pid AND its descendant's.
    let spawned = wait_until(Duration::from_secs(30), || pid_file.is_file());
    assert!(spawned, "the spawned Harness never published its pids");
    let parsed: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&pid_file).unwrap()).expect("pid JSON");
    let harness_pid = parsed["harness"].as_u64().expect("harness pid") as u32;
    let descendant_pid = parsed["descendant"].as_u64().expect("descendant pid") as u32;
    assert!(process_is_alive(harness_pid), "the Harness must be running");
    assert!(
        process_is_alive(descendant_pid),
        "the Harness descendant must be running"
    );

    // The shell's own teardown: SIGTERM, then the Daemon reaps the detached
    // Harness group (which ignores SIGTERM, so escalation to SIGKILL is what ends
    // it). The grace window must outlast that escalation.
    daemon.stop();
    assert!(
        !daemon.is_alive(),
        "the Daemon must not survive the shell's teardown"
    );
    let reaped = wait_until(Duration::from_secs(10), || {
        !process_is_alive(harness_pid) && !process_is_alive(descendant_pid)
    });
    assert!(
        reaped,
        "the detached Harness process group ({} and {}) must not outlive the Daemon",
        harness_pid, descendant_pid
    );

    let _ = fs::remove_dir_all(&root);
}
