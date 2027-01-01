//! Reads the record that `strace` makes of a program and of all it starts,
//! and gives each call that can reach a network, name a file or start a
//! program, with the process that made it.
//!
//! Nothing is guessed. A line, an address or a descriptor that cannot be
//! read becomes a [`Call::Unread`], which the rules never take for harmless.
//!
//! A descriptor is followed from the call that made it, through its copies.
//! One that another process passes over a Unix socket, or that `pidfd_getfd`
//! takes, is not: if its number was another socket's before, it is read as
//! that one. A message over it without an address is noticed only where the
//! record shows an IP socket and no connection of it. What is written with
//! `write` is never in the record.

use std::collections::{HashMap, HashSet, VecDeque};
use std::net::{IpAddr, SocketAddr};

/// The system calls to record, for `strace -e`: those that open sockets and
/// files, use a socket with an address, give or copy a descriptor, start
/// programs, make processes and threads, and end the sharing of descriptors,
/// which tell whose descriptors a call names. `request_key` can have the kernel
/// look a host up. A name after `?` is a call that some processors, or an older
/// `strace`, do not have.
pub(crate) const TRACED: &str = "trace=socket,bind,listen,connect,sendto,sendmsg,sendmmsg,\
                                 getsockname,socketpair,?accept,accept4,?open,openat,openat2,\
                                 io_uring_setup,execve,execveat,clone,clone3,?fork,?vfork,dup,?dup2,dup3,\
                                 fcntl,?fcntl64,unshare,?close_range,request_key";

/// [`TRACED`] for a `strace` that is older than version 5.6, such as the 4.25 of Android. It
/// has no name for the newest calls, so these are given by their numbers, which all
/// processors share. One that is made is found as a call that can't be read.
pub(crate) const TRACED_BY_NUMBER: &str = "trace=socket,bind,listen,connect,sendto,sendmsg,sendmmsg,\
     getsockname,socketpair,?accept,accept4,?open,openat,437,\
     425,execve,execveat,clone,435,?fork,?vfork,dup,?dup2,dup3,\
     fcntl,?fcntl64,unshare,436,request_key";

/// The calls whose environment is recorded, for `strace -e`. Give what it
/// writes to [`without_environment`] before it is kept or shown.
pub(crate) const VERBOSE: &str = "abbrev=!execve,execveat";

/// The settings of a proxy, in lowercase. A library may read any, in either
/// spelling. The last names what goes around it.
const PROXIES: &[&str] = &["http_proxy", "https_proxy", "all_proxy", "no_proxy"];

/// The most of a line that is shown, in characters.
const LONGEST_SHOWN: usize = 300;

/// The errors of a connection still under way, which may yet succeed.
const UNDER_WAY: &[&str] = &["EINPROGRESS", "EALREADY", INTERRUPTED];

/// The error of a call that a signal interrupted.
const INTERRUPTED: &str = "EINTR";

/// What stands for the error of a start whose result the record lacks.
const NO_RESULT: &str = "no result";

/// A variable that a program was started with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Setting {
    pub(crate) name: String,
    /// Its value, or the start of one that `strace` cut short.
    pub(crate) value: String,
    pub(crate) whole: bool,
}

/// A recorded call that the rules judge.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Call {
    /// A line that could not be read, or a socket of an unknown kind.
    Unread(String),
    /// A TCP socket.
    Stream(String),
    /// An IP socket that is not a stream.
    Datagram(String),
    /// A raw, packet or ICMP socket.
    Raw(String),
    /// A TCP socket connected to an address.
    Connect {
        /// The address.
        to: SocketAddr,
        /// Whether the system refused at once, so that nothing was reached.
        failed: bool,
        /// Whether the record shows no outcome: the call was cut off, or
        /// interrupted before it did anything that is known.
        unknown: bool,
    },
    /// A datagram socket connected to an address. What it sends afterwards
    /// is recorded without one.
    ConnectDatagram(SocketAddr),
    /// A connection to a Unix socket.
    ConnectLocal {
        /// The socket's path, or `@` and its name for an abstract one.
        path: String,
        /// Whether the system refused at once.
        failed: bool,
    },
    /// A message sent to an address.
    SendTo(SocketAddr),
    /// A message sent to a Unix socket.
    SendLocal(String),
    /// A host that the kernel was asked to look up, by the line.
    KernelLookup(String),
    /// The address the system reports for a socket of the program's own.
    Named(SocketAddr),
    /// The address the system reports for a socket that is listened on, once
    /// both are known.
    Serves(SocketAddr),
    /// A socket bound to an IP address.
    Bind(SocketAddr),
    /// A TCP socket bound to one address, at any port, which reaches nothing
    /// and shows whether the machine has the address. If the socket is then
    /// connected or listened on, a [`Call::Bind`] follows.
    Claim(SocketAddr),
    /// A socket listened on, with the IP address it was bound to. A Unix
    /// socket is not recorded.
    Listen(Option<SocketAddr>),
    /// A file opened, whether or not it was there.
    Open(String),
    /// A program started.
    Run {
        /// Its path, empty where the record shows none.
        program: String,
        /// Its arguments, the first being its name.
        arguments: Vec<String>,
        /// The system's error, such as `ENOENT`, if it did not start, or
        /// `no result` where the record does not show whether it did.
        error: Option<String>,
        /// The proxy settings it was given, but for empty ones, each with its
        /// name. `None` where the record does not say.
        proxies: Option<Vec<Setting>>,
    },
    /// Another process made, by its place in [`Record::processes`].
    Fork(usize),
    /// An `io_uring` instance, whose operations `strace` cannot see.
    IoUring {
        /// Whether the system refused it, so that there is none.
        refused: bool,
    },
}

/// A call and the process that made it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Made {
    /// The process, by number: 0 is the traced program's.
    pub(crate) by: usize,
    /// The call.
    pub(crate) call: Call,
}

/// What a traced program and all it started did.
#[derive(Clone, Debug, Default)]
pub(crate) struct Record {
    /// The calls, in the order in which they ended.
    pub(crate) calls: Vec<Made>,
    /// How many processes there were.
    pub(crate) processes: usize,
    /// Whether the record holds the end of the traced program.
    pub(crate) ended: bool,
    /// How many processes and threads have no end in the record, with those
    /// that a call may have made whose return is missing too. `strace` waits for
    /// all of them, so a whole record has the end of each.
    pub(crate) unended: usize,
}

/// What the record tells of one descriptor.
#[derive(Clone, Copy, Debug)]
struct Socket {
    kind: Kind,
    bound: Bound,
    /// Whether it is one of IP, as far as the record tells.
    ip: bool,
    /// Whether the record shows where what is sent without an address goes:
    /// to an address it was connected to, to one that connected to it, or to
    /// the other of a pair.
    joined: bool,
    listens: bool,
    /// The address that the system reported for it.
    named: Option<SocketAddr>,
}

impl Socket {
    fn seen(kind: Kind, ip: bool) -> Self {
        Self {
            kind,
            bound: Bound::Nowhere,
            ip,
            joined: false,
            listens: false,
            named: None,
        }
    }

    /// Returns one whose other end is known.
    fn joined(ip: bool) -> Self {
        Self {
            joined: true,
            ..Self::seen(Kind::Other, ip)
        }
    }

    /// Returns the address at which it serves, once it is known.
    fn serves(&self) -> Option<Call> {
        self.named.filter(|_| self.listens).map(Call::Serves)
    }
}

/// Where a socket is bound.
#[derive(Clone, Copy, Debug)]
enum Bound {
    Nowhere,
    To(SocketAddr),
    /// To no IP address, such as a Unix socket's path.
    Local,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    Tcp,
    /// Multipath TCP, which a listener may offer. A connection of it may
    /// go on to addresses that the record does not show.
    Multipath,
    Other,
}

/// The sockets of a record. A number in a process's table leads to one, and
/// copies of a descriptor lead to the same.
struct Sockets<'t> {
    table: &'t mut HashMap<u32, usize>,
    all: &'t mut Vec<Socket>,
}

impl Sockets<'_> {
    fn get(&self, fd: Option<u32>) -> Option<&Socket> {
        self.all.get(*self.table.get(&fd?)?)
    }

    fn get_mut(&mut self, fd: Option<u32>) -> Option<&mut Socket> {
        self.all.get_mut(*self.table.get(&fd?)?)
    }

    fn insert(&mut self, fd: u32, socket: Socket) {
        self.table.insert(fd, self.all.len());
        self.all.push(socket);
    }

    /// Notes that a socket is listened on, and returns where it serves.
    fn listened(&mut self, fd: Option<u32>) -> Option<Call> {
        let socket = self.get_mut(fd)?;
        socket.listens = true;
        socket.serves()
    }

    /// Notes the address that the system reports for a socket, and returns
    /// where it serves.
    fn named(&mut self, fd: Option<u32>, named: SocketAddr) -> Option<Call> {
        match self.get_mut(fd) {
            // One that was accepted without asking who connected.
            Some(known) if known.joined => known.ip = true,
            Some(known) if known.ip => {}
            // Its making is not in the record, or its number was that of
            // another socket before.
            _ => self.insert(fd?, Socket::seen(Kind::Other, true)),
        }
        let socket = self.get_mut(fd)?;
        socket.named = Some(named);
        socket.serves()
    }

    /// Makes `to` a copy of `from`. A copy of what is not known is not known
    /// either.
    fn copy(&mut self, from: Option<u32>, to: u32) {
        match from.and_then(|from| self.table.get(&from).copied()) {
            Some(socket) => _ = self.table.insert(to, socket),
            None => _ = self.table.remove(&to),
        }
    }
}

