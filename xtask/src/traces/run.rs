//! Runs a program under `strace`, in folders of its own and with proxy
//! settings that lead nowhere, and tells what it did and what it left.
//!
//! It needs Linux, `strace` and the right to trace a program.

use std::collections::HashSet;
use std::ffi::OsStr;
use std::fs;
use std::io::{self, Read};
use std::net::{Ipv4Addr, SocketAddr};
use std::os::unix::process::CommandExt as _;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Output, Stdio};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use super::record::{self, Record, TRACED, VERBOSE};
use super::rules::NSCD;

/// Where the proxy settings lead if a project has no listener of its own to
/// catch what follows them: the discard port, where nothing listens.
pub(crate) const BAIT: SocketAddr = SocketAddr::new(std::net::IpAddr::V4(Ipv4Addr::LOCALHOST), 9);

/// Longer than any scenario's own patience, so that one that hangs ends
/// with a report rather than with the time limit of a job.
pub(crate) const LONGEST_RUN: Duration = Duration::from_mins(20);

/// The in-memory folder, where a program may make a working folder.
const SHARED_MEMORY: &str = "/dev/shm";

/// The most that is kept of each stream of what a program says, in bytes.
const LONGEST_OUTPUT: usize = 16 * 1024 * 1024;

/// The most files and folders that the watched folders may hold.
const MOST_WATCHED: usize = 1_000_000;

/// The variables that say where the program keeps what it writes.
const FOLDERS: &[&str] = &["HOME", "XDG_CACHE_HOME", "TMPDIR"];

/// The settings of a proxy, in every spelling that a library might read,
/// each with the scheme of its address. The last two would name what goes
/// around it.
const PROXIES: &[(&str, &str)] = &[
    ("http_proxy", "http://"),
    ("HTTP_PROXY", "http://"),
    ("https_proxy", "http://"),
    ("HTTPS_PROXY", "http://"),
    ("all_proxy", "socks5://"),
    ("ALL_PROXY", "socks5://"),
    ("no_proxy", ""),
    ("NO_PROXY", ""),
];

/// A program to trace.
#[derive(Clone, Debug)]
pub(crate) struct Traced<'a> {
    /// The run's name, which its folder has.
    pub(crate) name: &'a str,
    /// The program's path.
    pub(crate) program: &'a Path,
    /// Its arguments.
    pub(crate) arguments: Vec<&'a OsStr>,
    /// Variables it is given, besides those that every run has: none of the
    /// proxy settings, and none of those that name its folders.
    pub(crate) env: Vec<(&'a str, &'a OsStr)>,
    /// Variables it must not have: none of the proxy settings.
    pub(crate) unset: Vec<&'a str>,
    /// Where the proxy settings lead.
    pub(crate) bait: SocketAddr,
    /// Folders watched for what the run leaves at any depth, besides its own
    /// and `/dev/shm`. Nothing else may write there meanwhile. A folder in one
    /// that this user can't read is not looked into.
    pub(crate) watched: Vec<&'a str>,
    /// How long it may take.
    pub(crate) limit: Duration,
    /// The home folder, where one run is to find what another left, such as
    /// for a start from kept state. Without it the run has one of its own.
    pub(crate) home: Option<&'a Home>,
    /// The folder where the record is kept of a run that had to be stopped, as
    /// `<name>.strace`.
    pub(crate) records: Option<&'a Path>,
}

impl<'a> Traced<'a> {
    /// Returns a run of `program` with nothing set.
    pub(crate) fn new(name: &'a str, program: &'a Path) -> Self {
        Self {
            name,
            program,
            arguments: Vec::new(),
            env: Vec::new(),
            unset: Vec::new(),
            bait: BAIT,
            watched: Vec::new(),
            limit: LONGEST_RUN,
            home: None,
            records: None,
        }
    }

    /// Runs it to its end.
    ///
    /// # Errors
    ///
    /// Fails as [`Traced::start`] and [`Running::finish`] do.
    pub(crate) fn run(&self) -> Result<Run, String> {
        self.start()?.finish()
    }

