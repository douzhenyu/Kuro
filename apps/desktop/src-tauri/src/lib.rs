//! The Kuro desktop shell (ADR-0002, ADR-0014).
//!
//! This crate is deliberately THIN. It owns a native window and the lifecycle of
//! one child process — the local TypeScript Daemon in `apps/daemon` — and exposes
//! that Daemon's connection details to the React Workbench over two Tauri IPC
//! commands. All control-plane logic (Missions, worktrees, permissions,
//! Evolution) stays in TypeScript, reachable over the Daemon's own local
//! HTTP/SSE API.
//!
//! Supervision contract with `apps/daemon/src/supervision.ts`:
//!
//! * the shell spawns the Daemon with `--exit-on-stdin-eof --parent-pid <pid>
//!   --ready-file <path>` and keeps the child's stdin pipe OPEN for its lifetime;
//! * the Daemon publishes a JSON ready handshake once its HTTP listener binds, so
//!   the shell never guesses a port or scrapes a log line;
//! * the shell asks the Daemon to stop with SIGTERM (graceful: the Daemon aborts
//!   and reaps every Harness process group), escalates to SIGKILL, and removes
//!   the handshake;
//! * if the shell is killed outright, the closed stdin pipe and the disappearing
//!   parent PID make the Daemon shut itself down the same way. No Harness child
//!   can be orphaned.

use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, RunEvent, State};

/// How long the shell waits for the Daemon's ready handshake before giving up.
const READY_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a graceful SIGTERM gets before the shell escalates to SIGKILL.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(10);
const READY_POLL_INTERVAL: Duration = Duration::from_millis(100);
const EXIT_POLL_INTERVAL: Duration = Duration::from_millis(50);

/// The JSON handshake `apps/daemon/src/supervision.ts` publishes.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DaemonReadyHandshake {
    pub version: u32,
    pub pid: u32,
    pub url: String,
    pub host: String,
    pub port: u16,
    #[serde(rename = "homeRepoPath")]
    pub home_repo_path: String,
    #[serde(rename = "stateDbPath")]
    pub state_db_path: String,
    /// The FILE holding the human control token (mode 0600), never the token.
    #[serde(rename = "controlTokenPath")]
    pub control_token_path: String,
}

/// What the Workbench receives from `daemon_connection`.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DaemonConnection {
    pub url: String,
    /// Held in the webview's memory only; never persisted or logged.
    #[serde(rename = "controlToken")]
    pub control_token: String,
    pub pid: u32,
    #[serde(rename = "homeRepoPath")]
    pub home_repo_path: String,
    #[serde(rename = "stateDbPath")]
    pub state_db_path: String,
}

/// What `daemon_status` reports, for a lightweight liveness poll.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DaemonStatus {
    pub running: bool,
    pub pid: Option<u32>,
    pub url: Option<String>,
    /// Why the Daemon could not be started, when that happened.
    pub error: Option<String>,
}

/// One supervised Daemon process, owned by the shell for its whole lifetime.
pub struct SupervisedDaemon {
    pub connection: DaemonConnection,
    child: Child,
    /// Kept ONLY to hold the pipe open: dropping it tells the Daemon we are gone.
    stdin: Option<ChildStdin>,
    ready_file: PathBuf,
}

impl SupervisedDaemon {
    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    pub fn is_alive(&self) -> bool {
        process_is_alive(self.pid())
    }

    /// Stops the Daemon gracefully (SIGTERM), escalates to SIGKILL if it does
    /// not exit inside the grace period, then removes the ready handshake.
    pub fn stop(&mut self) {
        // Release the stdin pipe first so a Daemon already exiting on EOF can
        // finish, then ask it to stop gracefully: SIGTERM runs its full
        // `daemon.stop()`, which reaps every Harness process group it owns.
        self.stdin.take();
        #[cfg(unix)]
        {
            let _ = unsafe { libc::kill(self.child.id() as libc::pid_t, libc::SIGTERM) };
        }
        #[cfg(not(unix))]
        {
            let _ = self.child.kill();
        }

        let deadline = Instant::now() + SHUTDOWN_GRACE;
        loop {
            match self.child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) => {
                    if Instant::now() >= deadline {
                        eprintln!("Kuro shell: the Daemon ignored SIGTERM; killing it");
                        let _ = self.child.kill();
                        let _ = self.child.wait();
                        break;
                    }
                    thread::sleep(EXIT_POLL_INTERVAL);
                }
                Err(error) => {
                    eprintln!("Kuro shell: could not wait for the Daemon: {error}");
                    break;
                }
            }
        }
        let _ = fs::remove_file(&self.ready_file);
    }
}