/// A thread: the process it is of, and its table of descriptors.
#[derive(Clone, Copy)]
struct Thread {
    process: usize,
    table: usize,
}

/// A call that made a process or a thread.
struct Start<'a> {
    /// The line it returned on.
    line: usize,
    /// How many lines came before it began.
    began: usize,
    by: &'a str,
    /// Whether what it made is a thread of the same process.
    thread: bool,
    /// Whether the two share their descriptors.
    shares: bool,
}

/// A call that was to make a process or a thread, and never returned.
struct Unreturned<'a> {
    began: usize,
    by: &'a str,
    /// Its thread, once that has ended.
    ended: Option<Thread>,
    /// Whether the record stops within the call, so that what it made may be
    /// missing too.
    cut: bool,
}

/// A line of the record, made whole.
#[derive(Debug, PartialEq, Eq)]
struct Line<'a> {
    /// The thread's id.
    id: &'a str,
    text: String,
    /// How many lines came before it began.
    began: usize,
}

/// Reads a whole record.
pub(crate) fn read(log: &str) -> Record {
    let lines = whole(log);
    let mut reader = Reader::new(&lines);
    let killed = killed_at_a_call(&lines);
    for (at, line) in lines.iter().enumerate() {
        if !killed.contains(&at) {
            reader.line(at, line.id, &line.text);
        }
    }
    let missing = reader.unreturned.iter().filter(|made| made.cut).count();
    reader.record.unended = reader.threads.len() + missing;
    reader.record
}

/// Returns the record without the variables that programs were started with,
/// which may hold what is secret. Of each only the proxy settings stay.
pub(crate) fn without_environment(log: &str) -> String {
    let mut kept = String::with_capacity(log.len());
    for line in log.split_inclusive('\n') {
        let text = line
            .trim_start()
            .trim_start_matches(|c: char| c.is_ascii_digit());
        let text = text.trim_start();
        let starts = ["execve(", "execveat("];
        let Some(call) = starts.iter().find(|call| text.starts_with(**call)) else {
            // Another call may have such text in the name of a file. In a line
            // of no known form it may be a start all the same.
            let is_known = ["<... ", "--- ", "+++ "]
                .iter()
                .any(|of| text.starts_with(of))
                || text.split_once('(').is_some_and(|(name, _)| is_name(name));
            kept.push_str(
                if is_known || !starts.iter().any(|call| line.contains(call)) {
                    line
                } else {
                    "the start of a program, which could not be read\n"
                },
            );
            continue;
        };
        let (before, rest) = line.split_at(line.len() - text.len() + call.len());
        let cut = "<unfinished ...>";
        let (given, end) = rest.split_at(rest.rfind(cut).unwrap_or(rest.len()));
        let place = if before.ends_with("execveat(") { 3 } else { 2 };
        let environment = parts(given).and_then(|(parts, _)| parts.get(place).copied());
        let Some(environment) = environment else {
            // What can't be read is not shown, and is no call to the reader.
            kept.push_str(&line[..line.len() - text.len()]);
            kept.push_str("the start of a program, which could not be read\n");
            continue;
        };
        let proxies = within(environment).map(|all| {
            let settings = all.into_iter().filter(|one| proxy(one).is_some());
            format!("[{}]", settings.collect::<Vec<_>>().join(", "))
        });
        let at = environment.as_ptr() as usize - given.as_ptr() as usize;
        kept.push_str(before);
        kept.push_str(&given[..at]);
        // An address, or a list that was too long to be written whole.
        let unlisted = if environment.starts_with('[') {
            "?"
        } else {
            environment
        };
        kept.push_str(proxies.as_deref().unwrap_or(unlisted));
        kept.push_str(&given[at + environment.len()..]);
        kept.push_str(end);
    }
    kept
}

/// Whether `text` is what the name of a call may be.
fn is_name(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// Returns the proxy setting that a variable is, as `strace` writes it, unless it is
/// empty.
fn proxy(variable: &str) -> Option<Setting> {
    let whole = !variable.ends_with("...");
    let text = quoted(variable.trim_end_matches("..."))?;
    let (name, value) = text.split_once('=')?;
    let is_one = PROXIES.contains(&name.to_lowercase().as_str()) && !value.is_empty();
    is_one.then(|| Setting {
        name: name.to_owned(),
        value: value.to_owned(),
        whole,
    })
}

struct Reader<'a> {
    record: Record,
    threads: HashMap<&'a str, Thread>,
    tables: Vec<HashMap<u32, usize>>,
    sockets: Vec<Socket>,
    /// The calls that made each thread, by its id, in order.
    starts: HashMap<String, VecDeque<Start<'a>>>,
    unreturned: Vec<Unreturned<'a>>,
    first: &'a str,
}

impl<'a> Reader<'a> {
    fn new(lines: &'a [Line<'a>]) -> Self {
        let first = lines.first().map_or("", |line| line.id);
        let mut starts: HashMap<String, VecDeque<Start<'a>>> = HashMap::new();
        let mut unreturned = Vec::new();
        for (at, line) in lines.iter().enumerate() {
            let (by, began) = (line.id, line.began);
            let Some(call) = Text::of(&line.text) else {
                continue;
            };
            if !matches!(call.name, "clone" | "clone3" | "fork" | "vfork") {
                continue;
            }
            let has = |flag| call.arguments.iter().any(|given| given.contains(flag));
            match (call.returned(), call.result) {
                (Some(child), _) => starts
                    .entry(child.to_string())
                    .or_default()
                    .push_back(Start {
                        line: at,
                        began,
                        by,
                        thread: has("CLONE_THREAD"),
                        shares: has("CLONE_FILES"),
                    }),
                (None, None | Some("?")) => unreturned.push(Unreturned {
                    began,
                    by,
                    ended: None,
                    cut: call.result.is_none(),
                }),
                (None, Some(_)) => {}
            }
        }
        let thread = Thread {
            process: 0,
            table: 0,
        };
        Self {
            record: Record {
                processes: 1,
                ..Record::default()
            },
            threads: HashMap::from([(first, thread)]),
            tables: vec![HashMap::new()],
            sockets: Vec::new(),
            starts,
            unreturned,
            first,
        }
    }

    fn push(&mut self, by: usize, call: Call) {
        self.record.calls.push(Made { by, call });
    }

    /// Adds a thread or a process that `by` made.
    fn add(&mut self, id: &'a str, by: Thread, thread: bool, shares: bool) -> Thread {
        let table = if shares {
            by.table
        } else {
            // A process of its own has a copy of what was open.
            self.copied(by.table)
        };
        let process = if thread {
            by.process
        } else {
            self.record.processes += 1;
            let made = self.record.processes - 1;
            self.push(by.process, Call::Fork(made));
            made
        };
        let made = Thread { process, table };
        self.threads.insert(id, made);
        made
    }

    /// Makes a copy of a table of descriptors, and returns its place.
    fn copied(&mut self, table: usize) -> usize {
        self.tables.push(self.tables[table].clone());
        self.tables.len() - 1
    }

    /// Returns the thread `id` at line `at`, which may make calls, and end,
    /// before the call that made it returns.
    fn thread(&mut self, at: usize, id: &'a str) -> Thread {
        if let Some(known) = self.threads.get(id) {
            return *known;
        }
        // A call that began later made a later one with this id.
        let start = self.starts.get_mut(id).and_then(|starts| {
            let made = starts.front().is_some_and(|start| start.began <= at);
            made.then(|| starts.pop_front()).flatten()
        });
        if let Some(start) = start {
            let by = self.thread(at, start.by);
            return self.add(id, by, start.thread, start.shares);
        }
        let by = self.unreturned_maker(at).unwrap_or_else(|| {
            let line = format!("calls of {id}, and the record does not show what started it");
            self.push(0, Call::Unread(line));
            Thread {
                process: 0,
                table: 0,
            }
        });
        self.add(id, by, false, false)
    }

    /// Returns who made a thread by a call that never returned, if there is
    /// one answer.
    fn unreturned_maker(&mut self, at: usize) -> Option<Thread> {
        let mut makers = Vec::new();
        let mut place = 0;
        while place < self.unreturned.len() {
            let Unreturned {
                began, by, ended, ..
            } = self.unreturned[place];
            if began <= at {
                let known = ended.or_else(|| self.threads.get(by).copied());
                makers.push((place, known?));
            }
            place += 1;
        }
        let (place, maker) = *makers.first()?;
        let same = makers
            .iter()
            .all(|(_, other)| (other.process, other.table) == (maker.process, maker.table));
        same.then(|| {
            self.unreturned.remove(place);
            maker
        })
    }

    /// Forgets the thread `id`, whose id may be given to another.
    fn end(&mut self, at: usize, id: &'a str) {
        // It may have made no call, and its maker's may not have returned.
        let thread = self.thread(at, id);
        for made in &mut self.unreturned {
            if made.by == id && made.began <= at && made.ended.is_none() {
                made.ended = Some(thread);
            }
        }
        self.threads.remove(id);
    }

    fn line(&mut self, at: usize, id: &'a str, line: &'a str) {
        if line.starts_with("---") {
            return;
        }
        if let Some(other) = superseded_by(line) {
            // Another thread of its process started a program, and has its id
            // from now on.
            let thread = self.thread(at, other);
            self.threads.remove(other);
            self.threads.insert(id, thread);
            return;
        }
        if is_end(line) {
            self.end(at, id);
            self.record.ended |= id == self.first;
            return;
        }
        let Thread { process, mut table } = self.thread(at, id);
        let Some(call) = Text::of(line) else {
            self.push(process, Call::Unread(shown(line)));
            return;
        };
        if matches!(call.name, "clone" | "clone3" | "fork" | "vfork") {
            let Some(child) = call.returned().map(|child| child.to_string()) else {
                return;
            };
            // It is gone from the list if it has made a call or ended already.
            let start = self.starts.get_mut(&child).and_then(|starts| {
                let returned = starts.front().is_some_and(|start| start.line == at);
                returned.then(|| starts.pop_front()).flatten()
            });
            if let Some(start) = start {
                let id = call.result.unwrap_or_default();
                let id = id.split_whitespace().next().unwrap_or_default();
                self.add(id, Thread { process, table }, start.thread, start.shares);
            }
            return;
        }
        if call.ends_sharing() {
            table = self.copied(table);
            self.threads.insert(id, Thread { process, table });
        }
        let mut found = Vec::new();
        let mut sockets = Sockets {
            table: &mut self.tables[table],
            all: &mut self.sockets,
        };
        read_call(&call, line, &mut sockets, &mut found);
        for call in found {
            self.push(process, call);
        }
    }
}

