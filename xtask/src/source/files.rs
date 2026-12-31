//! Finds the files that the checks of the source read, and reads them.
//!
//! The whole repository is read, not only the workspace's members, so a crate
//! that is left out of the workspace is read like the others. Only what holds
//! no source of the project is left out, by [`holds_no_source`]. A file or
//! folder that cannot be read is an error, and so is a symbolic link, which
//! would show one file under two names.

use std::fs;
use std::path::{Path, PathBuf};

/// The folders of build output and packages, each with the manifest beside
/// which it is one.
const MADE: [(&str, &str); 2] = [("target", "Cargo.toml"), ("node_modules", "package.json")];

/// Returns whether the folder `name` in `folder` holds none of the project's
/// source: build output and packages, each beside the manifest it belongs
/// to, or a hidden folder. A folder of such a name anywhere else is read.
pub(crate) fn holds_no_source(folder: &Path, name: &str) -> bool {
    name.starts_with('.')
        || MADE
            .iter()
            .any(|(made, manifest)| *made == name && folder.join(manifest).is_file())
}

/// Returns whether `folder`, somewhere below `root`, is in a folder `src`, where a
/// folder `target` or `node_modules` is a module's, whatever manifest is beside it.
fn is_in_source(root: &Path, folder: &Path) -> bool {
    let below = folder.strip_prefix(root).unwrap_or(folder);
    below.components().any(|part| part.as_os_str() == "src")
}

/// Returns whether the folder `name` in `folder` is one that Cargo made, by the mark that it
/// puts into it, and not the folder of a module.
fn is_output(folder: &Path, name: &str) -> bool {
    let own = folder.join(name);
    own.join("CACHEDIR.TAG").is_file()
        && !own.join("mod.rs").exists()
        && !folder.join(format!("{name}.rs")).exists()
}

/// Returns whether a folder `name` could be one that is not read, whatever is
/// beside it. A system that ignores case opens `target` as `Target` too.
pub(crate) fn may_be_unread(name: &str) -> bool {
    name.starts_with('.') || MADE.iter().any(|(made, _)| made.eq_ignore_ascii_case(name))
}

/// Returns the file that `target`, written in the file `shown`, is, or `None`
/// where it is none of the repository.
pub(crate) fn beside(shown: &str, target: &str) -> Option<String> {
    let mut parts: Vec<&str> = shown.split('/').collect();
    parts.pop();
    if target.is_empty() || target.starts_with('/') || target.contains(['\\', ':']) {
        return None;
    }
    for part in target.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            _ => parts.push(part),
        }
    }
    Some(parts.join("/"))
}

/// Returns whether a folder that `target` goes through could be one that is not
/// read, whatever is beside it.
pub(crate) fn through_unread(target: &str) -> bool {
    target
        .split('/')
        .any(|part| !matches!(part, "." | "..") && may_be_unread(part))
}

/// Returns whether the file that `target`, written in the file `shown`, is, is one
/// that [`rust`] gives: a file in Rust, in this repository, in a folder that is
/// read.
pub(crate) fn is_read(shown: &str, target: &str) -> bool {
    let folder = target.rsplit_once('/').map_or("", |(folder, _)| folder);
    let in_rust = target
        .rsplit_once('.')
        .is_some_and(|(_, ending)| ending == "rs");
    in_rust && beside(shown, target).is_some() && !through_unread(folder)
}

/// Returns every file under `dir` whose name `wanted` accepts, in order.
///
/// # Errors
///
/// Fails where a folder cannot be read, and on a symbolic link that would
/// be read.
pub(crate) fn under(dir: &Path, wanted: &dyn Fn(&str) -> bool) -> Result<Vec<PathBuf>, String> {
    let mut found = Vec::new();
    let mut folders = vec![dir.to_owned()];
    while let Some(folder) = folders.pop() {
        let unread = |error| format!("could not read the folder {}: {error}", folder.display());
        for entry in fs::read_dir(&folder).map_err(unread)? {
            let entry = entry.map_err(unread)?;
            let path = entry.path();
            let kind = entry.file_type().map_err(unread)?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let is_folder = path.is_dir();
            let left_out = if is_folder {
                holds_no_source(&folder, &name)
                    && (name.starts_with('.')
                        || !is_in_source(dir, &folder)
                        || is_output(&folder, &name))
            } else {
                !wanted(&name)
            };
            if left_out {
                continue;
            }
            if kind.is_symlink() {
                return Err(format!(
                    "{} is a symbolic link, which the checks of the source do not follow",
                    path.display()
                ));
            }
            if is_folder {
                folders.push(path);
            } else {
                found.push(path);
            }
        }
    }
    found.sort();
    Ok(found)
}