    /// Starts it, for a program that is used while it runs.
    ///
    /// # Errors
    ///
    /// Fails where `strace` cannot be started, where a variable is given or
    /// taken away that the run rests on, and where nscd runs, since a lookup
    /// of a host through it would look like one of a user.
    pub(crate) fn start(&self) -> Result<Running, String> {
        self.keeps_what_it_rests_on()?;
        if let Some(nscd) = NSCD.iter().find(|socket| Path::new(socket).exists()) {
            return Err(format!(
                "nscd runs here ({nscd}), and a lookup through it would not show"
            ));
        }
        let made = |error| format!("could not make a folder for the run: {error}");
        let name = format!("traced-{}-{}", std::process::id(), self.name);
        let folder = std::env::temp_dir().join(name);
        if folder.exists() {
            fs::remove_dir_all(&folder).map_err(made)?;
        }
        fs::create_dir_all(&folder).map_err(made)?;
        let home = match self.home {
            Some(home) => home.path().to_owned(),
            None => folder.join("home"),
        };
        for inner in ["cache", "tmp"] {
            fs::create_dir_all(home.join(inner)).map_err(made)?;
        }
        let watched: Vec<PathBuf> = [SHARED_MEMORY]
            .iter()
            .chain(&self.watched)
            .map(PathBuf::from)
            .collect();
        // What an earlier run left in its home is not told of as new there.
        let shared = self.home.map(|home| home.0.0.clone());
        let own: Vec<_> = [folder.clone()].into_iter().chain(shared).collect();
        let before = names(&watched, &own)?;
        let log = folder.join("strace.log");
        let mut command = Command::new("strace");
        // The end of each process is recorded, which shows that the record
        // is whole.
        command.args(["-f", "-q", "-e", TRACED, "-e", VERBOSE, "-o"]);
        command.arg(&log);
        command.arg(self.program).args(&self.arguments);
        self.environment(&mut command, &home);
        let started = Group::start(&mut command)?;
        Ok(Running {
            started,
            until: Instant::now() + self.limit,
            limit: self.limit,
            folder: Folder(folder),
            home,
            own,
            watched,
            before,
            log,
            kept: self
                .records
                .map(|folder| folder.join(format!("{}.strace", self.name))),
        })
    }

    fn keeps_what_it_rests_on(&self) -> Result<(), String> {
        let is_proxys = |name: &str| PROXIES.iter().any(|(setting, _)| *setting == name);
        let mut given = self.env.iter().map(|(name, _)| *name);
        if let Some(name) = given.find(|name| is_proxys(name) || FOLDERS.contains(name)) {
            return Err(format!("{name} is the run's own to set"));
        }
        match self.unset.iter().find(|name| is_proxys(name)) {
            Some(name) => Err(format!("{name} is in every run")),
            None => Ok(()),
        }
    }

    fn environment(&self, command: &mut Command, home: &Path) {
        command
            .env("HOME", home)
            .env("XDG_CACHE_HOME", home.join("cache"))
            .env("TMPDIR", home.join("tmp"))
            // An agent of whoever runs the proof is not to be asked.
            .env_remove("SSH_AUTH_SOCK");
        for (setting, scheme) in PROXIES {
            let to = if scheme.is_empty() {
                String::new()
            } else {
                format!("{scheme}{}", self.bait)
            };
            command.env(setting, to);
        }
        for variable in &self.unset {
            command.env_remove(variable);
        }
        command.envs(self.env.iter().copied());
    }
}

/// A folder that goes when the run is over.
#[derive(Debug)]
struct Folder(PathBuf);

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// A home folder that several runs have, one after the other. It goes when it
/// is dropped.
#[derive(Debug)]
pub(crate) struct Home(Folder);

impl Home {
    /// Makes an empty one.
    ///
    /// # Errors
    ///
    /// Fails where the folder cannot be made.
    pub(crate) fn new(name: &str) -> Result<Self, String> {
        let name = format!("traced-{}-{name}-home", std::process::id());
        let folder = std::env::temp_dir().join(name);
        let made = |error| format!("could not make a home folder: {error}");
        if folder.exists() {
            fs::remove_dir_all(&folder).map_err(made)?;
        }
        fs::create_dir_all(&folder).map_err(made)?;
        Ok(Self(Folder(folder)))
    }

    pub(crate) fn path(&self) -> &Path {
        &self.0.0
    }
}

/// A traced program that runs. Dropping it stops it, with all it started.
#[derive(Debug)]
pub(crate) struct Running {
    started: Group,
    until: Instant,
    limit: Duration,
    /// Holds the record, and goes with the run.
    #[expect(dead_code, reason = "it is there to be dropped")]
    folder: Folder,
    home: PathBuf,
    /// The folders of the run, which are not among what is new.
    own: Vec<PathBuf>,
    watched: Vec<PathBuf>,
    before: HashSet<PathBuf>,
    log: PathBuf,
    /// Where the record goes if it has to be stopped.
    kept: Option<PathBuf>,
}