#[derive(Default)]
struct Inner {
    daemon: Option<SupervisedDaemon>,
    startup_error: Option<String>,
}

#[derive(Default)]
pub struct AppState {
    inner: Mutex<Inner>,
}

impl AppState {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        // A poisoned lock must not make the shell unusable: the guarded state is
        // plain process bookkeeping, so recovering it is always safe.
        self.inner.lock().unwrap_or_else(|error| error.into_inner())
    }
}

/// Parses and validates a ready handshake document.
pub fn parse_ready_handshake(raw: &str) -> Result<DaemonReadyHandshake, String> {
    let handshake: DaemonReadyHandshake = serde_json::from_str(raw)
        .map_err(|error| format!("invalid ready handshake JSON: {error}"))?;
    if handshake.version != 1 {
        return Err(format!(
            "unsupported Daemon handshake version {} (this shell speaks version 1)",
            handshake.version
        ));
    }
    if handshake.url.trim().is_empty() {
        return Err("the Daemon ready handshake has no URL".to_string());
    }
    Ok(handshake)
}

/// Builds the Workbench connection from a handshake plus the token file content.
///
/// The token is REQUIRED: a connection without it could read the Workbench but
/// could never answer a permission request or interject, which would silently
/// degrade the human control boundary.
pub fn connection_from_handshake(
    handshake: &DaemonReadyHandshake,
    control_token: &str,
) -> Result<DaemonConnection, String> {
    let trimmed = control_token.trim();
    if trimmed.is_empty() {
        return Err(format!(
            "the Daemon control token file is empty: {}",
            handshake.control_token_path
        ));
    }
    Ok(DaemonConnection {
        url: handshake.url.clone(),
        control_token: trimmed.to_string(),
        pid: handshake.pid,
        home_repo_path: handshake.home_repo_path.clone(),
        state_db_path: handshake.state_db_path.clone(),
    })
}

/// Ordered candidates for the Daemon entry point.
///
/// In development the shell runs from `apps/desktop/src-tauri`, so the sibling
/// Daemon source is found through the crate's own manifest directory. A packaged
/// app ships the Daemon as a resource under `daemon/`, so that location is tried
/// first. `KURO_DAEMON_ENTRY` always wins, which is how CI and tests point the
/// shell at a fixture.
pub fn daemon_entry_candidates(manifest_dir: &Path, resource_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(resources) = resource_dir {
        candidates.push(resources.join("daemon/main.ts"));
        candidates.push(resources.join("daemon/src/main.ts"));
    }
    candidates.push(manifest_dir.join("../../daemon/src/main.ts"));
    candidates
}

fn locate_daemon_entry(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(explicit) = std::env::var("KURO_DAEMON_ENTRY") {
        let path = PathBuf::from(explicit);
        if path.is_file() {
            return Ok(path);
        }
        return Err(format!(
            "KURO_DAEMON_ENTRY does not name a file: {}",
            path.display()
        ));
    }
    let resource_dir = app.path().resource_dir().ok();
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let candidates = daemon_entry_candidates(&manifest_dir, resource_dir.as_deref());
    for candidate in &candidates {
        if let Ok(canonical) = candidate.canonicalize() {
            if canonical.is_file() {
                return Ok(canonical);
            }
        }
    }
    Err(format!(
        "Kuro Daemon entry point not found. Set KURO_DAEMON_ENTRY. Tried: {}",
        candidates
            .iter()
            .map(|path| path.display().to_string())
            .collect::<Vec<_>>()
            .join(", ")
    ))
}

fn drain_pipe<R: std::io::Read + Send + 'static>(reader: R, label: &'static str) {
    thread::spawn(move || {
        for line in BufReader::new(reader).lines().map_while(Result::ok) {
            // Forwarded for operator debugging; the Daemon never prints the token.
            println!("[{label}] {line}");
        }
    });
}

/// The node executable the Daemon runs under (`KURO_NODE_BINARY` overrides it).
pub fn node_executable() -> String {
    std::env::var("KURO_NODE_BINARY").unwrap_or_else(|_| "node".to_string())
}