/// Returns a problem for each entry of a project's rules that gives no reason. An
/// entry is what it is about, and its reason.
pub(crate) fn without_reason<'a>(
    list: &str,
    entries: impl IntoIterator<Item = (&'a str, &'a str)>,
) -> Vec<String> {
    let empty = entries.into_iter().filter(|(_, why)| why.trim().is_empty());
    empty
        .map(|(what, _)| format!("{list}: the entry for {what} has no reason"))
        .collect()
}

/// Returns what to do with an entry of a project's rules that is not what the code is:
/// put `entry` in its place, which has the reason that was given, or take it out where
/// the code `needs` none.
pub(crate) fn instead(needs: bool, entry: &str) -> String {
    if needs {
        format!("read each, then put in its place: {entry},")
    } else {
        "nothing needs the entry, so take it out".to_owned()
    }
}

/// Returns every file in Rust of the repository at `root`, each by the name
/// it is shown by, with its text.
///
/// # Errors
///
/// Fails as [`under`] and [`text`] do, and where there is no such file.
pub(crate) fn rust(root: &Path) -> Result<Vec<(String, String)>, String> {
    with_ending(root, ".rs")
}

/// Returns the files of the repository at `root` whose names end in
/// `ending`, as [`rust`] does.
///
/// # Errors
///
/// Fails as [`rust`] does.
pub(crate) fn with_ending(root: &Path, ending: &str) -> Result<Vec<(String, String)>, String> {
    let found = under(root, &|name| name.ends_with(ending))?;
    if found.is_empty() {
        return Err(format!("no file under {} ends in {ending}", root.display()));
    }
    found
        .iter()
        .map(|path| Ok((shown(root, path), text(path)?)))
        .collect()
}

/// Returns the text of a file.
///
/// # Errors
///
/// Fails where it cannot be read or is not text.
pub(crate) fn text(path: &Path) -> Result<String, String> {
    fs::read_to_string(path).map_err(|error| format!("could not read {}: {error}", path.display()))
}

/// Returns `file` as it is shown and listed: relative to `root`, with `/`
/// between its parts on every system.
pub(crate) fn shown(root: &Path, file: &Path) -> String {
    let parts: Vec<String> = file
        .strip_prefix(root)
        .unwrap_or(file)
        .components()
        .map(|part| part.as_os_str().to_string_lossy().into_owned())
        .collect();
    parts.join("/")
}

/// Returns whether the file `shown` is in the folder `folder` of a package:
/// `tests/x.rs` and `crates/a/tests/x.rs`, but nothing under a package's `src`,
/// which ships: neither a module of that name, such as `src/tests/x.rs`, nor a
/// package that is in such a folder itself, such as `tests/helper/src/lib.rs`.
pub(crate) fn in_folder(shown: &str, folder: &str) -> bool {
    let mut parts: Vec<&str> = shown.split('/').collect();
    parts.pop();
    parts.contains(&folder) && !parts.contains(&"src")
}

/// Returns whether the file `shown` ships nothing: a test, a benchmark or an
/// example, by its folder.
pub(crate) fn is_test(shown: &str) -> bool {
    ["tests", "benches", "examples"]
        .iter()
        .any(|folder| in_folder(shown, folder))
}