/// What a traced run did.
#[derive(Debug)]
pub(crate) struct Run {
    /// How it ended and what it wrote.
    pub(crate) output: Output,
    /// The calls it made.
    pub(crate) record: Record,
    /// What `strace` wrote, to keep where a run has to be looked into.
    pub(crate) log: String,
    /// What is left: paths under its home folder, relative to it and with
    /// folders ending in `/`, and the full paths of what is new in the
    /// folders watched.
    pub(crate) left: Vec<String>,
}

impl Running {
    /// Returns the id of the traced program, once it has started.
    pub(crate) fn id(&self) -> Option<u32> {
        let log = fs::read_to_string(&self.log).ok()?;
        // Until the first line is whole, `strace` has not become the program.
        let (first, _) = log.split_once('\n')?;
        first.split_whitespace().next()?.parse().ok()
    }

    /// Returns the program's home folder.
    pub(crate) fn home(&self) -> PathBuf {
        self.home.clone()
    }

    /// Returns what it did until now, to be held to what it may do until then
    /// by [`wrong_so_far`](super::rules::wrong_so_far).
    ///
    /// # Errors
    ///
    /// Fails where there is no record yet.
    pub(crate) fn so_far(&self) -> Result<Record, String> {
        let log = self.record()?;
        // The last line may be half written.
        let whole = log.rfind('\n').map_or("", |end| &log[..=end]);
        if whole.is_empty() {
            return Err("the program has not begun".to_owned());
        }
        Ok(record::read(whole))
    }

    fn record(&self) -> Result<String, String> {
        let log = fs::read(&self.log).map_err(|error| format!("no record of strace: {error}"))?;
        Ok(record::without_environment(&String::from_utf8_lossy(&log)))
    }

    /// Keeps the record of a run that was stopped, and says where.
    fn keep(&self) -> String {
        let Some(file) = &self.kept else {
            return String::new();
        };
        let keep = |log: String| {
            let folder = file.parent().map_or(Ok(()), fs::create_dir_all);
            let kept = folder.and_then(|()| fs::write(file, log));
            kept.map_err(|error| error.to_string())
        };
        match self.record().and_then(keep) {
            Ok(()) => format!("\n--- its record is in {}", file.display()),
            Err(error) => format!("\n--- its record could not be kept: {error}"),
        }
    }

    /// Waits for its end.
    ///
    /// # Errors
    ///
    /// Fails where it is still running at its limit, and stops it then, and
    /// where the record or what it left cannot be read.
    pub(crate) fn finish(mut self) -> Result<Run, String> {
        let Some(status) = self.started.ended(self.until)? else {
            self.started.stop();
            return Err(format!(
                "still running after {:?}, and stopped; it said:\n{}{}",
                self.limit,
                String::from_utf8_lossy(&self.started.stderr.so_far()),
                self.keep()
            ));
        };
        let output = self.started.output(status, self.until, self.limit);
        let output = output.map_err(|error| error + &self.keep())?;
        let log = self.record()?;
        let mut left = Vec::new();
        all_under(&self.home(), "", &mut left)?;
        // The folders it was given are not of its making.
        left.retain(|path| path != "cache/" && path != "tmp/");
        let now = names(&self.watched, &self.own)?;
        // A new folder stands for all that is in it.
        let is_new = |path: &Path| now.contains(path) && !self.before.contains(path);
        let mut new: Vec<_> = now.difference(&self.before).collect();
        new.retain(|path| !path.parent().is_some_and(is_new));
        new.sort();
        left.extend(new.iter().map(|path| path.display().to_string()));
        Ok(Run {
            output,
            record: record::read(&log),
            log,
            left,
        })
    }
}

/// What a run may leave.
#[derive(Clone, Debug, Default)]
pub(crate) struct Keeps<'a> {
    /// Files and folders, as [`Run::left`] names them.
    pub(crate) paths: Vec<&'a str>,
    /// The applications that keep their state in a folder of their name
    /// under the cache folder.
    pub(crate) applications: Vec<&'a str>,
    /// The files of such a state.
    pub(crate) files: Vec<&'a str>,
}

