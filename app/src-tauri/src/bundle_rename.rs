//! One-shot self-rename of the app bundle: `cgui.app` -> `Quayside.app`.
//!
//! The in-app updater replaces a bundle's contents at its existing path, so
//! copies that update in place would keep showing "cgui" in Finder, Launchpad
//! and Spotlight after the 1.0.0 rename. On launch, before any Tauri state
//! exists, we rename our own bundle and relaunch from the new path.
//!
//! Homebrew installs are skipped: brew's Caskroom record expects `cgui.app`,
//! so a self-renamed brew install would make the next `brew upgrade` fail.
//! Brew users get the new name via `brew reinstall`.
//!
//! Only bundles directly in `/Applications` or `~/Applications` are touched,
//! which excludes App Translocation paths, DMG mounts and build folders.

use std::path::{Path, PathBuf};

const OLD_NAME: &str = "cgui.app";
const NEW_NAME: &str = "Quayside.app";

/// Existence of any of these means Homebrew manages the install.
const CASK_DIRS: [&str; 4] = [
    "/opt/homebrew/Caskroom/cgui-visual",
    "/opt/homebrew/Caskroom/quayside",
    "/usr/local/Caskroom/cgui-visual",
    "/usr/local/Caskroom/quayside",
];

/// Why a rename was not attempted.
#[derive(Debug, PartialEq, Eq)]
pub enum Skip {
    NotInBundle,
    NotCgui,
    UnsupportedLocation,
    TargetExists,
    Homebrew,
}

/// Decide whether to rename. Pure: all filesystem knowledge comes through
/// `exists`. Returns `(from, to)` bundle paths.
pub fn plan(
    exe: &Path,
    home: &Path,
    exists: &dyn Fn(&Path) -> bool,
) -> Result<(PathBuf, PathBuf), Skip> {
    // <parent>/<name>.app/Contents/MacOS/<bin>
    let macos = exe.parent().ok_or(Skip::NotInBundle)?;
    let contents = macos.parent().ok_or(Skip::NotInBundle)?;
    let bundle = contents.parent().ok_or(Skip::NotInBundle)?;
    if macos.file_name().is_none_or(|n| n != "MacOS")
        || contents.file_name().is_none_or(|n| n != "Contents")
    {
        return Err(Skip::NotInBundle);
    }
    let name = bundle
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or(Skip::NotInBundle)?;
    if !name.eq_ignore_ascii_case(OLD_NAME) {
        return Err(Skip::NotCgui);
    }
    let parent = bundle.parent().ok_or(Skip::UnsupportedLocation)?;
    if parent != Path::new("/Applications") && parent != home.join("Applications") {
        return Err(Skip::UnsupportedLocation);
    }
    let to = parent.join(NEW_NAME);
    if exists(&to) {
        return Err(Skip::TargetExists);
    }
    if CASK_DIRS.iter().any(|d| exists(Path::new(d))) {
        return Err(Skip::Homebrew);
    }
    Ok((bundle.to_path_buf(), to))
}

#[derive(Debug)]
pub enum Outcome {
    Renamed { to: PathBuf },
    Skipped(Skip),
    Failed(std::io::Error),
}

/// Plan, then rename (atomic on one volume). No relaunch; see [`run_at_launch`].
pub fn rename_if_applicable(exe: &Path, home: &Path, exists: &dyn Fn(&Path) -> bool) -> Outcome {
    match plan(exe, home, exists) {
        Err(skip) => Outcome::Skipped(skip),
        Ok((from, to)) => match std::fs::rename(&from, &to) {
            Ok(()) => Outcome::Renamed { to },
            Err(e) => Outcome::Failed(e),
        },
    }
}

