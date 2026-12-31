//! The proof as a command, for a program in any language: its scenarios and
//! what each may do are in a file of JSON, which is read strictly. A name
//! that is not known, an exception without its reason, and a file without a
//! control run fail before anything starts.
//!
//! The file holds what every scenario has, and the `scenarios`. A scenario
//! replaces what it gives itself, in `may` key by key:
//!
//! ```json
//! {
//!   "program": "/usr/local/bin/node",
//!   "arguments": ["programs/{name}.ts"],
//!   "says": "proof: {name} passed",
//!   "may": {"tor": "must", "users": "once"},
//!   "scenarios": [
//!     {"name": "idle", "what": "loads the package", "may": {"tor": "never"}},
//!     {"name": "fetch", "what": "fetches a page",
//!      "keeps": {"applications": ["default"], "files": ["tor-state"]}},
//!     {"name": "control", "what": "a lookup and a connection around Tor",
//!      "caught": true, "program": "/bin/bash", "arguments": ["-c",
//!      "getent hosts a.example; echo > /dev/tcp/203.0.113.1/443"]}
//!   ]
//! }
//! ```
//!
//! | Key | Holds |
//! |-----|-------|
//! | `name`, `what` | A scenario's own name, which `{name}` stands for elsewhere, and what it does |
//! | `program`, `arguments` | The whole path of the program, and its arguments |
//! | `says` | What it writes when it passed, so that one that did nothing fails |
//! | `may`, `roles` | What the program may do, and by name what the programs may do that take a role of their own. The keys are the fields of [`May`] |
//! | `keeps` | What it may leave: the fields of [`Keeps`] |
//! | `through_tor` | The public addresses it reaches through Tor |
//! | `env`, `unset`, `watched` | As the fields of [`Traced`] |
//! | `minutes` | How long it may take, 20 if it does not say |
//! | `after` | The name of the scenario before it whose home folder it has, with what is left there, such as for a start from kept state. Choosing it runs that one too |
//! | `caught` | Whether it is a control: it leaks, and passes when that is seen. Controls run with every choice of scenarios |

use std::collections::{BTreeMap, HashSet};
use std::ffi::OsStr;
use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use super::relays;
use super::rules::{Expected, May, Once, Role, Start, Tor, Users, catches, wrong};
use super::run::{BAIT, Home, Keeps, LONGEST_RUN, Run, Traced};
use crate::json::Value;

/// How the command is used, after its name.
pub(crate) const USAGE: &str = "[--known FILE | --relays FILE] [--records FOLDER] [NAME]
  NAME              only the scenarios whose names contain it, and the controls
  --known FILE      the relays that the client may reach before it has a list,
                    one address a line, besides the public ones, which are
                    fetched
  --relays FILE     the only relays there are, on a private network; nothing is
                    fetched
  --records FOLDER  keep there what strace wrote of each scenario that fails, or
                    that does not end";

/// What the scenarios have together, or one gives itself.
const SHARED: &[&str] = &[
    "program",
    "arguments",
    "says",
    "may",
    "roles",
    "keeps",
    "through_tor",
    "env",
    "unset",
    "watched",
    "minutes",
];

/// A scenario, with what it has of all.
#[derive(Clone, Debug)]
pub(crate) struct Scenario<'a> {
    name: &'a str,
    what: &'a str,
    program: &'a str,
    arguments: Vec<String>,
    says: String,
    /// The program's own role, then the others.
    roles: Vec<Role<'a>>,
    keeps: Keeps<'a>,
    through_tor: Vec<SocketAddr>,
    env: Vec<(&'a str, &'a str)>,
    unset: Vec<&'a str>,
    watched: Vec<&'a str>,
    limit: Duration,
    after: Option<&'a str>,
    caught: bool,
}