impl Keeps<'_> {
    /// Returns what of `left` should not be there.
    pub(crate) fn wrong(&self, left: &[String]) -> Vec<String> {
        let wrong = left.iter().filter(|path| {
            let state = path
                .strip_prefix("cache/")
                .and_then(|rest| rest.split_once('/'));
            let kept = state.is_some_and(|(folder, file)| {
                (file.is_empty() || self.files.contains(&file)) && self.is_state(folder)
            });
            !kept && !self.paths.contains(&path.as_str())
        });
        wrong.map(|path| format!("left {path} behind")).collect()
    }

    /// Returns whether a folder holds the state of one of the applications,
    /// on Tor or on a private network, whose state is kept under the name
    /// followed by `.private-` and a part of the network's.
    fn is_state(&self, folder: &str) -> bool {
        self.applications.iter().any(|application| {
            let Some(rest) = folder.strip_prefix(application) else {
                return false;
            };
            rest.is_empty()
                || rest.strip_prefix(".private-").is_some_and(|part| {
                    !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_hexdigit())
                })
        })
    }
}

/// Runs `command` to its end, or stops it with all it started once `limit`
/// has passed.
///
/// # Errors
///
/// Fails where it cannot be started, and where it was stopped, with what it
/// wrote to standard error until then. It is stopped too where it ended and
/// something it started still holds its output.
pub(crate) fn within(command: &mut Command, limit: Duration) -> Result<Output, String> {
    let until = Instant::now() + limit;
    let mut started = Group::start(command)?;
    let Some(status) = started.ended(until)? else {
        started.stop();
        let said = started.stderr.so_far();
        let said = String::from_utf8_lossy(&said);
        return Err(format!(
            "still running after {limit:?}, and stopped; it said:\n{said}"
        ));
    };
    started.output(status, until, limit)
}

/// A program and all it starts, as one process group.
#[derive(Debug)]
struct Group {
    child: Child,
    ended: bool,
    stdout: Said,
    stderr: Said,
}

impl Group {
    fn start(command: &mut Command) -> Result<Self, String> {
        let mut child = command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0)
            .spawn()
            .map_err(|error| {
                format!(
                    "could not start {}: {error}",
                    command.get_program().display()
                )
            })?;
        Ok(Self {
            stdout: Said::by(child.stdout.take()),
            stderr: Said::by(child.stderr.take()),
            child,
            ended: false,
        })
    }

    /// Waits for the end until `until`.
    fn ended(&mut self, until: Instant) -> Result<Option<ExitStatus>, String> {
        loop {
            let state = self.child.try_wait();
            if let Some(status) = state.map_err(|error| format!("lost the program: {error}"))? {
                self.ended = true;
                return Ok(Some(status));
            }
            if Instant::now() >= until {
                return Ok(None);
            }
            thread::sleep(Duration::from_millis(50));
        }
    }

    /// Returns what the program that ended with `status` wrote. What it
    /// started may hold its output open, and is waited for until `until`.
    fn output(
        &self,
        status: ExitStatus,
        until: Instant,
        limit: Duration,
    ) -> Result<Output, String> {
        // What it wrote last may still be on its way.
        let until = until.max(Instant::now() + Duration::from_secs(1));
        while !(self.stdout.is_whole() && self.stderr.is_whole()) {
            if Instant::now() >= until {
                self.stop_group();
                return Err(format!(
                    "it ended, and what it started still held its output after {limit:?}, and \
                     was stopped; it said:\n{}",
                    String::from_utf8_lossy(&self.stderr.so_far())
                ));
            }
            thread::sleep(Duration::from_millis(5));
        }
        Ok(Output {
            status,
            stdout: self.stdout.so_far(),
            stderr: self.stderr.so_far(),
        })
    }

    fn stop_group(&self) {
        // The one form that dash and bash both read.
        let group = format!("kill -s KILL -- -{}", self.child.id());
        let _ = Command::new("sh")
            .args(["-c", &group])
            .stderr(Stdio::null())
            .status();
    }

    fn stop(&mut self) {
        if !self.ended {
            stop_traced_by(self.child.id());
            self.stop_group();
            let _ = self.child.kill();
            let _ = self.child.wait();
            self.ended = true;
        }
    }
}

