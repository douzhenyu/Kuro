// Prevents an extra console window on Windows in release builds; a no-op on
// macOS and Linux, where the shell is a normal GUI application.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    kuro_desktop_lib::run()
}