/// Reads `rules` and runs the scenarios that `arguments` choose, one after
/// the other, in the current folder. It says how each ended.
///
/// # Errors
///
/// Fails where the rules or the arguments cannot be read, where the relays
/// are not known, and where a scenario fails.
pub(crate) fn command(rules: &Value, arguments: &[String]) -> Result<(), String> {
    let asked = Asked::read(arguments)?;
    let all = scenarios(rules)?;
    // What a control comes after is run with it, and is not what was asked for.
    let is_asked = |one: &Scenario<'_>| {
        let named = asked.name.is_none_or(|name| one.name.contains(name));
        named && !one.caught
    };
    if !all.iter().any(is_asked) {
        let names: Vec<_> = all.iter().map(|one| one.name).collect();
        return Err(format!(
            "no scenario has {:?} in its name: {}",
            asked.name.unwrap_or_default(),
            names.join(", ")
        ));
    }
    let chosen = chosen(&all, asked.name);
    let relays = asked.relays(&chosen)?;
    // The home folders that a later scenario has too, by who had it first.
    let mut homes: BTreeMap<&str, Home> = BTreeMap::new();
    let mut failed = 0;
    for scenario in &chosen {
        println!("==> {}: {}", scenario.name, scenario.what);
        let started = Instant::now();
        let first = first(&all, scenario);
        if all.iter().any(|one| one.after == Some(scenario.name)) && scenario.after.is_none() {
            homes.insert(first, Home::new(first)?);
        }
        let wrong = scenario.passes(&relays, asked.records, homes.get(first));
        let took = started.elapsed().as_secs();
        if wrong.is_empty() {
            println!("    passed in {took} s");
        } else {
            failed += 1;
            println!("    FAILED in {took} s:\n{}", wrong.join("\n"));
        }
    }
    if failed > 0 {
        return Err(format!("{failed} of {} scenarios failed", chosen.len()));
    }
    println!("==> every scenario passed: {}", chosen.len());
    Ok(())
}

/// Returns the scenarios that have `name` in theirs, those they come after,
/// and the controls.
fn chosen<'s, 'a>(all: &'s [Scenario<'a>], name: Option<&str>) -> Vec<&'s Scenario<'a>> {
    let named = |one: &&Scenario<'_>| one.caught || name.is_none_or(|name| one.name.contains(name));
    let mut names: HashSet<&str> = all.iter().filter(named).map(|one| one.name).collect();
    // Each comes later than what it needs.
    for one in all.iter().rev() {
        if names.contains(one.name) {
            names.extend(one.after);
        }
    }
    all.iter().filter(|one| names.contains(one.name)).collect()
}

/// Returns the name of the scenario that has the home folder of `one` first.
fn first<'a>(all: &[Scenario<'a>], one: &Scenario<'a>) -> &'a str {
    let mut name = one.name;
    let mut after = one.after;
    while let Some(before) = after {
        name = before;
        let before = all.iter().find(|one| one.name == before);
        after = before.and_then(|one| one.after);
    }
    name
}

/// What the command was asked for.
#[derive(Debug, Default)]
struct Asked<'a> {
    name: Option<&'a str>,
    known: Option<&'a Path>,
    relays: Option<&'a Path>,
    records: Option<&'a Path>,
}

impl<'a> Asked<'a> {
    fn read(arguments: &'a [String]) -> Result<Self, String> {
        let mut asked = Self::default();
        let mut given = arguments.iter().map(String::as_str);
        while let Some(argument) = given.next() {
            let option = match argument {
                "--known" => &mut asked.known,
                "--relays" => &mut asked.relays,
                "--records" => &mut asked.records,
                name if !name.is_empty() && !name.starts_with('-') && asked.name.is_none() => {
                    asked.name = Some(name);
                    continue;
                }
                other => return Err(format!("{other:?} is not understood:\n{USAGE}")),
            };
            let value = given
                .next()
                .ok_or_else(|| format!("{argument} needs a path:\n{USAGE}"))?;
            if option.replace(Path::new(value)).is_some() {
                return Err(format!("{argument} is given twice"));
            }
        }
        if asked.known.is_some() && asked.relays.is_some() {
            return Err("--known adds to the public relays, and --relays replaces them".to_owned());
        }
        Ok(asked)
    }