impl Drop for Group {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Stops every program that process `tracer` traces. One that began a session
/// of its own has left the group, and would go on without its tracer.
fn stop_traced_by(tracer: u32) {
    let tracer = format!("TracerPid:\t{tracer}\n");
    // One may start another meanwhile, so it looks until none is left.
    for _ in 0..200 {
        let Ok(processes) = fs::read_dir("/proc") else {
            return;
        };
        let traced: Vec<_> = processes
            .flatten()
            .filter_map(|process| {
                let id: u32 = process.file_name().to_str()?.parse().ok()?;
                let status = fs::read_to_string(process.path().join("status")).ok()?;
                let runs = status.contains(&tracer) && !status.contains("\nState:\tZ");
                runs.then(|| id.to_string())
            })
            .collect();
        if traced.is_empty() {
            return;
        }
        let kill = format!("kill -s KILL {}", traced.join(" "));
        let _ = Command::new("sh")
            .args(["-c", &kill])
            .stderr(Stdio::null())
            .status();
        thread::sleep(Duration::from_millis(10));
    }
}

/// What a program writes to a pipe, read as it comes, so that a full pipe
/// never holds the program up.
#[derive(Debug)]
struct Said {
    said: Arc<Mutex<Vec<u8>>>,
    reader: Option<JoinHandle<()>>,
}

impl Said {
    fn by(pipe: Option<impl Read + Send + 'static>) -> Self {
        let said = Arc::new(Mutex::new(Vec::new()));
        let filled = Arc::clone(&said);
        let reader = pipe.map(|mut pipe| {
            thread::spawn(move || {
                let mut chunk = [0; 4096];
                while let Ok(read @ 1..) = pipe.read(&mut chunk) {
                    let mut said = filled.lock().unwrap_or_else(PoisonError::into_inner);
                    let room = LONGEST_OUTPUT.saturating_sub(said.len());
                    said.extend_from_slice(&chunk[..read.min(room)]);
                }
            })
        });
        Self { said, reader }
    }

    fn so_far(&self) -> Vec<u8> {
        let said = self.said.lock();
        said.unwrap_or_else(PoisonError::into_inner).clone()
    }

