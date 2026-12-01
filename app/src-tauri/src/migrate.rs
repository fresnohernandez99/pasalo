//! The app identifier used to be `com.neomambi.pasalo`. On desktop the
//! identifier names the folders that hold the device identity, the settings,
//! the chats and the WebView storage (friends, chat names…), so the first run
//! under the new identifier moves the old folders over.
//!
//! Android has nothing to move: a different identifier is a different app
//! there, with its own private storage.

use std::path::PathBuf;

const OLD_IDENTIFIER: &str = "com.neomambi.pasalo";

/// Must run before Tauri starts, which creates the new folders.
pub fn old_identifier(identifier: &str) {
    if identifier == OLD_IDENTIFIER {
        return;
    }
    let mut parents: Vec<PathBuf> = [dirs::config_dir(), dirs::data_dir(), dirs::data_local_dir()]
        .into_iter()
        .flatten()
        .collect();
    // WKWebView keeps localStorage here, by bundle identifier.
    #[cfg(target_os = "macos")]
    if let Some(home) = dirs::home_dir() {
        parents.push(home.join("Library/WebKit"));
    }
    parents.sort();
    parents.dedup();
    for parent in parents {
        let (old, new) = (parent.join(OLD_IDENTIFIER), parent.join(identifier));
        if old.is_dir() && !new.exists() {
            if let Err(e) = std::fs::rename(&old, &new) {
                eprintln!("could not move {} to {}: {e}", old.display(), new.display());
            }
        }
    }
}