    /// Returns the relays that `chosen` may reach, and none where no
    /// scenario reaches Tor.
    fn relays(&self, chosen: &[&Scenario<'_>]) -> Result<HashSet<SocketAddr>, String> {
        let reaches = |one: &&Scenario<'_>| one.roles.iter().any(|role| role.may.tor != Tor::Never);
        if let Some(file) = self.relays {
            return Ok(addresses(file)?.into_iter().collect());
        }
        if !chosen.iter().any(reaches) {
            return Ok(HashSet::new());
        }
        let Some(file) = self.known else {
            return Err(format!(
                "a scenario reaches Tor, so its relays are needed:\n{USAGE}"
            ));
        };
        relays::fetched(addresses(file)?)
    }
}

/// Reads a file of addresses, one a line.
fn addresses(file: &Path) -> Result<Vec<SocketAddr>, String> {
    let named = |error: &dyn std::fmt::Display| format!("{}: {error}", file.display());
    let text = fs::read_to_string(file).map_err(|error| named(&error))?;
    let lines = text.lines().map(str::trim).filter(|line| !line.is_empty());
    let found: Result<Vec<_>, _> = lines
        .map(|line| {
            line.parse()
                .map_err(|_| named(&format!("no address: {line}")))
        })
        .collect();
    match found? {
        none if none.is_empty() => Err(named(&"no relay is listed")),
        some => Ok(some),
    }
}

impl Scenario<'_> {
    /// Runs it, and returns what is wrong.
    fn passes(
        &self,
        relays: &HashSet<SocketAddr>,
        records: Option<&Path>,
        home: Option<&Home>,
    ) -> Vec<String> {
        let mut traced = Traced::new(self.name, Path::new(self.program));
        traced.arguments = self.arguments.iter().map(OsStr::new).collect();
        traced.env = self.env.iter().map(|(k, v)| (*k, OsStr::new(v))).collect();
        traced.unset.clone_from(&self.unset);
        traced.watched.clone_from(&self.watched);
        traced.limit = self.limit;
        traced.home = home;
        traced.records = records;
        let run = match traced.run() {
            Ok(run) => run,
            Err(error) => return vec![error],
        };
        let mut found = self.judged(&run, relays);
        if !found.is_empty() {
            for (stream, said) in [("said", &run.output.stdout), ("error", &run.output.stderr)] {
                let said = String::from_utf8_lossy(said);
                found.push(format!("--- its {stream}:\n{said}"));
            }
            if let Some(folder) = records {
                found.push(kept(folder, self.name, &run.log));
            }
        }
        found
    }

    fn judged(&self, run: &Run, relays: &HashSet<SocketAddr>) -> Vec<String> {
        let expected = Expected {
            program: self.program,
            roles: self.roles.clone(),
            relays,
            bait: BAIT,
            through_tor: self.through_tor.clone(),
        };
        let mut found = wrong(&run.record, &expected);
        if self.caught {
            if catches(&found) {
                return Vec::new();
            }
            found.insert(
                0,
                "a control was not caught both looking a host up and connecting around Tor, so \
                 this proof shows nothing; what was seen:"
                    .to_owned(),
            );
            return found;
        }
        if !run.output.status.success() {
            found.insert(0, format!("it ended with {}", run.output.status));
        }
        let said = |stream: &[u8]| String::from_utf8_lossy(stream).contains(&self.says);
        if !said(&run.output.stdout) && !said(&run.output.stderr) {
            found.insert(0, format!("it never said {:?}", self.says));
        }
        found.extend(self.keeps.wrong(&run.left));
        found
    }
}

/// Keeps the record of a scenario, and says where.
fn kept(folder: &Path, name: &str, log: &str) -> String {
    let file: PathBuf = folder.join(format!("{name}.strace"));
    match fs::create_dir_all(folder).and_then(|()| fs::write(&file, log)) {
        Ok(()) => format!("--- its record is in {}", file.display()),
        Err(error) => format!("--- its record could not be kept: {error}"),
    }
}

