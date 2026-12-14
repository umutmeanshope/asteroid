//! Small JSON files: app settings, recent vaults and the Google and GitHub
//! tokens live in the app config dir; each vault's sync link lives in its
//! `.asteroid` dir.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize, de::DeserializeOwned};
use asteroid_core::Vault;
use asteroid_core::vault::{META_DIR, join, write_atomic};
use tauri::{AppHandle, Manager};

use crate::state::{CmdResult, err};

/// Where settings, recent vaults and sign-ins live. Debug builds (`npm run
/// tauri dev`) use a separate `….dev` folder so testing never touches the
/// installed app's setup; the first time, it starts from a copy of the
/// release settings and recent vaults (sign-ins are not copied).
pub fn config_dir(app: &AppHandle) -> CmdResult<PathBuf> {
    let release = app.path().app_config_dir().map_err(err)?;
    let dir = if cfg!(debug_assertions) { dev_dir(&release) } else { release };
    create_private_dir(&dir).map_err(err)?;
    Ok(dir)
}

/// Only the user may look inside: the sign-in tokens are in there. Covers
/// files from earlier versions too. On Windows the app data folder already
/// is private.
fn create_private_dir(dir: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dir)?;
    #[cfg(unix)]
    fs::set_permissions(dir, std::os::unix::fs::PermissionsExt::from_mode(0o700))?;
    Ok(())
}

fn dev_dir(release: &Path) -> PathBuf {
    let name = release.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let dev = release.with_file_name(format!("{name}.dev"));
    if !dev.exists() && fs::create_dir_all(&dev).is_ok() {
        for file in [SETTINGS, RECENT] {
            let _ = fs::copy(release.join(file), dev.join(file));
        }
    }
    dev
}

pub fn read_json<T: DeserializeOwned>(app: &AppHandle, name: &str) -> Option<T> {
    let path = config_dir(app).ok()?.join(name);
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

pub fn write_json<T: Serialize>(app: &AppHandle, name: &str, value: &T) -> CmdResult<()> {
    let path = config_dir(app)?.join(name);
    write_atomic(&path, &serde_json::to_vec_pretty(value).map_err(err)?).map_err(err)
}

pub fn remove(app: &AppHandle, name: &str) -> CmdResult<()> {
    let path = config_dir(app)?.join(name);
    match fs::remove_file(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(err(e)),
        _ => Ok(()),
    }
}

pub const SETTINGS: &str = "settings.json";
pub const RECENT: &str = "recent-vaults.json";
pub const GOOGLE_TOKEN: &str = "google-token.json";
pub const GITHUB_TOKEN: &str = "github-token.json";

/// An OAuth client credential from Settings, falling back to an environment
/// variable at run time and then at build time.
pub fn credential(app: &AppHandle, key: &str, env: &str, built: Option<&'static str>) -> Option<String> {
    let settings: serde_json::Value = read_json(app, SETTINGS).unwrap_or_default();
    settings[key]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| std::env::var(env).ok().filter(|s| !s.is_empty()))
        // CI passes unset secrets as empty strings, so empty means "not built in".
        .or_else(|| built.filter(|s| !s.is_empty()).map(String::from))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentVault {
    pub path: String,
    pub name: String,
    pub opened_ms: i64,
}

/// Where a vault syncs to. Serialised with a `provider` tag, so links saved
/// before git sync existed (`{"provider":"gdrive",…}`) still load.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "provider")]
pub enum SyncLink {
    #[serde(rename = "gdrive", rename_all = "camelCase")]
    Drive { folder_id: String, folder_name: String },
    #[serde(rename = "git", rename_all = "camelCase")]
    Git { remote_url: String, repo_name: String, branch: String },
}

const SYNC_LINK: &str = "sync.json";

impl SyncLink {
    pub fn load(vault: &Vault) -> Option<Self> {
        Self::read(vault.root())
    }

    fn read(root: &Path) -> Option<Self> {
        serde_json::from_slice(&fs::read(root.join(META_DIR).join(SYNC_LINK)).ok()?).ok()
    }

    /// Whether the Drive folder `id` can be downloaded into `dest`: it's
    /// empty, or holds an earlier, unfinished download of the same folder.
    pub fn can_pull_into(dest: &Path, id: &str) -> bool {
        let empty = dest.read_dir().map(|mut d| d.next().is_none()).unwrap_or(true);
        empty || matches!(Self::read(dest), Some(Self::Drive { folder_id, .. }) if folder_id == id)
    }

    pub fn save(&self, vault: &Vault) -> CmdResult<()> {
        let json = serde_json::to_vec_pretty(self).map_err(err)?;
        vault.write_bytes(&join(META_DIR, SYNC_LINK), &json).map_err(err)
    }

    pub fn remove(vault: &Vault) -> CmdResult<()> {
        match fs::remove_file(vault.meta_dir().join(SYNC_LINK)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(err(e)),
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn config_dir_is_closed_to_other_users() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("asteroid-config-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        create_private_dir(&dir).unwrap();
        let mode = fs::metadata(&dir).unwrap().permissions().mode();
        fs::remove_dir(&dir).unwrap();
        assert_eq!(mode & 0o777, 0o700);
    }

    #[test]
    fn an_unfinished_download_can_be_continued() {
        let dir = std::env::temp_dir().join(format!("asteroid-pull-test-{}", std::process::id()));
        assert!(SyncLink::can_pull_into(&dir, "abc"), "missing folder");
        fs::create_dir_all(&dir).unwrap();
        assert!(SyncLink::can_pull_into(&dir, "abc"), "empty folder");
        fs::write(dir.join("Note.md"), "mine").unwrap();
        let unrelated = SyncLink::can_pull_into(&dir, "abc");
        let link = SyncLink::Drive { folder_id: "abc".into(), folder_name: "Notes".into() };
        link.save(&Vault::open(&dir).unwrap()).unwrap();
        let (same, other) = (SyncLink::can_pull_into(&dir, "abc"), SyncLink::can_pull_into(&dir, "xyz"));
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!((unrelated, same, other), (false, true, false));
    }

    #[test]
    fn sync_links_keep_their_saved_format() {
        let drive: SyncLink = serde_json::from_str(r#"{"provider":"gdrive","folderId":"abc","folderName":"Notes"}"#).unwrap();
        assert!(matches!(drive, SyncLink::Drive { ref folder_id, .. } if folder_id == "abc"));
        let git = SyncLink::Git { remote_url: "https://github.com/a/b.git".into(), repo_name: "a/b".into(), branch: "main".into() };
        assert_eq!(
            serde_json::to_value(&git).unwrap(),
            serde_json::json!({"provider":"git","remoteUrl":"https://github.com/a/b.git","repoName":"a/b","branch":"main"})
        );
    }
}