/// Call first thing in `run()`. On a successful rename, relaunches from the
/// new path and exits the process; otherwise returns and the app starts
/// normally. Never panics.
pub fn run_at_launch() {
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
        return;
    };
    match rename_if_applicable(&exe, &home, &|p| p.exists()) {
        Outcome::Skipped(reason) => eprintln!("bundle rename skipped: {reason:?}"),
        Outcome::Failed(e) => eprintln!("bundle rename failed (continuing): {e}"),
        Outcome::Renamed { to } => {
            eprintln!("bundle renamed to {}; relaunching", to.display());
            match std::process::Command::new("/usr/bin/open")
                .arg("-n")
                .arg(&to)
                .spawn()
            {
                Ok(_) => std::process::exit(0),
                // Frontend assets and tray icon are embedded in the binary,
                // so the already-running process is fine to continue.
                Err(e) => eprintln!("relaunch from {} failed (continuing): {e}", to.display()),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOME: &str = "/Users/u";

    fn none(_: &Path) -> bool {
        false
    }

    fn p(s: &str) -> Result<(PathBuf, PathBuf), Skip> {
        plan(Path::new(s), Path::new(HOME), &none)
    }

    fn pair(a: &str, b: &str) -> Result<(PathBuf, PathBuf), Skip> {
        Ok((PathBuf::from(a), PathBuf::from(b)))
    }

    #[test]
    fn happy_path_applications() {
        assert_eq!(
            p("/Applications/cgui.app/Contents/MacOS/app"),
            pair("/Applications/cgui.app", "/Applications/Quayside.app")
        );
    }

    #[test]
    fn happy_path_user_applications() {
        assert_eq!(
            p("/Users/u/Applications/cgui.app/Contents/MacOS/app"),
            pair(
                "/Users/u/Applications/cgui.app",
                "/Users/u/Applications/Quayside.app"
            )
        );
    }

    #[test]
    fn case_insensitive_name() {
        assert_eq!(
            p("/Applications/CGUI.app/Contents/MacOS/app"),
            pair("/Applications/CGUI.app", "/Applications/Quayside.app")
        );
    }

    #[test]
    fn already_renamed_not_applicable() {
        assert_eq!(
            p("/Applications/Quayside.app/Contents/MacOS/app"),
            Err(Skip::NotCgui)
        );
    }

    #[test]
    fn plain_dev_exe() {
        assert_eq!(p("/Users/u/proj/target/debug/app"), Err(Skip::NotInBundle));
    }

    #[test]
    fn wrong_inner_layout() {
        assert_eq!(
            p("/Applications/cgui.app/Other/MacOS/app"),
            Err(Skip::NotInBundle)
        );
    }

    #[test]
    fn unsupported_locations() {
        for exe in [
            "/Volumes/cgui/cgui.app/Contents/MacOS/app",
            "/private/var/folders/x/AppTranslocation/ABC/d/cgui.app/Contents/MacOS/app",
            "/Users/u/Downloads/cgui.app/Contents/MacOS/app",
            "/Applications/Sub/cgui.app/Contents/MacOS/app",
            "/Users/other/Applications/cgui.app/Contents/MacOS/app",
        ] {
            assert_eq!(p(exe), Err(Skip::UnsupportedLocation), "{exe}");
        }
    }

    #[test]
    fn target_exists() {
        let exists = |q: &Path| q == Path::new("/Applications/Quayside.app");
        assert_eq!(
            plan(
                Path::new("/Applications/cgui.app/Contents/MacOS/app"),
                Path::new(HOME),
                &exists
            ),
            Err(Skip::TargetExists)
        );
    }

    #[test]
    fn homebrew_installs_skipped() {
        for dir in CASK_DIRS {
            let exists = |q: &Path| q == Path::new(dir);
            assert_eq!(
                plan(
                    Path::new("/Applications/cgui.app/Contents/MacOS/app"),
                    Path::new(HOME),
                    &exists
                ),
                Err(Skip::Homebrew),
                "{dir}"
            );
        }
    }

    #[test]
    fn real_rename_on_temp_bundle() {
        let root = std::env::temp_dir().join(format!("bundle_rename_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let macos = root.join("Applications/cgui.app/Contents/MacOS");
        std::fs::create_dir_all(&macos).unwrap();
        let exe = macos.join("app");
        std::fs::write(&exe, b"x").unwrap();

        // Real fs for the target check; Caskroom answered "absent" so the
        // test doesn't depend on the host's Homebrew state.
        let exists = |q: &Path| !CASK_DIRS.iter().any(|d| Path::new(d) == q) && q.exists();
        let out = rename_if_applicable(&exe, &root, &exists);
        let to = root.join("Applications/Quayside.app");
        assert!(
            matches!(&out, Outcome::Renamed { to: t } if *t == to),
            "{out:?}"
        );
        assert!(to.join("Contents/MacOS/app").is_file());
        assert!(!root.join("Applications/cgui.app").exists());

        // Re-running from the renamed bundle is a no-op skip.
        let again = rename_if_applicable(&to.join("Contents/MacOS/app"), &root, &exists);
        assert!(matches!(again, Outcome::Skipped(Skip::NotCgui)));
        let _ = std::fs::remove_dir_all(&root);
    }
}