/// Reads the scenarios of `rules`.
///
/// # Errors
///
/// Fails on every key that is not known, on what is missing, on two
/// scenarios of one name, and where no control is among them.
pub(crate) fn scenarios(rules: &Value) -> Result<Vec<Scenario<'_>>, String> {
    let mut all = Keys::of(rules, "the rules")?;
    let list = all.needed("scenarios")?;
    let shared = all.shared();
    all.end()?;
    let mut found: Vec<Scenario<'_>> = Vec::new();
    for (at, one) in items(list, "scenarios")?.iter().enumerate() {
        let one = scenario(one, &shared, at)?;
        if found.iter().any(|other| other.name == one.name) {
            return Err(format!("two scenarios are named {:?}", one.name));
        }
        if let Some(after) = one.after
            && !found
                .iter()
                .any(|other| other.name == after && !other.caught)
        {
            return Err(format!(
                "{}: no scenario before it is named {after:?}, or it is a control",
                one.name
            ));
        }
        found.push(one);
    }
    if found.iter().all(|one| one.caught) {
        return Err("no scenario is given".to_owned());
    }
    if !found.iter().any(|one| one.caught) {
        return Err(
            "no scenario is a control, with \"caught\": true: a program that leaks, which shows \
             that leaks are seen"
                .to_owned(),
        );
    }
    Ok(found)
}

fn scenario<'a>(
    value: &'a Value,
    shared: &BTreeMap<&'a str, &'a Value>,
    at: usize,
) -> Result<Scenario<'a>, String> {
    let mut own = Keys::of(value, &format!("scenario {}", at + 1))?;
    let name = text(own.needed("name")?, "name")?;
    // The name is a part of the paths of its folder and its record.
    let plain = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_';
    if !name.bytes().all(plain) {
        return Err(format!(
            "{name:?} is no name: letters, digits, dashes and underscores"
        ));
    }
    name.clone_into(&mut own.at);
    let what = text(own.needed("what")?, "what")?;
    let caught = own.take("caught").map(|value| yes(value, "caught"));
    let caught = caught.transpose()?.unwrap_or_default();
    let after = own.take("after").map(|value| text(value, "after"));
    let after = after.transpose()?;
    let given = own.shared();
    own.end()?;
    let read = |key| given.get(key).or_else(|| shared.get(key)).copied();
    let inside = |error: String| format!("{name}: {error}");

    let program = read("program").ok_or_else(|| inside("no program is given".to_owned()))?;
    let program = text(program, "program").map_err(inside)?;
    if !program.starts_with('/') {
        return Err(inside(format!("{program:?} is no whole path")));
    }
    let says = match read("says") {
        Some(says) => text(says, "says").map_err(inside)?,
        None if caught => "",
        None => return Err(inside("nothing is given that it \"says\"".to_owned())),
    };
    let mut may = BTreeMap::new();
    for part in [shared.get("may"), given.get("may")].into_iter().flatten() {
        may.extend(Keys::of(part, "may").map_err(inside)?.left);
    }
    let own_may = Keys {
        at: "may".to_owned(),
        left: may,
    };
    let mut roles = vec![Role {
        name: "program",
        may: allowed(own_may).map_err(inside)?,
    }];
    if let Some(others) = read("roles") {
        for (name, may) in Keys::of(others, "roles").map_err(inside)?.left {
            if name == "program" {
                let error = "the role \"program\" is the traced program's own, in \"may\"";
                return Err(inside(error.to_owned()));
            }
            let may = allowed(Keys::of(may, name).map_err(inside)?).map_err(inside)?;
            roles.push(Role { name, may });
        }
    }
    let list = |key| read(key).map_or(Ok(Vec::new()), |value| texts(value, key));
    let arguments = list("arguments").map_err(inside)?;
    let arguments = arguments.iter().map(|one| one.replace("{name}", name));
    Ok(Scenario {
        name,
        what,
        program,
        arguments: arguments.collect(),
        says: says.replace("{name}", name),
        roles,
        keeps: read("keeps")
            .map_or(Ok(Keeps::default()), keeps)
            .map_err(inside)?,
        through_tor: read("through_tor")
            .map_or(Ok(Vec::new()), |value| parsed(value, "through_tor"))
            .map_err(inside)?,
        env: read("env").map_or(Ok(Vec::new()), env).map_err(inside)?,
        unset: list("unset").map_err(inside)?,
        watched: list("watched").map_err(inside)?,
        limit: read("minutes")
            .map_or(Ok(LONGEST_RUN), minutes)
            .map_err(inside)?,
        after,
        caught,
    })
}