/// Spawns the Daemon and blocks until it publishes its ready handshake.
///
/// Public so an integration test can exercise the real contract against the
/// real Daemon entry point without a window.
pub fn spawn_supervised(entry: &Path, node: &str) -> Result<SupervisedDaemon, String> {
    let ready_file =
        std::env::temp_dir().join(format!("kuro-daemon-ready-{}.json", std::process::id()));
    // A previous crash may have left a stale handshake behind: never read it as
    // this Daemon's address.
    let _ = fs::remove_file(&ready_file);

    let mut command = Command::new(node);
    command
        .arg(entry)
        // Orphan protection (ADR-0014): the pipe closes and the parent PID
        // disappears if the shell dies without a chance to run teardown.
        .arg("--exit-on-stdin-eof")
        .arg("--parent-pid")
        .arg(std::process::id().to_string())
        .arg("--ready-file")
        .arg(&ready_file)
        .current_dir(entry.parent().unwrap_or_else(|| Path::new(".")))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = command.spawn().map_err(|error| {
        format!(
            "could not start the Kuro Daemon with `{node} {}`: {error}",
            entry.display()
        )
    })?;
    // Holding this handle is what keeps the Daemon's stdin open. Dropping it (on
    // shutdown, or when this process dies) is itself a shutdown signal.
    let stdin = child.stdin.take();
    if let Some(stdout) = child.stdout.take() {
        drain_pipe(stdout, "kuro-daemon");
    }
    if let Some(stderr) = child.stderr.take() {
        drain_pipe(stderr, "kuro-daemon:error");
    }

    let deadline = Instant::now() + READY_TIMEOUT;
    loop {
        if let Ok(raw) = fs::read_to_string(&ready_file) {
            if let Ok(handshake) = parse_ready_handshake(&raw) {
                let token =
                    fs::read_to_string(&handshake.control_token_path).map_err(|error| {
                        format!(
                            "the Daemon published a handshake but its control token file is unreadable ({}): {error}",
                            handshake.control_token_path
                        )
                    })?;
                let connection = connection_from_handshake(&handshake, &token)?;
                return Ok(SupervisedDaemon {
                    connection,
                    child,
                    stdin,
                    ready_file,
                });
            }
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                return Err(format!(
                    "the Kuro Daemon exited before it was ready ({status})"
                ));
            }
            Ok(None) => {}
            Err(error) => return Err(format!("could not inspect the Daemon process: {error}")),
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!(
                "timed out after {}s waiting for the Kuro Daemon ready handshake",
                READY_TIMEOUT.as_secs()
            ));
        }
        thread::sleep(READY_POLL_INTERVAL);
    }
}

fn spawn_into_state(app: &AppHandle, state: &AppState) {
    let mut inner = state.lock();
    if inner.daemon.is_some() {
        return;
    }
    let located = locate_daemon_entry(app);
    let started = located.and_then(|entry| spawn_supervised(&entry, &node_executable()));
    match started {
        Ok(daemon) => {
            inner.daemon = Some(daemon);
            inner.startup_error = None;
        }
        Err(error) => {
            eprintln!("Kuro shell: {error}");
            inner.startup_error = Some(error);
        }
    }
}

fn process_is_alive(pid: u32) -> bool {
    // `pid_t` is a signed 32-bit value: a larger id would become a negative
    // "process group" target (and pid 0 / -1 address our own group or every
    // process). A nonsensical id is simply not a live Daemon.
    if pid == 0 || pid > i32::MAX as u32 {
        return false;
    }
    #[cfg(unix)]
    {
        // Signal 0 only probes liveness; EPERM still means the process exists.
        let result = unsafe { libc::kill(pid as libc::pid_t, 0) };
        result == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        true
    }
}

/// Stops the Daemon and releases everything the shell owns. Idempotent: the exit
/// path and an explicit call can both run it.
fn shutdown_daemon(state: &AppState) {
    let mut inner = state.lock();
    if let Some(mut daemon) = inner.daemon.take() {
        daemon.stop();
    }
}

/// The Workbench's only IPC call: where the Daemon is and how to authenticate.
#[tauri::command]
fn daemon_connection(state: State<'_, AppState>) -> Result<DaemonConnection, String> {
    let inner = state.lock();
    if let Some(daemon) = inner.daemon.as_ref() {
        return Ok(daemon.connection.clone());
    }
    Err(inner
        .startup_error
        .clone()
        .unwrap_or_else(|| "the Kuro Daemon is not running".to_string()))
}

/// A lightweight liveness probe for the shell's own status indicator.
#[tauri::command]
fn daemon_status(state: State<'_, AppState>) -> DaemonStatus {
    let inner = state.lock();
    let daemon = inner.daemon.as_ref();
    DaemonStatus {
        running: daemon.map(SupervisedDaemon::is_alive).unwrap_or(false),
        pid: daemon.map(SupervisedDaemon::pid),
        url: daemon.map(|daemon| daemon.connection.url.clone()),
        error: inner.startup_error.clone(),
    }
}

