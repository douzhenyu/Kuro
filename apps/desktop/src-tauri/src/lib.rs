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
//!   and reaps every Harness process group), escalates to SIGKILL on the whole
//!   process group, and removes the handshake;
//! * if the shell is killed outright, the closed stdin pipe and the disappearing
//!   parent PID make the Daemon shut itself down the same way.
//!
//! Process boundaries: the Daemon runs in its OWN process group (as does every
//! Harness CLI it starts, via `detached: true` in `processGroup.ts`). The group
//! therefore lets the shell SIGKILL the Daemon and anything it spawned directly,
//! while the Daemon's own graceful path is what reaps the detached Harness
//! groups — a group id can only ever signal its own members, never reach into a
//! child's separate group.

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
///
/// The Daemon's own teardown is NOT instant: aborting a Worker Run escalates
/// `SIGTERM -> SIGKILL` over `DEFAULT_ABORT_ESCALATION_MS` (3s) and then waits up
/// to `DEFAULT_REAP_TIMEOUT_MS` (5s) for every detached Harness process group to
/// disappear (8s worst case). The shell must outwait that: killing the Daemon
/// sooner would let the Daemon die before it could reap the Harness groups, and
/// those children would be orphaned with nobody left to signal them.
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
    /// The private per-launch directory holding the ready handshake.
    handshake_dir: PathBuf,
}

impl SupervisedDaemon {
    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    /// Reaps the child if it already exited, so a zombie never reads as running.
    pub fn is_alive(&mut self) -> bool {
        match self.child.try_wait() {
            Ok(Some(_)) => false,
            Ok(None) => true,
            Err(_) => false,
        }
    }