/// Reads what a program may do. Every key is a field of [`May`].
fn allowed(mut keys: Keys<'_>) -> Result<May<'_>, String> {
    let mut may = May::default();
    if let Some(value) = keys.take("tor") {
        may.tor = match text(value, "tor")? {
            "never" => Tor::Never,
            "may" => Tor::May,
            "must" => Tor::Must,
            other => return Err(format!("tor is never, may or must, and not {other:?}")),
        };
    }
    if let Some(value) = keys.take("users") {
        may.users = match value.as_str() {
            Some("never") => Users::Never,
            Some("once") => Users::Once,
            Some(other) => return Err(format!("users is never or once, and not {other:?}")),
            None => {
                let mut often = Keys::of(value, "users")?;
                let why = text(often.needed("often")?, "often")?;
                often.end()?;
                Users::Often(why)
            }
        };
    }
    if let Some(value) = keys.take("connections") {
        may.connections = parsed(value, "connections")?;
    }
    if let Some(value) = keys.take("datagrams") {
        may.datagrams = parsed(value, "datagrams")?;
    }
    if let Some(value) = keys.take("datagram_hosts") {
        may.datagram_hosts = parsed(value, "datagram_hosts")?;
    }
    if let Some(value) = keys.take("resolvers") {
        may.resolvers = parsed(value, "resolvers")?;
    }
    if let Some(value) = keys.take("volunteers") {
        may.volunteers = yes(value, "volunteers")?;
    }
    if let Some(value) = keys.take("transport") {
        may.transport = yes(value, "transport")?;
    }
    if let Some(value) = keys.take("relay_ports") {
        let ports = items(value, "relay_ports")?.iter().map(port);
        let ports: Option<Vec<_>> = ports.collect();
        may.relay_ports = match ports.as_deref() {
            Some([first, last]) if first <= last => Some(*first..=*last),
            _ => return Err("relay_ports is the first port and the last".to_owned()),
        };
    }
    if let Some(value) = keys.take("sockets") {
        may.sockets = texts(value, "sockets")?;
    }
    if let Some(value) = keys.take("any_socket") {
        may.any_socket = Some(text(value, "any_socket")?);
    }
    if let Some(value) = keys.take("refused_io_uring") {
        may.refused_io_uring = Some(text(value, "refused_io_uring")?);
    }
    if let Some(value) = keys.take("no_bait") {
        may.no_bait = Some(text(value, "no_bait")?);
    }
    if let Some(value) = keys.take("reads") {
        for (file, why) in Keys::of(value, "reads")?.left {
            may.reads.push((file, text(why, file)?));
        }
    }
    if let Some(value) = keys.take("starts") {
        for one in items(value, "starts")? {
            may.starts.push(start(one)?);
        }
    }
    if let Some(value) = keys.take("once") {
        for one in items(value, "once")? {
            let mut one = Keys::of(one, "once")?;
            let opens = texts(one.needed("opens")?, "opens")?;
            let why = text(one.needed("why")?, "why")?;
            one.end()?;
            may.once.push(Once { opens, why });
        }
    }
    keys.end()?;
    Ok(may)
}

fn start(value: &Value) -> Result<Start<'_>, String> {
    let mut one = Keys::of(value, "starts")?;
    let start = Start {
        program: text(one.needed("program")?, "program")?,
        with: one
            .take("with")
            .map(|with| text(with, "with"))
            .transpose()?,
        role: one
            .take("role")
            .map(|role| text(role, "role"))
            .transpose()?,
    };
    one.end()?;
    Ok(start)
}