/// Returns the thread that ended the others of its process to start a program,
/// and took the id of the first, which this line is of.
fn superseded_by(line: &str) -> Option<&str> {
    let other = line.strip_prefix("+++ superseded by execve in pid ")?;
    let other = other.strip_suffix(" +++")?;
    let is_id = !other.is_empty() && other.bytes().all(|byte| byte.is_ascii_digit());
    is_id.then_some(other)
}

/// Returns whether the line is the end of a thread.
fn is_end(line: &str) -> bool {
    let ends = ["+++ exited with ", "+++ killed by "];
    ends.iter().any(|end| line.starts_with(end)) && line.ends_with(" +++")
}

/// Returns where the lines are of a call that a thread was killed at, before the system
/// did anything of it.
///
/// `strace` stops a thread as it enters a call, and then asks which call it is. The
/// thread leaves that stop by itself only where it is killed, as each other thread is
/// when one ends the process, and the system then skips the call. `strace` has no answer
/// and writes `???(`. That is so only where the thread's end is all that follows.
fn killed_at_a_call(lines: &[Line<'_>]) -> HashSet<usize> {
    let mut ending = HashSet::new();
    let mut killed = HashSet::new();
    for (at, line) in lines.iter().enumerate().rev() {
        if is_end(&line.text) {
            ending.insert(line.id);
        } else if ending.remove(line.id) && is_unknown(&line.text) {
            killed.insert(at);
        }
    }
    killed
}

/// Returns whether the line is a call of which `strace` learnt nothing, `???() = ?`.
fn is_unknown(line: &str) -> bool {
    line.strip_prefix("???(").is_some_and(|rest| {
        let rest = rest.trim();
        rest.is_empty()
            || rest.strip_prefix(')').is_some_and(|result| {
                let result = result.trim_start().strip_prefix('=');
                result.is_some_and(|result| result.trim() == "?")
            })
    })
}

/// Returns each call of the record as one line, after the id of the thread
/// that made it.
///
/// A call interrupted by another thread's is written in two lines,
/// `connect(3, … <unfinished ...>` and later `<... connect resumed>) = 0`.
/// They are joined at the place of the second, since what the system fills
/// in is written there. A call that never ended stands where its thread
/// did, or last, as far as it was written. An end without its start becomes
/// a line that is no call.
fn whole(log: &str) -> Vec<Line<'_>> {
    const CUT: &str = "<unfinished ...>";
    let mut lines = Vec::new();
    let mut unfinished: Vec<Line<'_>> = Vec::new();
    for line in log.lines().filter(|line| !line.trim().is_empty()) {
        let text = line.trim_start();
        let digits = text.len() - text.trim_start_matches(|c: char| c.is_ascii_digit()).len();
        let (id, text) = text.split_at(digits);
        let text = text.trim_start();
        let open = unfinished.iter().position(|other| other.id == id);
        let resumed = text
            .strip_prefix("<... ")
            .and_then(|rest| rest.split_once(" resumed>"));
        if let Some((name, end)) = resumed {
            let start = open.map(|at| unfinished.remove(at));
            lines.push(match start {
                Some(start) if start.text.split('(').next() == Some(name) => Line {
                    // An exit during the call marks its end as cut again.
                    text: start.text + end.trim_end_matches(CUT),
                    ..start
                },
                _ => Line {
                    id,
                    text: format!("the end of {name}, whose start is not there"),
                    began: lines.len(),
                },
            });
            continue;
        }
        // A thread does nothing else during a call, so one still open is
        // over: the thread ended, or its id is another's by now.
        if let Some(at) = open
            && !text.starts_with("---")
        {
            lines.push(unfinished.remove(at));
        }
        // The start of a program ends under the id that its thread took.
        if let Some(other) = superseded_by(text)
            && let Some(start) = unfinished.iter_mut().find(|start| start.id == other)
        {
            start.id = id;
        }
        let began = lines.len();
        let (start, list) = match text.strip_suffix(CUT) {
            Some(start) => (start, &mut unfinished),
            None => (text, &mut lines),
        };
        list.push(Line {
            id,
            text: start.to_owned(),
            began,
        });
    }
    lines.extend(unfinished);
    lines
}

/// A call as `strace` writes it.
struct Text<'a> {
    name: &'a str,
    arguments: Vec<&'a str>,
    /// What follows the ` = `, or `None` for a call that did not end.
    result: Option<&'a str>,
}

impl<'a> Text<'a> {
    fn of(line: &'a str) -> Option<Self> {
        let (name, rest) = line.split_once('(')?;
        if !is_name(name) {
            return None;
        }
        let (arguments, end) = parts(rest)?;
        let result = match end {
            None => None,
            Some(after) => Some(after.trim_start().strip_prefix('=')?.trim()),
        };
        Some(Self {
            name,
            arguments,
            result,
        })
    }

    fn argument(&self, at: usize) -> &'a str {
        self.arguments.get(at).copied().unwrap_or("")
    }

    /// Returns the number the call returned, if it did and did not fail.
    fn returned(&self) -> Option<u32> {
        self.result?.split_whitespace().next()?.parse().ok()
    }

    /// Returns the error of a call that failed, such as `ENOENT`.
    fn error(&self) -> Option<&'a str> {
        let after = self.result?.strip_prefix("-1")?;
        Some(after.split_whitespace().next().unwrap_or("an error"))
    }

    fn descriptor(&self) -> Option<u32> {
        self.argument(0).parse().ok()
    }

    /// Returns whether the thread has descriptors of its own from here on, which
    /// it may have shared before.
    fn ends_sharing(&self) -> bool {
        let asks = match self.name {
            "execve" | "execveat" => true,
            "unshare" => has(self.argument(0), "CLONE_FILES"),
            "close_range" => has(self.argument(2), "CLOSE_RANGE_UNSHARE"),
            _ => false,
        };
        asks && self.returned() == Some(0)
    }

    /// Returns whether it copies a descriptor to the number it returns.
    fn copies(&self) -> bool {
        match self.name {
            "dup" | "dup2" | "dup3" => true,
            "fcntl" | "fcntl64" => {
                matches!(self.argument(1), "F_DUPFD" | "F_DUPFD_CLOEXEC")
            }
            _ => false,
        }
    }
}

/// Returns whether `flags`, as `strace` writes them, have `flag`.
fn has(flags: &str, flag: &str) -> bool {
    flags.split('|').any(|given| given == flag)
}

/// Splits `text` at its commas, up to the bracket that closes it. Commas and
/// brackets within brackets, strings and comments are the parts' own.
/// Returns the parts and what follows the bracket, or `None` in its place
/// if the text ends first. Returns nothing where a string does not end, or
/// a bracket closes another.
fn parts(text: &str) -> Option<(Vec<&str>, Option<&str>)> {
    let mut found = Vec::new();
    let mut open: Vec<char> = Vec::new();
    let mut from = 0;
    let mut chars = text.char_indices();
    let mut end = None;
    while let Some((at, c)) = chars.next() {
        match c {
            '"' => loop {
                match chars.next()?.1 {
                    '\\' => _ = chars.next()?,
                    '"' => break,
                    _ => {}
                }
            },
            '/' if text[at..].starts_with("/*") => {
                let close = at + text[at..].find("*/")? + 1;
                while chars.next()?.0 < close {}
            }
            '(' => open.push(')'),
            '[' => open.push(']'),
            '{' => open.push('}'),
            ')' | ']' | '}' => match open.pop() {
                Some(expected) if expected == c => {}
                Some(_) => return None,
                None => {
                    end = Some(at);
                    break;
                }
            },
            ',' if open.is_empty() => {
                found.push(text[from..at].trim());
                from = at + 1;
            }
            _ => {}
        }
    }
    let last = text[from..end.unwrap_or(text.len())].trim();
    if !(found.is_empty() && last.is_empty()) {
        found.push(last);
    }
    Some((found, end.map(|at| &text[at + 1..])))
}