    /// Returns whether everyone who could write to it has closed it.
    fn is_whole(&self) -> bool {
        self.reader.as_ref().is_none_or(JoinHandle::is_finished)
    }
}

/// Adds every file and folder under `folder` to `found`, relative to it,
/// folders ending in `/`. Links are named, not followed. A folder that
/// cannot be read fails, since it cannot be known to be empty.
fn all_under(folder: &Path, from: &str, found: &mut Vec<String>) -> Result<(), String> {
    let unread = |error| format!("could not read {}: {error}", folder.display());
    for entry in fs::read_dir(folder).map_err(unread)? {
        let entry = entry.map_err(unread)?;
        let name = format!("{from}{}", entry.file_name().to_string_lossy());
        if entry.file_type().map_err(unread)?.is_dir() {
            found.push(format!("{name}/"));
            all_under(&entry.path(), &format!("{name}/"), found)?;
        } else {
            found.push(name);
        }
    }
    Ok(())
}

/// Returns what is under each of `folders`, at any depth, but for the run's own
/// folders. Links are named, not followed. One of `folders` that is not there is
/// empty. A folder within them that is gone by now, or is another user's and
/// closed to this one, is named without what is in it.
fn names(folders: &[PathBuf], own: &[PathBuf]) -> Result<HashSet<PathBuf>, String> {
    let mut found = HashSet::new();
    let given = folders.iter().filter(|folder| folder.exists());
    let mut open: Vec<PathBuf> = given.cloned().collect();
    while let Some(folder) = open.pop() {
        let unread = |error| format!("could not read {}: {error}", folder.display());
        let entries = match fs::read_dir(&folder) {
            Err(error) if is_closed(&error) && !folders.contains(&folder) => continue,
            entries => entries.map_err(unread)?,
        };
        for entry in entries {
            let entry = entry.map_err(unread)?;
            let path = entry.path();
            if own.contains(&path) {
                continue;
            }
            match entry.file_type() {
                Ok(kind) if kind.is_dir() => open.push(path.clone()),
                Ok(_) => {}
                Err(error) if is_closed(&error) => {}
                Err(error) => return Err(unread(error)),
            }
            found.insert(path);
            if found.len() > MOST_WATCHED {
                return Err(format!(
                    "the watched folders hold more than {MOST_WATCHED} files: watch smaller ones"
                ));
            }
        }
    }
    Ok(found)
}

/// Returns whether what was to be read is gone, or closed to this user.
fn is_closed(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_run_leaves_only_what_it_may_keep() {
        let left = |paths: &[&str]| paths.iter().map(|&p| p.to_owned()).collect::<Vec<_>>();
        let nothing = Keeps::default();
        let keeps = Keeps {
            paths: vec!["hosts"],
            applications: vec!["app"],
            files: vec!["tor-state"],
        };
        let kept = left(&[
            "hosts",
            "cache/app/",
            "cache/app/tor-state",
            "cache/app.private-0aF/",
            "cache/app.private-0aF/tor-state",
        ]);
        assert_eq!(keeps.wrong(&kept), Vec::<String>::new());
        assert_eq!(nothing.wrong(&kept).len(), kept.len());
        let stray = left(&[
            "other",
            "tmp/hosts",
            "tmp/app/",
            "cache/apple/",
            "cache/app/other",
            "cache/app/tor-state/",
            "cache/app.private-/",
            "cache/app.private-xyz/",
            "/dev/shm/app",
        ]);
        assert_eq!(keeps.wrong(&stray).len(), stray.len());
    }

    #[test]
    fn what_is_new_in_a_watched_folder_is_found_at_any_depth() {
        let name = format!("traces-watched-{}", std::process::id());
        let folder = std::env::temp_dir().join(name);
        let (deep, own) = (folder.join("there/deep"), folder.join("own"));
        for one in [&deep, &own] {
            fs::create_dir_all(one).expect("a folder");
        }
        let write = |path: PathBuf| fs::write(path, "").expect("a file");
        write(own.join("one"));
        // It leads back to where it is.
        std::os::unix::fs::symlink(&folder, folder.join("link")).expect("a link");
        let gone = folder.join("none");
        let look = || names(&[folder.clone(), gone.clone()], std::slice::from_ref(&own));
        let before = look().expect("the names");
        assert_eq!(before.len(), 3, "{before:?}");
        write(deep.join("new"));
        write(own.join("two"));
        let now = look().expect("the names");
        let new: Vec<_> = now.difference(&before).collect();
        assert_eq!(new, [&deep.join("new")]);
        fs::remove_dir_all(&folder).expect("the folder removed");
    }

    #[test]
    fn a_run_past_its_limit_is_stopped_with_all_it_started() {
        let run = |script: &str, limit| {
            let mut command = Command::new("sh");
            within(command.args(["-c", script]), limit)
        };
        let ended = run("echo out; echo err >&2; exit 3", LONGEST_RUN).expect("an end");
        assert_eq!(ended.status.code(), Some(3));
        assert_eq!(
            (&ended.stdout[..], &ended.stderr[..]),
            (&b"out\n"[..], &b"err\n"[..])
        );

        let script = "sleep 600 & echo \"pid $!\" >&2; wait";
        let error = run(script, Duration::from_secs(1)).expect_err("a run that hangs");
        is_gone(&error);

        // It ends, and what it started goes on with its output.
        let script = "sleep 600 & echo \"pid $!\" >&2";
        let began = Instant::now();
        let error = run(script, Duration::from_secs(2)).expect_err("an output held");
        assert!(began.elapsed() < Duration::from_secs(60));
        is_gone(&error);
    }

    /// Waits until the program is gone whose id is in what a run said.
    fn is_gone(said: &str) {
        let pid = said.lines().find_map(|line| line.strip_prefix("pid "));
        let ask = format!("kill -0 {}", pid.expect("what it said until then"));
        let until = Instant::now() + Duration::from_secs(10);
        // The system reaps it some time after it is killed.
        while within(Command::new("sh").args(["-c", &ask]), LONGEST_RUN)
            .expect("an answer")
            .status
            .success()
        {
            assert!(Instant::now() < until, "left running");
            thread::sleep(Duration::from_millis(50));
        }
    }

    #[test]
    fn a_run_keeps_its_proxies_and_folders() {
        let program = Path::new("/p");
        let given = |name| {
            let mut traced = Traced::new("own", program);
            traced.env = vec![(name, OsStr::new("x"))];
            traced.keeps_what_it_rests_on()
        };
        let taken = |name| {
            let mut traced = Traced::new("own", program);
            traced.unset = vec![name];
            traced.keeps_what_it_rests_on()
        };
        for (name, _) in PROXIES {
            assert!(given(name).is_err() && taken(name).is_err(), "{name}");
        }
        for name in FOLDERS {
            assert!(given(name).is_err() && taken(name).is_ok(), "{name}");
        }
        assert!(given("LANG").is_ok() && taken("LANG").is_ok());
    }
}