/// Returns the problems found in the file `shown`, in order of their lines
/// and each once, as they are printed.
pub(crate) fn printed(shown: &str, mut found: Vec<(usize, String)>) -> Vec<String> {
    found.sort();
    found.dedup();
    found
        .into_iter()
        .map(|(line, problem)| format!("{shown}:{line}: {problem}"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A folder of its own for one test, removed at its end.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Self {
            let path =
                std::env::temp_dir().join(format!("source-files-{}-{name}", std::process::id()));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn write(&self, file: &str, bytes: &[u8]) {
            let path = self.0.join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, bytes).unwrap();
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn everything_but_build_output_is_read() {
        let scratch = Scratch::new("all");
        for file in [
            "Cargo.toml",
            "build.rs",
            "src/lib.rs",
            // A module may have the name of the build folder.
            "src/target/mod.rs",
            "src/node_modules/mod.rs",
            // A manifest beside it makes no build output of it.
            "src/Cargo.toml",
            "src/package.json",
            // A crate that is no member of the workspace.
            "left/out/src/main.rs",
            "target/debug/made.rs",
            ".git/hidden.rs",
        ] {
            scratch.write(file, b"fn f() {}");
        }
        let names: Vec<String> = rust(&scratch.0)
            .unwrap()
            .into_iter()
            .map(|(name, _)| name)
            .collect();
        assert_eq!(
            names,
            [
                "build.rs",
                "left/out/src/main.rs",
                "src/lib.rs",
                "src/node_modules/mod.rs",
                "src/target/mod.rs",
            ]
        );
    }

    #[test]
    fn what_cannot_be_read_fails() {
        let scratch = Scratch::new("unread");
        assert!(rust(&scratch.0).unwrap_err().contains("no file"));
        assert!(rust(&scratch.0.join("none")).is_err());
        scratch.write("src/lib.rs", &[0xff, 0xfe]);
        assert!(rust(&scratch.0).unwrap_err().contains("lib.rs"));
    }

    #[cfg(unix)]
    #[test]
    fn a_link_is_refused() {
        let scratch = Scratch::new("link");
        scratch.write("src/lib.rs", b"");
        std::os::unix::fs::symlink("lib.rs", scratch.0.join("src/other.rs")).unwrap();
        assert!(rust(&scratch.0).unwrap_err().contains("symbolic link"));
    }

    #[test]
    fn only_a_packages_own_test_folders_count_as_tests() {
        for test in [
            "tests/a.rs",
            "crates/a/tests/b/c.rs",
            "examples/fetch.rs",
            "crates/a/benches/b.rs",
        ] {
            assert!(is_test(test), "{test}");
        }
        for ships in [
            "src/tests/helpers.rs",
            "src/examples/mod.rs",
            "crates/a/src/benches/b.rs",
            "tests",
            "src/tests.rs",
            // A package in such a folder ships its own source.
            "helpers/examples/src/lib.rs",
            "tests/helper/src/main.rs",
        ] {
            assert!(!is_test(ships), "{ships}");
        }
        assert!(is_test("helpers/examples/tests/a.rs"));
    }

    #[test]
    fn a_file_that_another_names_is_read_or_not() {
        for read in ["a.rs", "./a/b.rs", "../a.rs", ".a.rs"] {
            assert!(is_read("src/target/mod.rs", read), "{read}");
        }
        for unread in [
            "a.inc",
            "a",
            "",
            ".a/b.rs",
            "a/Target/b.rs",
            "node_modules/b.rs",
            "../../../a.rs",
            "/a.rs",
        ] {
            assert!(!is_read("src/target/mod.rs", unread), "{unread}");
        }
    }

    #[test]
    fn build_output_below_a_folder_src_is_not_read() {
        let folder = Scratch::new("output");
        folder.write("src/Cargo.toml", b"");
        folder.write("src/lib.rs", b"");
        folder.write("src/target/debug/build/a/out/bindings.rs", b"");
        let read = || rust(&folder.0).unwrap().len();
        // Without Cargo's mark it may be a module's.
        assert_eq!(read(), 2);
        folder.write(
            "src/target/CACHEDIR.TAG",
            b"Signature: 8a477f597d28d172789f06886806bc55",
        );
        assert_eq!(read(), 1);
        folder.write("src/target.rs", b"mod debug;");
        assert_eq!(read(), 3);
    }
}