/// Returns the parts within the brackets of `text`, such as `{a=1, b=2}`.
fn within(text: &str) -> Option<Vec<&str>> {
    let inside = text.strip_prefix(['{', '['])?;
    let (parts, end) = parts(inside)?;
    end?.is_empty().then_some(parts)
}

/// Returns the value of the field `name` in a structure's parts.
fn field<'a>(parts: &[&'a str], name: &str) -> Option<&'a str> {
    parts
        .iter()
        .find_map(|part| part.strip_prefix(name)?.strip_prefix('='))
}

/// Returns the content of the string that `text` begins with, or nothing if
/// it holds no string or only the start of one.
fn quoted(text: &str) -> Option<String> {
    let mut bytes = Vec::new();
    let mut chars = text.strip_prefix('"')?.chars().peekable();
    loop {
        match chars.next()? {
            '"' => break,
            '\\' => match chars.next()? {
                'n' => bytes.push(b'\n'),
                't' => bytes.push(b'\t'),
                'r' => bytes.push(b'\r'),
                'v' => bytes.push(0x0b),
                'f' => bytes.push(0x0c),
                digit @ '0'..='7' => {
                    let mut value = digit.to_digit(8)?;
                    for _ in 0..2 {
                        let Some(next) = chars.peek().and_then(|c| c.to_digit(8)) else {
                            break;
                        };
                        value = value * 8 + next;
                        chars.next();
                    }
                    bytes.push(u8::try_from(value).ok()?);
                }
                other => bytes.extend(other.to_string().bytes()),
            },
            other => bytes.extend(other.to_string().bytes()),
        }
    }
    let rest: String = chars.collect();
    (!rest.starts_with("...")).then(|| String::from_utf8_lossy(&bytes).into_owned())
}

/// A socket address among a call's arguments.
enum Address {
    Ip(SocketAddr),
    /// A Unix socket, with its path if it has one.
    Local(Option<String>),
    /// The kernel, by netlink.
    Kernel,
    /// One of `AF_UNSPEC`. It disconnects a socket, but Linux sends a datagram
    /// over IPv4 to the address that the rest of it holds.
    NoFamily,
    /// No address, which is that of the connection.
    Missing,
}

/// Reads an address, or returns nothing if it cannot be read.
fn address(text: &str) -> Option<Address> {
    if text == "NULL" {
        return Some(Address::Missing);
    }
    let parts = within(text)?;
    let number = |name| {
        let port = field(&parts, name)?.strip_prefix("htons(")?;
        port.strip_suffix(')')?.parse::<u16>().ok()
    };
    match field(&parts, "sa_family")? {
        "AF_INET" => {
            let ip = field(&parts, "sin_addr")?.strip_prefix("inet_addr(")?;
            let ip: IpAddr = quoted(ip)?.parse().ok()?;
            Some(Address::Ip(SocketAddr::new(ip, number("sin_port")?)))
        }
        "AF_INET6" => {
            let ip = parts
                .iter()
                .find_map(|part| part.strip_prefix("inet_pton(AF_INET6, "))?;
            let ip: IpAddr = quoted(ip)?.parse().ok()?;
            Some(Address::Ip(SocketAddr::new(ip, number("sin6_port")?)))
        }
        "AF_UNIX" => Some(Address::Local(match field(&parts, "sun_path") {
            None => None,
            Some(name) => Some(match name.strip_prefix('@') {
                Some(name) => format!("@{}", quoted(name)?),
                None => quoted(name)?,
            }),
        })),
        "AF_NETLINK" => Some(Address::Kernel),
        "AF_UNSPEC" => Some(Address::NoFamily),
        _ => None,
    }
}

/// Returns a line, cut to fit in a message.
fn shown(line: &str) -> String {
    match line.char_indices().nth(LONGEST_SHOWN) {
        Some((end, _)) => format!("{}…", &line[..end]),
        None => line.to_owned(),
    }
}

/// Returns the address a socket was bound to in a way that alone reaches no
/// one: a TCP socket, at one address and any port.
fn claimed(socket: Option<&Socket>) -> Option<SocketAddr> {
    let socket = socket.filter(|socket| socket.kind != Kind::Other)?;
    match socket.bound {
        Bound::To(address) => Some(address).filter(is_claim),
        Bound::Nowhere | Bound::Local => None,
    }
}

fn is_claim(address: &SocketAddr) -> bool {
    address.port() == 0 && !address.ip().is_unspecified()
}

/// Reads a `bind`, and notes where its socket is bound.
fn bind(call: &Text<'_>, line: &str, sockets: &mut Sockets<'_>, found: &mut Vec<Call>) {
    let address = address(call.argument(1));
    let ip = match address {
        Some(Address::Ip(ip)) => Some(ip),
        _ => None,
    };
    let socket = sockets.get_mut(call.descriptor());
    let stream = socket.as_ref().is_some_and(|s| s.kind != Kind::Other);
    // The attempt is judged whatever came of it, but only a bind that worked
    // tells where the socket listens.
    if call.returned() == Some(0) {
        let bound = ip.map_or(Bound::Local, Bound::To);
        if let Some(socket) = socket {
            socket.bound = bound;
        } else if let Some(fd) = call.descriptor() {
            let socket = Socket::seen(Kind::Other, ip.is_some());
            sockets.insert(fd, Socket { bound, ..socket });
        }
    }
    match address {
        Some(Address::Ip(ip)) if stream && is_claim(&ip) => found.push(Call::Claim(ip)),
        Some(Address::Ip(ip)) => found.push(Call::Bind(ip)),
        Some(Address::Local(_) | Address::Kernel) => {}
        _ => found.push(Call::Unread(shown(line))),
    }
}

/// Reads a `connect`, or a message that connects its socket `to` where it goes,
/// and notes that the socket has another end.
fn connect(
    call: &Text<'_>,
    to: Option<Address>,
    line: &str,
    sockets: &mut Sockets<'_>,
    found: &mut Vec<Call>,
) {
    let unread = || Call::Unread(shown(line));
    let error = call.error();
    let failed = error.is_some_and(|e| !UNDER_WAY.contains(&e));
    // An interrupted one goes on, and its end is not in the record.
    let unknown = error == Some(INTERRUPTED) || error.is_none() && call.returned().is_none();
    if matches!(to, Some(Address::Ip(_) | Address::Local(_)))
        && let Some(socket) = sockets.get_mut(call.descriptor())
    {
        socket.joined = true;
    }
    let socket = sockets.get(call.descriptor());
    match to {
        Some(Address::Ip(to)) => {
            found.extend(claimed(socket).map(Call::Bind));
            found.push(match socket.map(|socket| socket.kind) {
                Some(Kind::Tcp) => Call::Connect {
                    to,
                    failed,
                    unknown,
                },
                Some(Kind::Other) => Call::ConnectDatagram(to),
                // A socket whose making is not in the record may be of any kind.
                Some(Kind::Multipath) | None => unread(),
            });
        }
        Some(Address::Local(Some(path))) => found.push(Call::ConnectLocal { path, failed }),
        Some(Address::Kernel | Address::NoFamily) => {}
        _ => found.push(unread()),
    }
}

/// Reads a message with the flags `flags`, sent to the address `to`.
fn message(
    call: &Text<'_>,
    to: &str,
    flags: &str,
    line: &str,
    sockets: &mut Sockets<'_>,
    found: &mut Vec<Call>,
) {
    let kind = sockets.get(call.descriptor()).map(|socket| socket.kind);
    // Over TCP, this flag connects the socket and sends the data with it. Other
    // sockets ignore it.
    if has(flags, "MSG_FASTOPEN")
        && kind != Some(Kind::Other)
        && let to @ Some(Address::Ip(_)) = address(to)
    {
        connect(call, to, line, sockets, found);
        return;
    }
    found.extend(sent(to, line, unjoined(call, sockets)));
}