pub fn run() {
    tauri::Builder::default()
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![daemon_connection, daemon_status])
        .setup(|app| {
            // The Daemon boots before the webview asks for its connection, so the
            // first paint already talks to a live control plane. A failure is
            // recorded (never fatal): the Workbench opens and reports it.
            let handle = app.handle().clone();
            let state = app.state::<AppState>();
            spawn_into_state(&handle, &state);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the Kuro desktop shell")
        .run(|app, event| match event {
            // Fires when the last window closes, on Cmd+Q, and on application
            // quit. `Exit` is kept as a second, idempotent chance to tear down.
            RunEvent::ExitRequested { .. } | RunEvent::Exit => {
                shutdown_daemon(&app.state::<AppState>());
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    const HANDSHAKE: &str = r#"{
        "version": 1,
        "pid": 4242,
        "url": "http://127.0.0.1:4317",
        "host": "127.0.0.1",
        "port": 4317,
        "homeRepoPath": "/tmp/kuro-home",
        "stateDbPath": "/tmp/kuro/state.db",
        "controlTokenPath": "/tmp/kuro/control.token"
    }"#;

    #[test]
    fn a_valid_handshake_is_parsed_into_the_daemon_address() {
        let handshake = parse_ready_handshake(HANDSHAKE).expect("handshake must parse");
        assert_eq!(handshake.version, 1);
        assert_eq!(handshake.pid, 4242);
        assert_eq!(handshake.url, "http://127.0.0.1:4317");
        assert_eq!(handshake.port, 4317);
        assert_eq!(handshake.control_token_path, "/tmp/kuro/control.token");
    }

    #[test]
    fn an_unknown_handshake_version_is_refused_instead_of_guessed_at() {
        let future = HANDSHAKE.replace("\"version\": 1", "\"version\": 2");
        let error = parse_ready_handshake(&future).expect_err("must be refused");
        assert!(
            error.contains("unsupported Daemon handshake version 2"),
            "{error}"
        );
    }

    #[test]
    fn a_malformed_or_empty_handshake_is_refused() {
        assert!(parse_ready_handshake("not json").is_err());
        let empty_url = HANDSHAKE.replace("http://127.0.0.1:4317", "   ");
        assert!(parse_ready_handshake(&empty_url).is_err());
    }

    #[test]
    fn the_token_file_contents_become_the_in_memory_control_token() {
        let handshake = parse_ready_handshake(HANDSHAKE).unwrap();
        let connection =
            connection_from_handshake(&handshake, "  token-value\n").expect("token is present");
        assert_eq!(connection.control_token, "token-value");
        assert_eq!(connection.url, handshake.url);
        assert_eq!(connection.pid, handshake.pid);
    }

    #[test]
    fn a_connection_without_a_control_token_is_refused() {
        let handshake = parse_ready_handshake(HANDSHAKE).unwrap();
        let error = connection_from_handshake(&handshake, " \n ")
            .expect_err("an empty token must be refused");
        assert!(error.contains("control token file is empty"), "{error}");
    }

    #[test]
    fn packaged_resources_are_tried_before_the_development_source_tree() {
        let candidates = daemon_entry_candidates(
            Path::new("/repo/apps/desktop/src-tauri"),
            Some(Path::new("/Applications/Kuro.app/Contents/Resources")),
        );
        assert_eq!(
            candidates.first().unwrap(),
            &PathBuf::from("/Applications/Kuro.app/Contents/Resources/daemon/main.ts")
        );
        assert_eq!(
            candidates.last().unwrap(),
            &PathBuf::from("/repo/apps/desktop/src-tauri/../../daemon/src/main.ts")
        );
        // Without a resource directory the development path is still usable.
        let dev_only = daemon_entry_candidates(Path::new("/repo/apps/desktop/src-tauri"), None);
        assert_eq!(dev_only.len(), 1);
    }

    #[test]
    fn a_live_process_is_recognised_and_a_bogus_pid_is_not() {
        assert!(process_is_alive(std::process::id()));
        // A nonsensical pid must never read as a live Daemon: `kill(2)` takes a
        // signed value, so an out-of-range id could otherwise target our own
        // process group.
        assert!(!process_is_alive(0));
        assert!(!process_is_alive(u32::MAX));
        assert!(!process_is_alive(i32::MAX as u32));
    }
}