    /// Stops the Daemon gracefully (SIGTERM), escalates to SIGKILL on its process
    /// group if it does not exit inside the grace period, then removes the
    /// handshake directory.
    pub fn stop(&mut self) {
        // Release the stdin pipe first so a Daemon already exiting on EOF can
        // finish, then ask it to stop gracefully: SIGTERM runs its full
        // `daemon.stop()`, which reaps every Harness process group it owns.
        self.stdin.take();
        let already_exited = matches!(self.child.try_wait(), Ok(Some(_)));
        if !already_exited {
            #[cfg(unix)]
            signal(self.pid(), libc::SIGTERM);
            #[cfg(not(unix))]
            {
                let _ = self.child.kill();
            }
        }
        let deadline = Instant::now() + SHUTDOWN_GRACE;
        loop {
            match self.child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) => {
                    if Instant::now() >= deadline {
                        eprintln!("Kuro shell: the Daemon ignored SIGTERM; killing it");
                        // SIGKILL the whole group: a direct child the Daemon left
                        // behind must not become an orphan either.
                        #[cfg(unix)]
                        signal_group(self.pid(), libc::SIGKILL);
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
        let _ = fs::remove_dir_all(&self.handshake_dir);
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
    if !is_loopback_daemon_url(&handshake.url) {
        return Err(format!(
            "the Daemon ready handshake URL is not a loopback address: {}",
            handshake.url
        ));
    }
    Ok(handshake)
}

/// A loopback Daemon URL: `http://127.0.0.1:<port>` or `http://[::1]:<port>`.
pub fn is_loopback_daemon_url(url: &str) -> bool {
    for prefix in ["http://127.0.0.1:", "http://[::1]:"] {
        if let Some(port) = url.strip_prefix(prefix) {
            return !port.is_empty() && port.bytes().all(|byte| byte.is_ascii_digit());
        }
    }
    false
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
/// A packaged app ships the staged, dependency-free Daemon bundle as a resource
/// (`resources/daemon/main.mjs`), which is tried first. `main.js` and a staged
/// `src/main.ts` keep older bundles working. The workspace source tree is only a
/// DEV fallback: `CARGO_MANIFEST_DIR` does not exist on a user's machine, so a
/// release build must never depend on it.
pub fn daemon_entry_candidates(
    manifest_dir: &Path,
    resource_dir: Option<&Path>,
    include_dev_source: bool,
) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(resources) = resource_dir {
        candidates.push(resources.join("daemon/main.mjs"));
        candidates.push(resources.join("daemon/main.js"));
        candidates.push(resources.join("daemon/src/main.ts"));
    }
    if include_dev_source {
        candidates.push(manifest_dir.join("../../daemon/src/main.ts"));
    }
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
    let candidates = daemon_entry_candidates(
        &manifest_dir,
        resource_dir.as_deref(),
        cfg!(debug_assertions),
    );
    for candidate in &candidates {
        if let Ok(canonical) = candidate.canonicalize() {
            if canonical.is_file() {
                return Ok(canonical);
            }
        }
    }
    Err(format!(
        "Kuro Daemon bundle not found. The packaged app must ship `daemon/main.mjs` under its resources (run `pnpm stage:daemon`); set KURO_DAEMON_ENTRY to override. Tried: {}",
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

/// The inputs `resolve_node_binary` uses.
///
/// Extracted from the process environment so a test can simulate a macOS Finder
/// launch (`PATH=/usr/bin:/bin`, no shell profile) without mutating global state.
#[derive(Clone, Debug, Default)]
pub struct NodeLookup {
    /// `KURO_NODE_BINARY`: an explicit path (or a bare name) that always wins.
    pub override_binary: Option<String>,
    pub path_env: Option<String>,
    pub home: Option<PathBuf>,
    /// Overrides the well-known install locations (tests pass an empty list so a
    /// developer machine's own Homebrew Node cannot make a test non-hermetic).
    pub candidates: Option<Vec<PathBuf>>,
}

/// True when `path` is an executable regular file this user could run.
pub fn is_executable_file(path: &Path) -> bool {
    let Ok(metadata) = fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Finds one executable by name on a `PATH` string.
fn find_on_path(name: &str, path_env: Option<&str>) -> Option<PathBuf> {
    let path_env = path_env?;
    for directory in path_env.split(':') {
        if directory.trim().is_empty() {
            continue;
        }
        let candidate = Path::new(directory).join(name);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
        #[cfg(windows)]
        {
            let with_suffix = Path::new(directory).join(format!("{name}.exe"));
            if is_executable_file(&with_suffix) {
                return Some(with_suffix);
            }
        }
    }
    None
}

/// Node versions under `~/.nvm/versions/node`, highest first.
///
/// A plain directory listing is not enough: `v9.11.2` must sort BELOW `v24.1.0`,
/// so the comparison is numeric per component rather than lexicographic.
fn nvm_node_candidates(home: &Path) -> Vec<PathBuf> {
    let versions = home.join(".nvm").join("versions").join("node");
    let Ok(entries) = fs::read_dir(&versions) else {
        return Vec::new();
    };
    let mut parsed: Vec<(Vec<u64>, PathBuf)> = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            let numbers = version_key(&name)?;
            let binary = entry.path().join("bin").join("node");
            Some((numbers, binary))
        })
        .collect();
    parsed.sort_by(|left, right| right.0.cmp(&left.0));
    parsed.into_iter().map(|(_, binary)| binary).collect()
}

/// A comparable numeric key for a version directory name (`v24.1.0` -> [24,1,0]).
fn version_key(name: &str) -> Option<Vec<u64>> {
    let trimmed = name.trim().trim_start_matches('v');
    if trimmed.is_empty() {
        return None;
    }
    let mut parts = Vec::new();
    for segment in trimmed.split('.') {
        // Only the leading digits matter: `1.2.3-rc1` is still 1.2.3.
        let digits: String = segment.chars().take_while(char::is_ascii_digit).collect();
        if digits.is_empty() {
            return None;
        }
        parts.push(digits.parse::<u64>().ok()?);
    }
    Some(parts)
}

/// The well-known Node locations a Finder/launchd launch cannot find on `PATH`.
fn node_install_candidates(home: Option<&Path>) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    #[cfg(target_os = "macos")]
    {
        // Apple-silicon Homebrew first: it is the default on current Macs.
        candidates.push(PathBuf::from("/opt/homebrew/bin/node"));
    }
    candidates.push(PathBuf::from("/usr/local/bin/node"));
    if let Some(home) = home {
        candidates.push(home.join(".volta/bin/node"));
        candidates.push(home.join(".fnm/current/bin/node"));
        candidates.push(home.join(".asdf/shims/node"));
        candidates.push(home.join(".local/share/mise/shims/node"));
        candidates.push(home.join(".nvm/current/bin/node"));
        candidates.extend(nvm_node_candidates(home));
    }
    candidates.push(PathBuf::from("/opt/local/bin/node"));
    candidates
}

/// Resolves the Node executable the Daemon must run under.
///
/// Precedence: `KURO_NODE_BINARY` -> `node` on `PATH` -> the well-known install
/// locations a GUI launch cannot see. A packaged app started from Finder gets
/// launchd's minimal `PATH` (`/usr/bin:/bin:/usr/sbin:/sbin`) and no shell
/// profile, so relying on a bare `"node"` would fail for every Homebrew, nvm,
/// volta, fnm, asdf, or mise install.
pub fn resolve_node_binary(lookup: &NodeLookup) -> Result<PathBuf, String> {
    if let Some(explicit) = lookup
        .override_binary
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let candidate = PathBuf::from(explicit);
        if is_executable_file(&candidate) {
            return Ok(candidate);
        }
        // A bare name is still looked up on PATH before failing.
        if !explicit.contains('/') {
            if let Some(found) = find_on_path(explicit, lookup.path_env.as_deref()) {
                return Ok(found);
            }
        }
        return Err(format!(
            "KURO_NODE_BINARY does not name an executable file: {explicit}"
        ));
    }
    if let Some(found) = find_on_path("node", lookup.path_env.as_deref()) {
        return Ok(found);
    }
    let candidates = match &lookup.candidates {
        Some(candidates) => candidates.clone(),
        None => node_install_candidates(lookup.home.as_deref()),
    };
    for candidate in &candidates {
        if is_executable_file(candidate) {
            return Ok(candidate.clone());
        }
    }
    Err(format!(
        "could not find a Node.js runtime (Node >= 24 is required). Set KURO_NODE_BINARY to the Node executable, or install Node from https://nodejs.org. Looked on PATH ({}), then at: {}",
        lookup.path_env.as_deref().unwrap_or(""),
        candidates
            .iter()
            .map(|path| path.display().to_string())
            .collect::<Vec<_>>()
            .join(", ")
    ))
}

/// Resolves the Node executable from the current process environment.
pub fn node_executable() -> Result<PathBuf, String> {
    resolve_node_binary(&NodeLookup {
        override_binary: std::env::var("KURO_NODE_BINARY").ok(),
        path_env: std::env::var("PATH").ok(),
        home: std::env::var_os("HOME").map(PathBuf::from),
        candidates: None,
    })
}

#[cfg(unix)]
fn current_uid() -> Option<u32> {
    Some(unsafe { libc::geteuid() })
}

#[cfg(not(unix))]
fn current_uid() -> Option<u32> {
    None
}

/// A 128-bit random suffix for the per-launch handshake directory.
fn random_suffix() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    #[cfg(unix)]
    {
        use std::io::Read;
        let mut source = fs::File::open("/dev/urandom")
            .map_err(|error| format!("could not open /dev/urandom: {error}"))?;
        source
            .read_exact(&mut bytes)
            .map_err(|error| format!("could not read /dev/urandom: {error}"))?;
    }
    #[cfg(not(unix))]
    {
        // `RandomState` is seeded from the OS, so hashing unique per-process data
        // with it still yields an unpredictable suffix on platforms without
        // `/dev/urandom`.
        use std::collections::hash_map::RandomState;
        use std::hash::{BuildHasher, Hash, Hasher};
        let mut hasher = RandomState::new().build_hasher();
        (
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|elapsed| elapsed.as_nanos())
                .unwrap_or_default(),
        )
            .hash(&mut hasher);
        let seed = hasher.finish().to_le_bytes();
        for (index, byte) in bytes.iter_mut().enumerate() {
            *byte = seed[index % seed.len()];
        }
    }
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// Creates a private (`0700`), uniquely named directory for this launch's ready
/// handshake. A predictable `/tmp/kuro-daemon-ready-<pid>.json` could be
/// pre-created by another local user, so the name and the mode both matter.
fn create_handshake_dir() -> Result<PathBuf, String> {
    let path = std::env::temp_dir().join(format!(
        "kuro-shell-{}-{}",
        std::process::id(),
        random_suffix()?
    ));
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .create(&path)
        .map_err(|error| format!("could not create {}: {error}", path.display()))?;
    assert_private_dir(&path)?;
    Ok(path)
}

fn assert_private_dir(path: &Path) -> Result<(), String> {
    let metadata = fs::symlink_metadata(path)
        .map_err(|error| format!("could not inspect {}: {error}", path.display()))?;
    if metadata.file_type().is_symlink() || !metadata.file_type().is_dir() {
        return Err(format!(
            "the handshake directory is not a real directory: {}",
            path.display()
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.mode() & 0o777 != 0o700 {
            return Err(format!(
                "the handshake directory mode is {:o}, expected 700: {}",
                metadata.mode() & 0o777,
                path.display()
            ));
        }
        if let Some(uid) = current_uid() {
            if metadata.uid() != uid {
                return Err(format!(
                    "the handshake directory is owned by uid {}, not {}: {}",
                    metadata.uid(),
                    uid,
                    path.display()
                ));
            }
        }
    }
    Ok(())
}

fn assert_private_file(path: &Path, label: &str) -> Result<(), String> {
    let metadata = fs::symlink_metadata(path)
        .map_err(|error| format!("{label} is missing ({}): {error}", path.display()))?;
    if metadata.file_type().is_symlink() || !metadata.file_type().is_file() {
        return Err(format!(
            "{label} is not a regular file (a symlink is refused): {}",
            path.display()
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.mode() & 0o777 != 0o600 {
            return Err(format!(
                "{label} mode is {:o}, expected 600: {}",
                metadata.mode() & 0o777,
                path.display()
            ));
        }
        if let Some(uid) = current_uid() {
            if metadata.uid() != uid {
                return Err(format!(
                    "{label} is owned by uid {}, not {}: {}",
                    metadata.uid(),
                    uid,
                    path.display()
                ));
            }
        }
    }
    Ok(())
}

/// Validates a handshake against the child we actually spawned, and the token
/// file against the runtime store the Daemon actually uses.
fn read_and_validate_handshake(
    handshake_file: &Path,
    child_pid: u32,
) -> Result<DaemonConnection, String> {
    assert_private_file(handshake_file, "the Daemon ready handshake")?;
    let raw = fs::read_to_string(handshake_file)
        .map_err(|error| format!("could not read {}: {error}", handshake_file.display()))?;
    let handshake = parse_ready_handshake(&raw)?;
    if handshake.pid != child_pid {
        return Err(format!(
            "the ready handshake names pid {} but the shell spawned {child_pid}",
            handshake.pid
        ));
    }
    let token_path = Path::new(&handshake.control_token_path);
    let state_path = Path::new(&handshake.state_db_path);
    if !token_path.is_absolute() || !state_path.is_absolute() {
        return Err("the ready handshake must name absolute Daemon paths".to_string());
    }
    assert_private_file(token_path, "the Daemon control token file")?;
    // The published token is human authority. Restricting it to the Daemon's own
    // state directory means a handshake can never point the shell at an unrelated
    // file it happens to be able to read.
    if token_path.parent() != state_path.parent() {
        return Err(format!(
            "the control token file {} must live beside the runtime store {}",
            token_path.display(),
            state_path.display()
        ));
    }
    let token = fs::read_to_string(token_path)
        .map_err(|error| format!("could not read {}: {error}", token_path.display()))?;
    connection_from_handshake(&handshake, &token)
}

#[cfg(unix)]
fn signal(pid: u32, signal_number: libc::c_int) {
    if pid > 0 && pid <= i32::MAX as u32 {
        let _ = unsafe { libc::kill(pid as libc::pid_t, signal_number) };
    }
}

#[cfg(unix)]
fn signal_group(pid: u32, signal_number: libc::c_int) {
    if pid > 0 && pid <= i32::MAX as u32 {
        // Negative pid = that process GROUP (the child was spawned as its leader).
        let _ = unsafe { libc::kill(-(pid as libc::pid_t), signal_number) };
    }
}

/// Kills a child that failed to become a usable Daemon and reaps it, so no
/// zombie or half-started process is left behind a failed launch.
fn kill_and_reap(child: &mut Child) {
    #[cfg(unix)]
    signal_group(child.id(), libc::SIGKILL);
    let _ = child.kill();
    let _ = child.wait();
}

/// Spawns the Daemon and blocks until it publishes a validated ready handshake.
///
/// Public so an integration test can exercise the real contract against the real
/// Daemon entry point without a window.
pub fn spawn_supervised(entry: &Path, node: &Path) -> Result<SupervisedDaemon, String> {
    spawn_supervised_with_env(entry, node, &[])
}

/// The `KURO_*` variables a Daemon child must NEVER inherit from the shell.
///
/// The shell's own environment can carry a `KURO_CONTROL_TOKEN_FILE`, a
/// `KURO_STATE_DB`, or a ready-file path from whatever launched it (a shell, a
/// test harness, another Daemon). Inheriting them would make the supervised
/// Daemon read — or overwrite — live state that is not its own, so they are all
/// removed before the explicit overrides below are applied.
fn inherited_kuro_vars() -> Vec<String> {
    kuro_env_keys(std::env::vars().map(|(key, _)| key))
}

/// The inherited keys that must be removed from a Daemon child's environment.
///
/// Split out from `inherited_kuro_vars` so the stripping rule is unit-testable
/// without mutating this process's global environment.
pub fn kuro_env_keys(keys: impl IntoIterator<Item = String>) -> Vec<String> {
    keys.into_iter()
        .filter(|key| key.starts_with("KURO_"))
        .collect()
}

/// The standard directories a developer's coding CLIs and Node installs live in.
///
/// A GUI launch gets `/usr/bin:/bin:/usr/sbin:/sbin`, so without this the Daemon
/// would find Node (via explicit resolution) but report every Homebrew-installed
/// Harness as not installed, which contradicts what `pnpm dev:daemon` sees.
pub fn cli_install_dirs(
    node_binary: &Path,
    home: Option<&Path>,
    current_path: Option<&str>,
) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut push = |candidate: PathBuf| {
        if !dirs.contains(&candidate) {
            dirs.push(candidate);
        }
    };
    if let Some(path_env) = current_path {
        for directory in path_env.split(':') {
            if !directory.trim().is_empty() {
                push(PathBuf::from(directory));
            }
        }
    }
    // The runtime we resolved is authoritative for the Daemon's own toolchain.
    if let Some(parent) = node_binary.parent() {
        push(parent.to_path_buf());
    }
    #[cfg(target_os = "macos")]
    {
        push(PathBuf::from("/opt/homebrew/bin"));
        push(PathBuf::from("/opt/homebrew/sbin"));
    }
    push(PathBuf::from("/usr/local/bin"));
    if let Some(home) = home {
        for relative in [
            ".local/bin",
            ".opencode/bin",
            ".volta/bin",
            ".fnm/current/bin",
            ".asdf/shims",
            ".local/share/mise/shims",
            ".nvm/current/bin",
            ".cargo/bin",
        ] {
            push(home.join(relative));
        }
    }
    dirs
}

/// Joins directories into one `PATH` value, dropping duplicates.
pub fn augmented_path(dirs: &[PathBuf]) -> String {
    let mut seen: Vec<String> = Vec::new();
    for directory in dirs {
        let value = directory.display().to_string();
        if value.trim().is_empty() || seen.contains(&value) {
            continue;
        }
        seen.push(value);
    }
    seen.join(":")
}

/// `spawn_supervised`, with extra environment variables for the Daemon.
///
/// The shell uses this with no extras (the app should inherit the user's
/// environment). The integration tests use it instead of mutating the test
/// binary's own process environment, which is global state shared across tests.
pub fn spawn_supervised_with_env(
    entry: &Path,
    node: &Path,
    env: &[(String, String)],
) -> Result<SupervisedDaemon, String> {
    let handshake_dir = create_handshake_dir()?;
    let handshake_file = handshake_dir.join("ready.json");

    let mut command = Command::new(node);
    command
        .arg(entry)
        // Orphan protection (ADR-0014): the pipe closes and the parent PID
        // disappears if the shell dies without a chance to run teardown.
        .arg("--exit-on-stdin-eof")
        .arg("--parent-pid")
        .arg(std::process::id().to_string())
        .arg("--ready-file")
        .arg(&handshake_file)
        .current_dir(entry.parent().unwrap_or_else(|| Path::new(".")))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Inherited `KURO_*` state is stripped BEFORE the explicit overrides, so a
    // shell or test that exports `KURO_CONTROL_TOKEN_FILE` (or a live
    // `KURO_STATE_DB`) can never redirect the supervised Daemon at that state.
    for key in inherited_kuro_vars() {
        command.env_remove(&key);
    }
    // The Daemon also needs the developer's real CLI directories: a Finder launch
    // gives it `/usr/bin:/bin:/usr/sbin:/sbin`, under which every Homebrew-installed
    // Harness would look uninstalled.
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let current_path = std::env::var("PATH").ok();
    command.env(
        "PATH",
        augmented_path(&cli_install_dirs(
            node,
            home.as_deref(),
            current_path.as_deref(),
        )),
    );
    for (key, value) in env {
        command.env(key, value);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // The Daemon leads its own process group, so a SIGKILL escalation can
        // reach it and any direct child it left behind.
        command.process_group(0);
    }

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            let _ = fs::remove_dir_all(&handshake_dir);
            return Err(format!(
                "could not start the Kuro Daemon with `{} {}`: {error}",
                node.display(),
                entry.display()
            ));
        }
    };
    // Holding this handle is what keeps the Daemon's stdin open. Dropping it (on
    // shutdown, or when this process dies) is itself a shutdown signal.
    let stdin = child.stdin.take();
    if let Some(stdout) = child.stdout.take() {
        drain_pipe(stdout, "kuro-daemon");
    }
    if let Some(stderr) = child.stderr.take() {
        drain_pipe(stderr, "kuro-daemon:error");
    }

    let pid = child.id();
    let deadline = Instant::now() + READY_TIMEOUT;
    loop {
        if handshake_file.is_file() {
            match read_and_validate_handshake(&handshake_file, pid) {
                Ok(connection) => {
                    return Ok(SupervisedDaemon {
                        connection,
                        child,
                        stdin,
                        handshake_dir,
                    });
                }
                Err(error) => {
                    // A handshake that exists but cannot be trusted is fatal: a
                    // later poll would read the same invalid document forever.
                    eprintln!("Kuro shell: {error}");
                    kill_and_reap(&mut child);
                    let _ = fs::remove_dir_all(&handshake_dir);
                    return Err(error);
                }
            }
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                let _ = fs::remove_dir_all(&handshake_dir);
                return Err(format!(
                    "the Kuro Daemon exited before it was ready ({status})"
                ));
            }
            Ok(None) => {}
            Err(error) => {
                kill_and_reap(&mut child);
                let _ = fs::remove_dir_all(&handshake_dir);
                return Err(format!("could not inspect the Daemon process: {error}"));
            }
        }
        if Instant::now() >= deadline {
            kill_and_reap(&mut child);
            let _ = fs::remove_dir_all(&handshake_dir);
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
    let started = locate_daemon_entry(app).and_then(|entry| {
        let node = node_executable()?;
        spawn_supervised(&entry, &node)
    });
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

/// A `kill(2)` liveness probe for a pid this process does NOT own (a detached
/// Harness group, for example). `SupervisedDaemon::is_alive` remains the
/// authoritative check for the Daemon itself because it also reaps the child.
pub fn process_is_alive(pid: u32) -> bool {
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
    let mut inner = state.lock();
    let Inner {
        daemon,
        startup_error,
    } = &mut *inner;
    // `is_alive` reaps an exited child via `try_wait`, so a zombie can never be
    // reported as a running Daemon.
    let running = daemon
        .as_mut()
        .map(SupervisedDaemon::is_alive)
        .unwrap_or(false);
    DaemonStatus {
        running,
        pid: daemon.as_ref().map(SupervisedDaemon::pid),
        url: daemon.as_ref().map(|daemon| daemon.connection.url.clone()),
        error: startup_error.clone(),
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
    fn a_malformed_handshake_is_refused() {
        assert!(parse_ready_handshake("not json").is_err());
    }

    #[test]
    fn only_a_loopback_daemon_url_is_accepted() {
        assert!(is_loopback_daemon_url("http://127.0.0.1:4317"));
        assert!(is_loopback_daemon_url("http://[::1]:4317"));
        for rejected in [
            "http://localhost:4317",
            "http://0.0.0.0:4317",
            "https://127.0.0.1:4317",
            "http://127.0.0.1:",
            "http://127.0.0.1:abc",
            "http://10.0.0.1:4317",
        ] {
            assert!(
                !is_loopback_daemon_url(rejected),
                "{rejected} must be refused"
            );
        }
        let remote = HANDSHAKE.replace("http://127.0.0.1:4317", "http://evil.example:4317");
        assert!(parse_ready_handshake(&remote).is_err());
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
    fn a_packaged_bundle_is_preferred_over_the_development_source_tree() {
        let candidates = daemon_entry_candidates(
            Path::new("/repo/apps/desktop/src-tauri"),
            Some(Path::new("/Applications/Kuro.app/Contents/Resources")),
            true,
        );
        assert_eq!(
            candidates.first().unwrap(),
            &PathBuf::from("/Applications/Kuro.app/Contents/Resources/daemon/main.mjs")
        );
        assert_eq!(
            candidates.last().unwrap(),
            &PathBuf::from("/repo/apps/desktop/src-tauri/../../daemon/src/main.ts")
        );
        // A RELEASE build must never depend on the workspace source tree:
        // `CARGO_MANIFEST_DIR` does not exist on a user's machine.
        let release = daemon_entry_candidates(
            Path::new("/repo/apps/desktop/src-tauri"),
            Some(Path::new("/Applications/Kuro.app/Contents/Resources")),
            false,
        );
        assert_eq!(release.len(), 3);
        assert!(!release
            .iter()
            .any(|path| path.to_string_lossy().contains("src-tauri/../../daemon")));
    }

    #[test]
    fn a_handshake_directory_is_private_and_its_name_is_unpredictable() {
        let first = create_handshake_dir().expect("a private directory is created");
        let second = create_handshake_dir().expect("a second private directory is created");
        assert_ne!(first, second, "the suffix must not be predictable");
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let metadata = fs::symlink_metadata(&first).unwrap();
            assert!(metadata.is_dir());
            assert_eq!(metadata.mode() & 0o777, 0o700);
            assert_eq!(metadata.uid(), current_uid().unwrap());
        }
        let _ = fs::remove_dir_all(&first);
        let _ = fs::remove_dir_all(&second);
    }

    #[test]
    fn a_symlinked_or_world_readable_handshake_or_token_is_refused() {
        use std::io::Write;
        let dir = create_handshake_dir().expect("private dir");
        let token = dir.join("control.token");
        let mut token_file = fs::File::create(&token).unwrap();
        token_file.write_all(b"secret-token").unwrap();
        drop(token_file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&token, fs::Permissions::from_mode(0o600)).unwrap();
        }

        let handshake = dir.join("ready.json");
        let document = HANDSHAKE
            .replace("\"pid\": 4242", &format!("\"pid\": {}", std::process::id()))
            .replace(
                "/tmp/kuro/state.db",
                &dir.join("state.db").display().to_string(),
            )
            .replace("/tmp/kuro/control.token", &token.display().to_string());
        let mut file = fs::File::create(&handshake).unwrap();
        file.write_all(document.as_bytes()).unwrap();
        drop(file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&handshake, fs::Permissions::from_mode(0o600)).unwrap();
            // A world-readable handshake is refused.
            fs::set_permissions(&handshake, fs::Permissions::from_mode(0o644)).unwrap();
            assert!(read_and_validate_handshake(&handshake, std::process::id()).is_err());
            fs::set_permissions(&handshake, fs::Permissions::from_mode(0o600)).unwrap();
            // A world-readable token file is refused.
            fs::set_permissions(&token, fs::Permissions::from_mode(0o644)).unwrap();
            assert!(read_and_validate_handshake(&handshake, std::process::id()).is_err());
            fs::set_permissions(&token, fs::Permissions::from_mode(0o600)).unwrap();
            // A symlinked token file is refused even when it points at a 0600 file.
            let link = dir.join("link.token");
            std::os::unix::fs::symlink(&token, &link).unwrap();
            let linked =
                document.replace(&token.display().to_string(), &link.display().to_string());
            let mut file = fs::File::create(&handshake).unwrap();
            file.write_all(linked.as_bytes()).unwrap();
            drop(file);
            fs::set_permissions(&handshake, fs::Permissions::from_mode(0o600)).unwrap();
            assert!(read_and_validate_handshake(&handshake, std::process::id()).is_err());
            // Restore the honest document.
            let mut file = fs::File::create(&handshake).unwrap();
            file.write_all(document.as_bytes()).unwrap();
            drop(file);
            fs::set_permissions(&handshake, fs::Permissions::from_mode(0o600)).unwrap();
        }

        // A handshake naming a different pid than the spawned child is refused.
        assert!(read_and_validate_handshake(&handshake, std::process::id() + 1).is_err());
        // A token file outside the runtime store's directory is refused.
        let moved_store = document.replace(
            &dir.join("state.db").display().to_string(),
            &dir.join("nested/state.db").display().to_string(),
        );
        let mut file = fs::File::create(&handshake).unwrap();
        file.write_all(moved_store.as_bytes()).unwrap();
        drop(file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&handshake, fs::Permissions::from_mode(0o600)).unwrap();
        }
        assert!(read_and_validate_handshake(&handshake, std::process::id()).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    fn write_executable(path: &Path) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, "#!/bin/sh\nexit 0\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    fn temp_home(label: &str) -> PathBuf {
        let home = std::env::temp_dir().join(format!(
            "kuro-node-test-{label}-{}-{}",
            std::process::id(),
            random_suffix().unwrap()
        ));
        fs::create_dir_all(&home).unwrap();
        home
    }

    #[test]
    fn the_documented_install_locations_are_searched_in_order() {
        let home = Path::new("/Users/dev");
        let candidates = node_install_candidates(Some(home));
        let position = |needle: &str| {
            candidates
                .iter()
                .position(|path| path.to_string_lossy().ends_with(needle))
                .unwrap_or_else(|| panic!("{needle} is missing from {candidates:?}"))
        };
        // volta -> fnm -> asdf -> mise -> nvm(current) -> /opt/local/bin/node
        let order = [
            ".volta/bin/node",
            ".fnm/current/bin/node",
            ".asdf/shims/node",
            ".local/share/mise/shims/node",
            ".nvm/current/bin/node",
            "/opt/local/bin/node",
        ];
        let positions: Vec<usize> = order.iter().map(|needle| position(needle)).collect();
        assert!(
            positions.windows(2).all(|pair| pair[0] < pair[1]),
            "install locations must be searched in the documented order: {candidates:?}"
        );
        #[cfg(target_os = "macos")]
        assert_eq!(
            candidates.first(),
            Some(&PathBuf::from("/opt/homebrew/bin/node"))
        );
    }

    #[test]
    fn a_simulated_finder_launch_still_finds_a_node_install() {
        // launchd gives a GUI app `/usr/bin:/bin:/usr/sbin:/sbin` and nothing
        // else, which is exactly why a bare `node` lookup is not enough. The
        // synthetic home keeps this hermetic: the point is that a candidate list
        // in the documented order is searched at all, not that this machine has
        // Homebrew installed.
        let home = temp_home("finder");
        let volta = home.join(".volta/bin/node");
        write_executable(&volta);
        // A synthetic candidate list in the documented order: the real one would
        // find this machine's own installs, which is correct but untestable.
        let candidates = vec![
            home.join("homebrew/bin/node"),
            home.join("usr-local/bin/node"),
            volta.clone(),
            home.join(".nvm/current/bin/node"),
        ];
        let resolved = resolve_node_binary(&NodeLookup {
            override_binary: None,
            path_env: Some("/usr/bin:/bin:/usr/sbin:/sbin".to_string()),
            home: Some(home.clone()),
            candidates: Some(candidates),
        })
        .expect("a volta install must be found without a shell profile");
        assert_eq!(resolved, volta);
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn an_explicit_override_wins_over_path_and_installs() {
        let home = temp_home("override");
        let explicit = home.join("custom/node");
        let on_path = home.join("bin/node");
        write_executable(&explicit);
        write_executable(&on_path);
        let resolved = resolve_node_binary(&NodeLookup {
            override_binary: Some(explicit.display().to_string()),
            path_env: Some(home.join("bin").display().to_string()),
            home: Some(home.clone()),
            candidates: None,
        })
        .expect("the explicit override must be used");
        assert_eq!(resolved, explicit);

        // A bare override name is still looked up on PATH.
        let by_name = resolve_node_binary(&NodeLookup {
            override_binary: Some("node".to_string()),
            path_env: Some(home.join("bin").display().to_string()),
            home: Some(home.clone()),
            candidates: Some(vec![]),
        })
        .expect("a bare override name resolves on PATH");
        assert_eq!(by_name, on_path);
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn an_unusable_override_is_an_actionable_error() {
        let home = temp_home("bad-override");
        let error = resolve_node_binary(&NodeLookup {
            override_binary: Some("/definitely/not/node".to_string()),
            path_env: Some("/usr/bin:/bin".to_string()),
            home: Some(home.clone()),
            candidates: Some(vec![]),
        })
        .expect_err("a missing override must be reported");
        assert!(error.contains("KURO_NODE_BINARY"), "{error}");
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn path_wins_before_the_install_locations() {
        let home = temp_home("path-first");
        let path_node = home.join("bin/node");
        let install_node = home.join(".volta/bin/node");
        write_executable(&path_node);
        write_executable(&install_node);
        let resolved = resolve_node_binary(&NodeLookup {
            override_binary: None,
            path_env: Some(home.join("bin").display().to_string()),
            home: Some(home.clone()),
            candidates: None,
        })
        .expect("PATH must be consulted first");
        assert_eq!(resolved, path_node);
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn nvm_resolves_the_highest_installed_version() {
        let home = temp_home("nvm");
        let older = home.join(".nvm/versions/node/v9.11.2/bin/node");
        let newer = home.join(".nvm/versions/node/v24.1.0/bin/node");
        let prerelease = home.join(".nvm/versions/node/v24.2.0-rc1/bin/node");
        write_executable(&older);
        write_executable(&newer);
        write_executable(&prerelease);
        let resolved = resolve_node_binary(&NodeLookup {
            override_binary: None,
            path_env: Some("/usr/bin:/bin".to_string()),
            home: Some(home.clone()),
            // Only the nvm candidates: the point is the VERSION ordering, and
            // 24.2.0-rc1 (numeric key 24.2.0) outranks 24.1.0.
            candidates: Some(nvm_node_candidates(&home)),
        })
        .expect("an nvm install must be found");
        assert_eq!(resolved, prerelease);
        assert_eq!(version_key("v24.1.0"), Some(vec![24, 1, 0]));
        assert_eq!(version_key("v9.11.2"), Some(vec![9, 11, 2]));
        assert_eq!(version_key("not-a-version"), None);
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn a_missing_runtime_is_an_actionable_error() {
        let home = temp_home("missing");
        let error = resolve_node_binary(&NodeLookup {
            override_binary: None,
            path_env: Some("/usr/bin:/bin".to_string()),
            home: Some(home.clone()),
            candidates: Some(vec![]),
        })
        .expect_err("no runtime must be reported");
        assert!(error.contains("KURO_NODE_BINARY"), "{error}");
        assert!(error.contains("Node >= 24"), "{error}");
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn the_shutdown_grace_outlasts_the_daemons_worst_case_teardown() {
        // The Daemon's teardown is NOT instantaneous: `cliAdapter` escalates
        // `SIGTERM -> SIGKILL` over DEFAULT_ABORT_ESCALATION_MS (3s) and
        // `processGroup.reap` waits up to DEFAULT_REAP_TIMEOUT_MS (5s) for each
        // detached group to reach ESRCH. A shorter shell grace would SIGKILL the
        // Daemon before it could reap a Harness group, orphaning it. This is the
        // regression guard for exactly that ordering bug.
        const DAEMON_ESCALATION: Duration = Duration::from_secs(3);
        const DAEMON_REAP: Duration = Duration::from_secs(5);
        assert!(
            SHUTDOWN_GRACE > DAEMON_ESCALATION + DAEMON_REAP,
            "SHUTDOWN_GRACE ({SHUTDOWN_GRACE:?}) must exceed the Daemon's \
             3s escalation + 5s reap so graceful teardown can always finish"
        );
    }

    #[test]
    fn a_finder_launched_daemon_gets_the_developers_cli_directories() {
        let home = Path::new("/Users/dev");
        let node = PathBuf::from("/opt/homebrew/bin/node");
        let dirs = cli_install_dirs(&node, Some(home), Some("/usr/bin:/bin:/usr/sbin:/sbin"));
        let path = augmented_path(&dirs);
        // The inherited PATH is preserved first...
        assert!(path.starts_with("/usr/bin:/bin:/usr/sbin:/sbin"), "{path}");
        // ...then the Node we resolved, Homebrew, and the user's CLI dirs.
        for expected in [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/Users/dev/.local/bin",
            "/Users/dev/.volta/bin",
            "/Users/dev/.cargo/bin",
        ] {
            assert!(
                path.split(':').any(|entry| entry == expected),
                "{expected} missing from {path}"
            );
        }
        // No entry is repeated, even though `/opt/homebrew/bin` is both the Node
        // directory and a standard install directory.
        let entries: Vec<&str> = path.split(':').collect();
        let mut unique = entries.clone();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(
            entries.len(),
            unique.len(),
            "duplicate PATH entries: {path}"
        );

        // An empty inherited PATH must not produce a leading/empty segment.
        let empty = augmented_path(&cli_install_dirs(&node, Some(home), Some("")));
        assert!(!empty.starts_with(':'), "{empty}");
        assert!(!empty.contains("::"), "{empty}");
    }

    #[test]
    fn every_inherited_kuro_override_is_stripped_from_the_daemon_child() {
        // A shell or test can export any of these; inheriting one would make the
        // supervised Daemon read or overwrite state that is not its own (most
        // dangerously a live control-token file or runtime store).
        let keys = vec![
            "KURO_CONTROL_TOKEN_FILE",
            "KURO_CONTROL_TOKEN",
            "KURO_STATE_DB",
            "KURO_HOME_REPO",
            "KURO_PORT",
            "KURO_HOST",
            "KURO_READY_FILE",
            "KURO_PARENT_PID",
            "KURO_EXIT_ON_STDIN_EOF",
            "KURO_HARNESS_DISCOVERY",
            "PATH",
            "HOME",
            "ANTHROPIC_API_KEY",
        ]
        .into_iter()
        .map(str::to_string)
        .collect::<Vec<_>>();
        let stripped = kuro_env_keys(keys);
        assert_eq!(
            stripped,
            vec![
                "KURO_CONTROL_TOKEN_FILE",
                "KURO_CONTROL_TOKEN",
                "KURO_STATE_DB",
                "KURO_HOME_REPO",
                "KURO_PORT",
                "KURO_HOST",
                "KURO_READY_FILE",
                "KURO_PARENT_PID",
                "KURO_EXIT_ON_STDIN_EOF",
                "KURO_HARNESS_DISCOVERY",
            ]
        );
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