fn keeps(value: &Value) -> Result<Keeps<'_>, String> {
    let mut keys = Keys::of(value, "keeps")?;
    let mut list = |key| {
        keys.take(key)
            .map_or(Ok(Vec::new()), |value| texts(value, key))
    };
    let keeps = Keeps {
        paths: list("paths")?,
        applications: list("applications")?,
        files: list("files")?,
    };
    keys.end()?;
    Ok(keeps)
}

fn env(value: &Value) -> Result<Vec<(&str, &str)>, String> {
    let mut given = Vec::new();
    for (name, value) in Keys::of(value, "env")?.left {
        let value = value.as_str();
        given.push((
            name,
            value.ok_or_else(|| format!("env: {name} is no text"))?,
        ));
    }
    Ok(given)
}

fn minutes(value: &Value) -> Result<Duration, String> {
    match value.as_u64() {
        Some(minutes @ 1..=1440) => Ok(Duration::from_secs(minutes * 60)),
        _ => Err("minutes is a whole number from 1 to 1440".to_owned()),
    }
}

fn port(value: &Value) -> Option<u16> {
    value.as_u64()?.try_into().ok().filter(|port| *port > 0)
}

/// Returns a text that says something: an empty reason is none.
fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value
        .as_str()
        .filter(|text| !text.trim().is_empty())
        .ok_or_else(|| format!("{key} is no text, or an empty one"))
}

fn yes(value: &Value, key: &str) -> Result<bool, String> {
    value
        .as_bool()
        .ok_or_else(|| format!("{key} is neither true nor false"))
}

fn items<'a>(value: &'a Value, key: &str) -> Result<&'a [Value], String> {
    value
        .as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| format!("{key} is no list"))
}

fn texts<'a>(value: &'a Value, key: &str) -> Result<Vec<&'a str>, String> {
    items(value, key)?
        .iter()
        .map(|one| text(one, key))
        .collect()
}

/// Reads a list of addresses.
fn parsed<T: std::str::FromStr>(value: &Value, key: &str) -> Result<Vec<T>, String> {
    let read = |one: &str| {
        one.parse()
            .map_err(|_| format!("{key}: {one:?} is no such address"))
    };
    texts(value, key)?.into_iter().map(read).collect()
}

/// The keys of an object that are not read yet.
#[derive(Debug)]
struct Keys<'a> {
    at: String,
    left: BTreeMap<&'a str, &'a Value>,
}

impl<'a> Keys<'a> {
    fn of(value: &'a Value, at: &str) -> Result<Self, String> {
        let object = value
            .as_object()
            .ok_or_else(|| format!("{at}: no object"))?;
        Ok(Self {
            at: at.to_owned(),
            left: object
                .iter()
                .map(|(key, one)| (key.as_str(), one))
                .collect(),
        })
    }

    fn take(&mut self, key: &str) -> Option<&'a Value> {
        self.left.remove(key)
    }

    fn needed(&mut self, key: &str) -> Result<&'a Value, String> {
        self.take(key)
            .ok_or_else(|| format!("{}: {key} is missing", self.at))
    }

    /// Takes what the scenarios may have together.
    fn shared(&mut self) -> BTreeMap<&'a str, &'a Value> {
        let taken = SHARED.iter().filter_map(|key| self.left.remove_entry(key));
        taken.collect()
    }

    /// Fails where a key is left, which nothing knows.
    fn end(self) -> Result<(), String> {
        if self.left.is_empty() {
            return Ok(());
        }
        let names: Vec<_> = self.left.keys().copied().collect();
        Err(format!("{}: not known: {}", self.at, names.join(", ")))
    }
}
