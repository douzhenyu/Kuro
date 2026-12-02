fn main() {
    // Generates the Tauri context (config, capabilities, icon metadata) before
    // the crate is compiled. It is the only build-time step `cargo check` needs.
    tauri_build::build()
}