/// Adds what `call` does to `found`, and to what is known of the sockets.
fn read_call(call: &Text<'_>, line: &str, sockets: &mut Sockets<'_>, found: &mut Vec<Call>) {
    let unread = || Call::Unread(shown(line));
    match call.name {
        "socket" => found.extend(made(call, line, sockets)),
        "bind" => bind(call, line, sockets, found),
        "listen" => {
            let socket = sockets.get(call.descriptor());
            found.extend(claimed(socket).map(Call::Bind));
            match socket.map_or(Bound::Nowhere, |socket| socket.bound) {
                // A Unix socket, which no other machine can reach.
                Bound::Local => {}
                Bound::To(at) => found.push(Call::Listen(Some(at))),
                Bound::Nowhere => found.push(Call::Listen(None)),
            }
            if call.returned() == Some(0) {
                found.extend(sockets.listened(call.descriptor()));
            }
        }
        "connect" => connect(call, address(call.argument(1)), line, sockets, found),
        "sendto" => {
            let (to, flags) = (call.argument(4), call.argument(3));
            message(call, to, flags, line, sockets, found);
        }
        "sendmsg" => {
            let (to, flags) = (receiver(call.argument(1)), call.argument(2));
            message(call, to, flags, line, sockets, found);
        }
        "sendmmsg" => match within(call.argument(1)) {
            // A long list is cut short with `...`, which is no message.
            Some(messages) if !messages.is_empty() => {
                let flags = call.argument(3);
                for one in messages {
                    let header = within(one).and_then(|parts| field(&parts, "msg_hdr"));
                    let to = receiver(header.unwrap_or(""));
                    message(call, to, flags, line, sockets, found);
                }
            }
            _ => found.push(unread()),
        },
        "getsockname" => {
            if let Some(Address::Ip(named)) = address(call.argument(1)) {
                found.push(Call::Named(named));
                found.extend(sockets.named(call.descriptor(), named));
            }
        }
        // Who connected came to a socket that was judged when it was listened on.
        "accept" | "accept4" => {
            if let Some(fd) = call.returned() {
                let ip = matches!(address(call.argument(1)), Some(Address::Ip(_)));
                sockets.insert(fd, Socket::joined(ip));
            }
        }
        "socketpair" => {
            if call.returned() == Some(0) {
                let pair = within(call.argument(3)).unwrap_or_default();
                for fd in pair.iter().filter_map(|fd| fd.parse().ok()) {
                    sockets.insert(fd, Socket::joined(false));
                }
            }
        }
        "open" | "openat" | "openat2" => {
            let path = call.argument(usize::from(call.name != "open"));
            found.push(quoted(path).map_or_else(unread, Call::Open));
        }
        "execve" | "execveat" => found.push(started(call)),
        "dup" | "dup2" | "dup3" | "fcntl" | "fcntl64" => {
            if let Some(to) = call.returned().filter(|_| call.copies()) {
                sockets.copy(call.descriptor(), to);
            }
        }
        // The kernel has a program look a host up for a key of this type, and
        // strace does not see that program. Keys of other types name no host.
        "request_key" => match quoted(call.argument(0)).as_deref() {
            Some("dns_resolver") => found.push(Call::KernelLookup(shown(line))),
            Some(_) => {}
            None => found.push(unread()),
        },
        // What they tell of the descriptors was noted before.
        "unshare" | "close_range" => {}
        "io_uring_setup" => found.push(Call::IoUring {
            refused: call.error().is_some(),
        }),
        _ => found.push(unread()),
    }
}

/// Reads the start of a program.
fn started(call: &Text<'_>) -> Call {
    let at = usize::from(call.name == "execveat");
    let given = within(call.argument(at + 1)).unwrap_or_default();
    let environment = call.argument(at + 2);
    // Only their count is there where strace was not asked for more.
    let proxies = (!environment.ends_with("vars */")).then(|| {
        let all = within(environment).unwrap_or_default();
        all.into_iter().filter_map(proxy).collect()
    });
    Call::Run {
        program: quoted(call.argument(at)).unwrap_or_default(),
        arguments: given.into_iter().filter_map(quoted).collect(),
        error: call
            .error()
            .or_else(|| call.returned().is_none().then_some(NO_RESULT))
            .map(str::to_owned),
        proxies,
    }
}

/// Reads a `socket`, and notes what its descriptor is.
fn made(call: &Text<'_>, line: &str, sockets: &mut Sockets<'_>) -> Option<Call> {
    let (family, of, protocol) = (call.argument(0), call.argument(1), call.argument(2));
    let ip = matches!(family, "AF_INET" | "AF_INET6");
    let has = |flag| has(of, flag);
    let kind = match protocol {
        "0" | "IPPROTO_IP" | "IPPROTO_TCP" if ip && has("SOCK_STREAM") => Kind::Tcp,
        "IPPROTO_MPTCP" if ip && has("SOCK_STREAM") => Kind::Multipath,
        _ => Kind::Other,
    };
    // A new socket has nothing of an earlier one with its number.
    if let Some(fd) = call.returned() {
        sockets.insert(fd, Socket::seen(kind, ip));
    }
    let raw = family == "AF_PACKET"
        || has("SOCK_PACKET")
        || (ip && (has("SOCK_RAW") || protocol.starts_with("IPPROTO_ICMP")));
    let text = shown(line);
    match family {
        _ if raw => Some(Call::Raw(text)),
        _ if kind != Kind::Other => Some(Call::Stream(text)),
        // Such as SCTP, which is a stream and not TCP.
        _ if ip && !has("SOCK_DGRAM") => Some(Call::Unread(text)),
        _ if ip => Some(Call::Datagram(text)),
        // A netlink socket has the raw type, and reaches only the kernel.
        "AF_UNIX" | "AF_NETLINK" => None,
        _ => Some(Call::Unread(text)),
    }
}

/// Returns whether a call that did not fail sent over an IP socket of which the
/// record shows no connection, so that only an address of its own tells where
/// to.
fn unjoined(call: &Text<'_>, sockets: &Sockets<'_>) -> bool {
    let socket = sockets.get(call.descriptor());
    call.error().is_none() && socket.is_some_and(|socket| socket.ip && !socket.joined)
}

/// Returns the address in the header of a message, or no text if it has none
/// that can be read.
fn receiver(header: &str) -> &str {
    let to = within(header).and_then(|parts| field(&parts, "msg_name"));
    to.unwrap_or("")
}

/// Returns where a message goes, by the address given for it.
fn sent(to: &str, line: &str, unjoined: bool) -> Option<Call> {
    match address(to) {
        Some(Address::Missing | Address::Kernel) if unjoined => Some(Call::Unread(shown(line))),
        Some(Address::Ip(to)) => Some(Call::SendTo(to)),
        Some(Address::Local(Some(path))) => Some(Call::SendLocal(path)),
        // The other end of the connection, which was judged when it was
        // made, the kernel, or the nameless peer of a pair.
        Some(Address::Missing | Address::Kernel | Address::Local(None)) => None,
        Some(Address::NoFamily) | None => Some(Call::Unread(shown(line))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn calls(log: &str) -> Vec<Call> {
        read(log).calls.into_iter().map(|made| made.call).collect()
    }

    fn at(address: &str) -> SocketAddr {
        address.parse().expect("an address")
    }

    fn connect(to: &str) -> Call {
        Call::Connect {
            to: at(to),
            failed: false,
            unknown: false,
        }
    }

    /// A connection of which the record shows no outcome.
    fn cut_off(to: &str) -> Call {
        Call::Connect {
            to: at(to),
            failed: false,
            unknown: true,
        }
    }

    fn unread(calls: &[Call]) -> bool {
        calls.iter().all(|call| matches!(call, Call::Unread(_)))
    }

    #[test]
    fn each_kind_of_call_is_read() {
        let log = r#"101 socket(AF_INET, SOCK_STREAM|SOCK_CLOEXEC|SOCK_NONBLOCK, IPPROTO_TCP) = 9
101 connect(9, {sa_family=AF_INET, sin_port=htons(9001), sin_addr=inet_addr("192.0.2.1")}, 16) = -1 EINPROGRESS (Operation now in progress)
101 connect(9, {sa_family=AF_INET6, sin6_port=htons(443), sin6_flowinfo=htonl(0), inet_pton(AF_INET6, "2001:db8::1", &sin6_addr), sin6_scope_id=0}, 28) = -1 ENETUNREACH (Network is unreachable)
101 socket(AF_INET6, SOCK_DGRAM|SOCK_CLOEXEC, IPPROTO_IP) = 11
101 connect(11, {sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("192.0.2.9")}, 16) = 0
101 connect(3, {sa_family=AF_UNIX, sun_path="/run/nscd/socket"}, 110) = -1 ENOENT (No such file or directory)
101 connect(3, {sa_family=AF_UNIX, sun_path=@"/tmp/.X11-unix/X0"}, 20) = 0
101 openat(AT_FDCWD, "/etc/resolv.conf", O_RDONLY|O_CLOEXEC) = 3
101 open("/etc/a\"b\\\303\244", O_RDONLY) = 3
101 openat2(AT_FDCWD, "c", {flags=O_RDONLY, resolve=0}, 24) = 3
101 sendto(11, "x", 1, MSG_NOSIGNAL, {sa_family=AF_INET, sin_port=htons(69), sin_addr=inet_addr("127.0.0.1")}, 16) = 1
101 sendmsg(11, {msg_name={sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("192.0.2.9")}, msg_namelen=16, msg_iov=[{iov_base="\0\1", iov_len=2}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, MSG_NOSIGNAL) = 2
101 getsockname(9, {sa_family=AF_INET, sin_port=htons(4000), sin_addr=inet_addr("127.0.0.1")}, [128 => 16]) = 0
101 io_uring_setup(256, {flags=0}) = 13
101 io_uring_setup(256, {flags=0}) = -1 EPERM (Operation not permitted)
101 execve("/bin/a", ["a", "--b"], 0x7ffd /* 23 vars */) = 0
101 execveat(3, "", ["a"], 0x7ffd /* 23 vars */, AT_EMPTY_PATH) = -1 ENOENT (No such file or directory)
101 +++ exited with 0 +++
"#;
        let read = read(log);
        assert!(read.ended && read.processes == 1);
        let expected = [
            connect("192.0.2.1:9001"),
            Call::Connect {
                to: at("[2001:db8::1]:443"),
                failed: true,
                unknown: false,
            },
            Call::ConnectDatagram(at("192.0.2.9:53")),
            Call::ConnectLocal {
                path: "/run/nscd/socket".to_owned(),
                failed: true,
            },
            Call::ConnectLocal {
                path: "@/tmp/.X11-unix/X0".to_owned(),
                failed: false,
            },
            Call::Open("/etc/resolv.conf".to_owned()),
            Call::Open("/etc/a\"b\\ä".to_owned()),
            Call::Open("c".to_owned()),
            Call::SendTo(at("127.0.0.1:69")),
            Call::SendTo(at("192.0.2.9:53")),
            Call::Named(at("127.0.0.1:4000")),
            Call::IoUring { refused: false },
            Call::IoUring { refused: true },
            Call::Run {
                program: "/bin/a".to_owned(),
                arguments: vec!["a".to_owned(), "--b".to_owned()],
                error: None,
                proxies: None,
            },
            Call::Run {
                program: String::new(),
                arguments: vec!["a".to_owned()],
                error: Some("ENOENT".to_owned()),
                proxies: None,
            },
        ];
        let mut found: Vec<_> = read.calls.into_iter().map(|made| made.call).collect();
        assert!(matches!(found.remove(0), Call::Stream(_)));
        assert!(matches!(found.remove(2), Call::Datagram(_)));
        assert_eq!(found, expected);
    }

    #[test]
    fn of_the_environment_only_the_proxies_are_kept() {
        let log = r#"7 execve("/bin/a", ["a", "], ["], ["KEY=se, cret]", "https_proxy=http://127.0.0.1:9", "http_proxy=http://127.0.0.1:9", "ALL_PROXY=socks5://127.0.0.1:9"..., "no_proxy=*"]) = 0
7 execve("/bin/b", ["b"], ["KEY=secret", "https_proxy="], <unfinished ...>
8 openat(AT_FDCWD, "execve(", O_RDONLY) = 3
7 <... execve resumed>) = 0
7 execveat(3, "", ["c"], [], AT_EMPTY_PATH) = 0
7 execve("/bin/d", ["d"], 0x7ffd /* 23 vars */) = 0
7 execve("/bin/e", ["e"], ["KEY=secret" = 0
7 execve("/bin/f", ["f"], ["KEY=secret) = 0
"#
        .replace("], <unfinished", "] <unfinished");
        let kept = without_environment(&log);
        assert!(!kept.contains("cret"), "{kept}");
        assert_eq!(kept.lines().count(), log.lines().count());
        let read = calls(&kept);
        let given = read.iter().filter_map(|call| match call {
            Call::Run {
                program, proxies, ..
            } => Some((program.as_str(), proxies.as_ref().map(Vec::len))),
            _ => None,
        });
        assert_eq!(
            given.collect::<Vec<_>>(),
            [
                ("/bin/a", Some(4)),
                ("/bin/b", Some(0)),
                ("", Some(0)),
                ("/bin/d", None),
                ("/bin/e", Some(0)),
            ]
        );
        let first = read.iter().find_map(|call| match call {
            Call::Run { proxies, .. } => proxies.as_ref(),
            _ => None,
        });
        let first = first.expect("a start with settings").iter();
        let shown = first.map(|one| (one.name.as_str(), one.whole));
        assert_eq!(
            shown.collect::<Vec<_>>(),
            [
                ("https_proxy", true),
                ("http_proxy", true),
                ("ALL_PROXY", false),
                ("no_proxy", true),
            ]
        );
        assert!(read.iter().any(|call| matches!(call, Call::Unread(_))));
    }

    #[test]
    fn a_call_written_in_two_lines_is_read_whole() {
        let log = r#"1 clone3({flags=CLONE_FILES|CLONE_THREAD} => {parent_tid=[2]}, 88) = 2
1 clone3({flags=CLONE_FILES|CLONE_THREAD} => {parent_tid=[3]}, 88) = 3
1 clone3({flags=CLONE_FILES|CLONE_THREAD} => {parent_tid=[4]}, 88) = 4
1 socket(AF_INET, SOCK_STREAM, IPPROTO_IP) = 7
1 sendmmsg(5,  <unfinished ...>
2 connect(7, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr("203.0.113.5")}, 16 <unfinished ...>
3 openat(AT_FDCWD, "/etc/resolv.conf", O_RDONLY|O_CLOEXEC <unfinished ...>
1 --- SIGCHLD {si_signo=SIGCHLD, si_code=CLD_EXITED, si_pid=9} ---
1 <... sendmmsg resumed>[{msg_hdr={msg_name={sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("198.51.100.1")}, msg_namelen=16, msg_iov=[{iov_base="q", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, msg_len=1}, {msg_hdr={msg_name={sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("198.51.100.2")}, msg_namelen=16, msg_iov=[{iov_base="q", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, msg_len=1}], 2, MSG_NOSIGNAL) = 2
2 <... connect resumed>)            = -1 EINPROGRESS (Operation now in progress)
4 connect(7, {sa_family=AF_INET, sin_port=htons(80), sin_addr=inet_addr("203.0.113.6")}, 16 <unfinished ...>
3 <... openat resumed>)             = 9
4 +++ exited with 0 +++
2 connect(7, {sa_family=AF_INET, sin_port=htons(81), sin_addr=inet_addr("203.0.113.6")}, 16 <unfinished ...>
"#;
        let read = calls(log);
        assert_eq!(
            read[1..],
            [
                Call::SendTo(at("198.51.100.1:53")),
                Call::SendTo(at("198.51.100.2:53")),
                connect("203.0.113.5:443"),
                Call::Open("/etc/resolv.conf".to_owned()),
                // Neither ended, so each is read as far as it was written.
                cut_off("203.0.113.6:80"),
                cut_off("203.0.113.6:81"),
            ]
        );
    }

    #[test]
    fn a_call_cut_off_twice_is_kept_both_times() {
        // The first ended with its thread, whose id another has since.
        let to = |port| {
            format!(
                "1 connect(7, {{sa_family=AF_INET, sin_port=htons({port}), \
                 sin_addr=inet_addr(\"203.0.113.6\")}}, 16 <unfinished ...>\n"
            )
        };
        let socket = "1 socket(AF_INET, SOCK_STREAM, IPPROTO_IP) = 7\n";
        let read = calls(&format!("{socket}{}{}", to(1), to(2)));
        assert_eq!(
            read[1..],
            [cut_off("203.0.113.6:1"), cut_off("203.0.113.6:2")]
        );
    }

    #[test]
    fn what_is_sent_is_never_taken_for_an_address() {
        let read = calls(
            r#"1 sendto(9, "NULL, 0) = 1", 12, 0, 0x7ffc1234, 16) = 12
1 sendto(9, ", {sa_family=AF_INET, sin_port=htons(1), sin_addr=inet_addr(\"10.0.0.1\")}", 9, 0, {sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("192.0.2.9")}, 16) = 12
1 sendmsg(9, {msg_name={sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("192.0.2.8")}, msg_namelen=16, msg_iov=[{iov_base="msg_name=NULL", iov_len=1}], msg_iovlen=1}, 0) = 1
"#,
        );
        assert!(unread(&read[..1]));
        assert_eq!(
            read[1..],
            [
                Call::SendTo(at("192.0.2.9:53")),
                Call::SendTo(at("192.0.2.8:53")),
            ]
        );
    }

    #[test]
    fn what_cannot_be_read_is_kept() {
        let log = r#"
300 socket(AF_VSOCK, SOCK_STREAM, 0) = 5
300 socket(AF_INET, SOCK_STREAM, IPPROTO_SCTP) = 5
300 connect(5, {sa_family=AF_VSOCK, svm_cid=VMADDR_CID_HOST, svm_port=0x50}, 16) = 0
300 connect(6, {sa_family=AF_INET, sin_port=htons(443), sin_addr=0x7f000001}, 16) = 0
300 connect(77, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr("192.0.2.1")}, 16) = 0
300 connect(7, 0x7ffc1234, 16) = -1 EFAULT (Bad address)
300 connect(16, {sa_family=AF_UNIX}, 2) = -1 EINVAL (Invalid argument)
300 bind(8, {sa_family=AF_PACKET, sll_protocol=htons(ETH_P_ALL), sll_ifindex=2, sll_halen=0}, 20) = 0
300 bind(8, 0x7ffc1234, 16) = -1 EFAULT (Bad address)
300 sendto(9, "x", 1, 0, {sa_family=AF_PACKET, sll_protocol=htons(ETH_P_IP), sll_ifindex=2, sll_halen=0}, 20) = 1
300 sendto(9, "x", 1, 0, 0x7ffc1234, 16) = 1
300 sendmsg(9, {msg_name=0x7ffc1234, msg_namelen=16, msg_iov=[{iov_base="x", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, 0) = 1
300 sendmsg(9, 0x7ffc1234, 0) = -1 EFAULT (Bad address)
300 sendmmsg(9, 0x7ffc1234, 2, 0) = -1 EFAULT (Bad address)
300 sendmmsg(9, [{msg_hdr={msg_name=NULL, msg_namelen=0}, msg_len=1}, ...], 200, 0) = 200
300 sendmmsg(9, [{msg_hdr={msg_name=NULL, msg_namelen=0}, msg_len=1}, {msg_hdr={msg_name=0x7ffc1234, msg_namelen=16}, msg_len=1}], 2, 0) = 2
300 openat(AT_FDCWD, 0x7ffc1234, O_RDONLY) = -1 EFAULT (Bad address)
300 openat(AT_FDCWD, "/etc/a"..., O_RDONLY) = 3
300 <... connect resumed>) = 0
300 connect(5 <unfinished ...>
300 <... bind resumed>) = 0
300 something(1) = 0
300 a line of no form
300 openat(AT_FDCWD, "/etc/a
"#;
        // Every line gives one, but for the first of two that do not fit,
        // which is kept with the second.
        let read = calls(log);
        assert_eq!(read.len(), log.lines().count() - 2, "{read:#?}");
        assert!(unread(&read), "{read:#?}");
        let long = format!(
            "1 connect(5, {{sa_family=AF_X, {}}}, 16) = 0",
            "é".repeat(900)
        );
        let cut = calls(&long).into_iter().map(|call| match call {
            Call::Unread(line) => line.chars().count(),
            _ => 0,
        });
        assert_eq!(cut.collect::<Vec<_>>(), [LONGEST_SHOWN + 1]);
    }

    #[test]
    fn what_names_no_one_is_passed_over() {
        let log = r#"
300 socket(AF_NETLINK, SOCK_RAW|SOCK_CLOEXEC, NETLINK_ROUTE) = 10
300 bind(10, {sa_family=AF_NETLINK, nl_pid=0, nl_groups=00000000}, 12) = 0
300 sendto(10, [{nlmsg_len=20, nlmsg_type=RTM_GETADDR, nlmsg_flags=NLM_F_REQUEST|NLM_F_DUMP, nlmsg_seq=1, nlmsg_pid=0}, {ifa_family=AF_UNSPEC}], 20, 0, {sa_family=AF_NETLINK, nl_pid=0, nl_groups=00000000}, 12) = 20
300 connect(10, {sa_family=AF_NETLINK, nl_pid=0, nl_groups=00000000}, 12) = 0
300 connect(11, {sa_family=AF_UNSPEC, sa_data="\0\0\0\0"}, 16) = 0
300 sendto(12, "x", 1, MSG_NOSIGNAL, NULL, 0)             = -1 EAGAIN (Resource temporarily unavailable)
301 sendto(12, "x = y", 5, MSG_NOSIGNAL, NULL, 0 <unfinished ...>) = ?
300 sendto(12, "x = y", 5, MSG_NOSIGNAL, NULL, 0 <unfinished ...>
300 <... sendto resumed>)             = 5
302 sendto(12, "x = y", 5, MSG_NOSIGNAL, NULL, 0 <unfinished ...>
300 sendmsg(13, {msg_name=NULL, msg_namelen=0, msg_iov=[{iov_base="x", iov_len=1}], msg_iovlen=1}, 0) = 1
300 sendmsg(13, {msg_name={sa_family=AF_UNIX}, msg_namelen=2, msg_iov=[{iov_base="x", iov_len=1}], msg_iovlen=1}, 0) = 1
300 socket(AF_UNIX, SOCK_DGRAM|SOCK_CLOEXEC, 0) = 14
300 bind(14, {sa_family=AF_UNIX, sun_path="/tmp/proof.sock"}, 18) = 0
300 listen(14, 128) = 0
300 getsockname(14, {sa_family=AF_UNIX, sun_path="/tmp/proof.sock"}, [18]) = 0
"#;
        let threads = "300 clone(flags=CLONE_FILES|CLONE_THREAD) = 301\n\
                       300 clone(flags=CLONE_FILES|CLONE_THREAD) = 302";
        assert_eq!(calls(&format!("{threads}{log}")), []);
    }

    #[test]
    fn a_raw_socket_is_told_from_the_others() {
        let log = "1 socket(AF_PACKET, SOCK_RAW, htons(ETH_P_ALL)) = 3\n\
                   1 socket(AF_INET, SOCK_RAW, IPPROTO_UDP) = 3\n\
                   1 socket(AF_INET, SOCK_DGRAM, IPPROTO_ICMP) = 3\n\
                   1 socket(AF_INET6, SOCK_DGRAM, IPPROTO_ICMPV6) = 3\n";
        let read = calls(log);
        assert_eq!(read.len(), 4);
        assert!(read.iter().all(|call| matches!(call, Call::Raw(_))));
    }

    #[test]
    fn a_socket_bound_and_closed_is_told_from_one_that_is_used() {
        let own = "172.17.0.3:0";
        let begin = format!(
            "1 socket(AF_INET, SOCK_STREAM|SOCK_CLOEXEC, IPPROTO_TCP) = 9\n\
             1 bind(9, {}, 16) = 0\n",
            ip("172.17.0.3", 0)
        );
        let connect_it = format!("1 connect(9, {}, 16) = 0\n", ip("192.0.2.1", 9001));
        let relay = connect("192.0.2.1:9001");
        let after = |then: &str| {
            let mut read = calls(&format!("{begin}{then}"));
            read.retain(|call| !matches!(call, Call::Stream(_)));
            read
        };
        let again = format!("1 socket(AF_INET, SOCK_STREAM, IPPROTO_TCP) = 9\n{connect_it}");
        let (claim, bind) = (Call::Claim(at(own)), Call::Bind(at(own)));
        assert_eq!(after(&again), [claim.clone(), relay.clone()]);
        assert_eq!(after(&connect_it), [claim.clone(), bind.clone(), relay]);
        assert_eq!(
            after("1 listen(9, 128) = 0\n"),
            [claim, bind.clone(), Call::Listen(Some(at(own)))]
        );
        let datagram = begin.replace("SOCK_STREAM", "SOCK_DGRAM");
        assert_eq!(calls(&datagram).last(), Some(&bind));
    }

    fn ip(ip: &str, port: u16) -> String {
        format!("{{sa_family=AF_INET, sin_port=htons({port}), sin_addr=inet_addr(\"{ip}\")}}")
    }

    #[test]
    fn where_a_socket_listens_is_read() {
        let log = format!(
            "1 socket(AF_INET, SOCK_STREAM, IPPROTO_TCP) = 3\n\
             1 bind(3, {here}, 16) = -1 EADDRINUSE (Address already in use)\n\
             1 listen(3, 128) = 0\n\
             1 bind(3, {here}, 16) = 0\n\
             1 listen(3, 128) = 0\n\
             1 socket(AF_INET, SOCK_STREAM, IPPROTO_MPTCP) = 3\n\
             1 listen(3, 128) = 0\n\
             1 connect(3, {here}, 16) = 0\n",
            here = ip("127.0.0.1", 4000)
        );
        let mut read = calls(&log);
        read.retain(|call| !matches!(call, Call::Stream(_)));
        let here = at("127.0.0.1:4000");
        assert_eq!(
            read[..5],
            [
                Call::Bind(here),
                Call::Listen(None),
                Call::Bind(here),
                Call::Listen(Some(here)),
                Call::Listen(None),
            ]
        );
        assert!(unread(&read[5..]) && read.len() == 6);
    }

    /// Returns who connected to each port.
    fn who(log: &str) -> Vec<(usize, Call)> {
        let calls = read(log).calls.into_iter();
        calls
            .filter(|made| !matches!(made.call, Call::Stream(_) | Call::Datagram(_)))
            .map(|made| (made.by, made.call))
            .collect()
    }

    #[test]
    fn descriptors_are_a_process_s_own_and_its_threads_share_them() {
        let relay = ip("192.0.2.1", 9001);
        let log = format!(
            "1 socket(AF_INET, SOCK_STREAM, IPPROTO_IP) = 5\n\
             1 clone(child_stack=NULL, flags=CLONE_CHILD_SETTID|SIGCHLD) = 2\n\
             1 clone3({{flags=CLONE_FILES|CLONE_THREAD}} => {{parent_tid=[3]}}, 88) = 3\n\
             2 socket(AF_INET, SOCK_DGRAM, IPPROTO_IP) = 5\n\
             1 connect(5, {relay}, 16) = 0\n\
             2 connect(5, {relay}, 16) = 0\n\
             3 socket(AF_INET, SOCK_DGRAM, IPPROTO_IP) = 5\n\
             1 connect(5, {relay}, 16) = 0\n"
        );
        let relay = at("192.0.2.1:9001");
        assert_eq!(
            who(&log),
            [
                (0, Call::Fork(1)),
                (0, connect("192.0.2.1:9001")),
                (1, Call::ConnectDatagram(relay)),
                (0, Call::ConnectDatagram(relay)),
            ]
        );
        // What was open when the process was made is its own as well.
        let kept = "1 socket(AF_INET, SOCK_DGRAM, IPPROTO_IP) = 5\n1 fork() = 2\n";
        let log = format!("{kept}2 connect(5, {}, 16) = 0\n", ip("192.0.2.1", 9001));
        assert_eq!(who(&log)[1], (1, Call::ConnectDatagram(relay)));
    }

    #[test]
    fn a_process_that_calls_before_it_is_known_is_its_makers() {
        let open = Call::Open("/a".to_owned());
        let log = "1 fork() = 2\n\
                   2 clone3({flags=CLONE_FILES|CLONE_THREAD} <unfinished ...>\n\
                   3 openat(AT_FDCWD, \"/a\", O_RDONLY) = 3\n\
                   2 <... clone3 resumed> => {parent_tid=[3]}, 88) = 3\n\
                   3 openat(AT_FDCWD, \"/a\", O_RDONLY) = 3\n";
        assert_eq!(
            who(log),
            [(0, Call::Fork(1)), (1, open.clone()), (1, open.clone())]
        );
        // An id that is given again is another process.
        let again = "1 fork() = 2\n2 +++ exited with 0 +++\n1 fork() = 2\n\
                     2 openat(AT_FDCWD, \"/a\", O_RDONLY) = 3\n";
        assert_eq!(who(again).last(), Some(&(2, open.clone())));
        // Its maker ended before the call that made it returned.
        let gone = "1 fork() = -1 EAGAIN (No)\n1 vfork( <unfinished ...>\n2 openat(AT_FDCWD, \"/a\", O_RDONLY) = 3\n\
                    1 +++ killed by SIGKILL +++\n";
        assert_eq!(who(gone), [(0, Call::Fork(1)), (1, open)]);
        // One that nothing started.
        let stranger = "1 fork() = -1 EAGAIN (No)\n9 openat(AT_FDCWD, \"/a\", O_RDONLY) = 3\n";
        assert!(matches!(&who(stranger)[0], (0, Call::Unread(_))));
    }

    #[test]
    fn an_id_given_again_is_never_taken_for_the_one_before() {
        // 2 ends before the call that made it returns, and 1 makes another 2
        // that calls before that one returns.
        let log = "1 fork() = 4\n4 fork( <unfinished ...>\n2 +++ exited with 0 +++\n\
                   4 <... fork resumed>) = 2\n1 fork( <unfinished ...>\n\
                   2 openat(AT_FDCWD, \"/a\", O_RDONLY) = 3\n1 <... fork resumed>) = 2\n";
        let open = |by| (by, Call::Open("/a".to_owned()));
        let fork = |by, made| (by, Call::Fork(made));
        assert_eq!(who(log), [fork(0, 1), fork(1, 2), fork(0, 3), open(3)]);
        // The first 2 is by a call that never returned, and the call that
        // returned 2 began after it had ended.
        let log = "1 fork() = 4\n4 fork( <unfinished ...>\n\
                   2 openat(AT_FDCWD, \"/a\", O_RDONLY) = 3\n2 +++ exited with 0 +++\n\
                   4 +++ killed by SIGKILL +++\n1 fork() = 2\n\
                   2 openat(AT_FDCWD, \"/a\", O_RDONLY) = 3\n";
        assert_eq!(
            who(log),
            [fork(0, 1), fork(1, 2), open(2), fork(0, 3), open(3)]
        );
    }

    #[test]
    fn a_call_that_its_thread_was_killed_at_is_none() {
        let start = "1 fork() = 2\n2 ???( <unfinished ...>\n1 dup(0) = 3\n";
        let end = "2 +++ exited with 0 +++\n";
        let resumed = "2 <... ??? resumed>)                = ?\n";
        for killed in [
            format!("{start}{resumed}{end}"),
            format!("{start}{end}"),
            format!("{start}{resumed}2 +++ killed by SIGKILL +++\n"),
        ] {
            assert_eq!(who(&killed), [(0, Call::Fork(1))], "{killed}");
        }
        // It went on, it did something, or its end is not there.
        let open = "2 openat(AT_FDCWD, \"/a\", O_RDONLY) = 3\n";
        for lives in [
            format!("{start}{resumed}{open}{end}"),
            format!("{start}{resumed}"),
            start.to_owned(),
            format!("{start}2 <... ??? resumed>) = 0\n{end}"),
            format!("{start}2 <... ??? resumed>5) = ?\n{end}"),
            format!("{start}{resumed}1 +++ exited with 0 +++\n"),
            format!("{start}{resumed}2 --- SIGSEGV {{}} ---\n{end}"),
        ] {
            let read = who(&lives);
            let unread = |(_, call): &(usize, Call)| matches!(call, Call::Unread(_));
            assert!(read.iter().any(unread), "{lives}: {read:?}");
        }
    }

    #[test]
    fn a_maker_is_named_only_where_the_record_leaves_one() {
        let open = "9 openat(AT_FDCWD, \"/a\", O_RDONLY) = 3\n";
        // It ended first, and is still known.
        let gone = "1 fork() = 2\n2 fork( <unfinished ...>\n2 +++ killed by SIGKILL +++\n";
        assert_eq!(
            who(&format!("{gone}{open}")),
            [
                (0, Call::Fork(1)),
                (1, Call::Fork(2)),
                (2, Call::Open("/a".to_owned()))
            ]
        );
        // It called nothing before, and its own maker's call returns later.
        let new = "1 dup(0) = 3\n1 fork( <unfinished ...>\n2 fork( <unfinished ...>\n";
        let ends = "2 <... fork resumed>) = 9\n1 <... fork resumed>) = 2\n";
        assert_eq!(
            who(&format!("{new}{open}{ends}")),
            [
                (0, Call::Fork(1)),
                (1, Call::Fork(2)),
                (2, Call::Open("/a".to_owned()))
            ]
        );
        // Two processes might have made it.
        let two = "1 fork() = 2\n1 fork( <unfinished ...>\n2 fork( <unfinished ...>\n";
        let read = who(&format!("{two}{open}"));
        assert!(matches!(read[1], (0, Call::Unread(_))), "{read:?}");
    }

    #[test]
    fn an_older_strace_records_the_same_calls() {
        let numbers = [
            ("openat2", "437"),
            ("io_uring_setup", "425"),
            ("clone3", "435"),
            ("?close_range", "436"),
        ];
        let named = |call: &str| {
            let found = numbers.iter().find(|(name, _)| *name == call);
            found.map_or(call, |(_, number)| number).to_owned()
        };
        let list = TRACED.strip_prefix("trace=").expect("a list");
        let list: Vec<_> = list.split(',').map(named).collect();
        assert_eq!(format!("trace={}", list.join(",")), TRACED_BY_NUMBER);
        let all = calls("7 syscall_0x1b5(0xffffff9c, 0x7ffc, 0x7ffd, 0x18, 0, 0) = 3\n");
        assert!(unread(&all) && all.len() == 1, "{all:?}");
    }

    #[test]
    fn a_copy_of_a_descriptor_is_the_same_socket() {
        let to = ip("192.0.2.1", 9001);
        let sockets = "1 socket(AF_INET, SOCK_STREAM, IPPROTO_IP) = 5\n\
                       1 socket(AF_INET, SOCK_DGRAM, IPPROTO_IP) = 6\n";
        for copy in [
            "dup2(6, 5) = 5",
            "dup3(6, 5, O_CLOEXEC) = 5",
            "dup(6) = 5",
            "fcntl(6, F_DUPFD, 5) = 5",
            "fcntl(6, F_DUPFD_CLOEXEC, 5) = 5",
            "fcntl64(6, F_DUPFD_CLOEXEC, 5) = 5",
        ] {
            let read = calls(&format!("{sockets}1 {copy}\n1 connect(5, {to}, 16) = 0\n"));
            assert_eq!(
                read[2..],
                [Call::ConnectDatagram(at("192.0.2.1:9001"))],
                "{copy}"
            );
        }
        // These copy nothing.
        for other in [
            "dup2(6, 5) = -1 EBADF (Bad file descriptor)",
            "fcntl(6, F_GETFL) = 5",
            "fcntl(6, F_DUPFD_QUERY, 5) = 5",
        ] {
            let read = calls(&format!("{sockets}1 {other}\n1 connect(5, {to}, 16) = 0\n"));
            assert_eq!(read[2..], [connect("192.0.2.1:9001")], "{other}");
        }
        // What is copied may be of any kind.
        let unknown = calls(&format!(
            "{sockets}1 dup2(7, 5) = 5\n1 connect(5, {to}, 16) = 0\n"
        ));
        assert!(unread(&unknown[2..]) && unknown.len() == 3);
        // Where one copy is bound, the other is.
        let own = ip("172.17.0.3", 0);
        let log = format!(
            "{sockets}1 dup(5) = 8\n1 bind(8, {own}, 16) = 0\n1 connect(5, {to}, 16) = 0\n"
        );
        let own = at("172.17.0.3:0");
        assert_eq!(
            calls(&log)[2..],
            [Call::Claim(own), Call::Bind(own), connect("192.0.2.1:9001")]
        );
    }

    #[test]
    fn a_record_says_whether_it_is_whole() {
        assert!(!read("1 fork() = 2\n2 +++ exited with 0 +++\n").ended);
        assert!(read("1 fork() = 2\n1 +++ killed by SIGTERM +++\n").ended);
    }

    #[test]
    fn a_thread_that_starts_a_program_takes_the_id_of_the_first() {
        let log = "16 clone(flags=CLONE_FILES|CLONE_THREAD) = 18\n\
                   16 clone(flags=CLONE_FILES|CLONE_THREAD) = 19\n\
                   16 openat(AT_FDCWD, \"/a\" <unfinished ...>\n\
                   19 execve(\"/bin/true\", [\"true\"], [] <unfinished ...>\n\
                   18 +++ exited with 0 +++\n\
                   16 +++ superseded by execve in pid 19 +++\n\
                   16 <... execve resumed>)             = 0\n\
                   16 openat(AT_FDCWD, \"/b\", O_RDONLY) = 3\n";
        let open = |path: &str| (0, Call::Open(path.to_owned()));
        let run = Call::Run {
            program: "/bin/true".to_owned(),
            arguments: vec!["true".to_owned()],
            error: None,
            proxies: Some(Vec::new()),
        };
        assert_eq!(who(log), [open("/a"), (0, run), open("/b")]);
        assert_eq!(read(log).unended, 1);
        let whole = read(&format!("{log}16 +++ exited with 0 +++\n"));
        assert!(whole.ended && whole.unended == 0);
    }

    #[test]
    fn a_start_is_known_by_its_place_in_the_line() {
        let open = "7 openat(AT_FDCWD, \"/tmp/execve(\", O_RDONLY) = 3\n";
        assert_eq!(without_environment(open), open);
        // A line of no known form may be a start.
        let odd = "[pid 7] execve(\"/bin/a\", [\"a\"], [\"KEY=secret\"]) = 0\n";
        assert!(!without_environment(odd).contains("secret"));
        assert!(unread(&calls(&without_environment(odd))));
    }
}
