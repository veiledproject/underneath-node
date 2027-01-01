//! Holds the record of a traced run to what it may do, and returns every
//! sign that something left the machine outside Tor.
//!
//! [`May`] says what is allowed. Its default is the strictest: a program
//! that opens no socket, starts nothing and looks nothing up. Several
//! programs that work together each have a [`Role`] with rules of its own.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, SocketAddr};
use std::ops::RangeInclusive;

use super::record::{Call, Record, Setting};

/// Files that a resolver reads, and the libraries that look names up for
/// it. `/etc/hosts` is not among them: a program may read it by itself, and
/// a system's resolver reads these whenever it reads that one.
const RESOLVER_FILES: &[&str] = &["resolv.conf", "stub-resolv.conf", "host.conf", "gai.conf"];
const RESOLVER_LIBRARIES: &[&str] = &["libnss_dns.", "libnss_resolve.", "libnss_mdns"];

/// The folder of the sockets of systemd-resolved, and the socket of avahi,
/// which answer lookups of hosts.
const RESOLVER_FOLDER: &str = "/run/systemd/resolve/";
const AVAHI: &str = "/run/avahi-daemon/socket";

/// The sockets over which Android's programs have hosts looked up.
const ANDROIDS: &[&str] = &["/dev/socket/dnsproxyd", "/dev/socket/mdnsd"];

/// The devices that make a network interface, or are one. Packets written to them
/// leave the machine through no socket. Android has the second.
const TUNNELS: &[&str] = &["/dev/net/tun", "/dev/tun", "/dev/ppp"];

/// How the device of an interface of the kind macvtap begins. Its number follows.
const TAP: &str = "/dev/tap";

/// The socket of the system's bus, over which both can be asked too.
const SYSTEM_BUS: &str = "/run/dbus/system_bus_socket";

/// The port of lookups.
const LOOKUPS: u16 = 53;

/// The socket of nscd, which a lookup of a user or a host tries first.
pub(crate) const NSCD: &[&str] = &["/var/run/nscd/socket", "/run/nscd/socket"];

/// The files of the user database, and of how it is searched.
const SEARCH_ORDER: &str = "/etc/nsswitch.conf";
const USER_DATABASE: &[&str] = &["/etc/passwd", "/etc/group", SEARCH_ORDER];

/// Whether a program reaches the Tor network.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum Tor {
    /// It must not, and a connection to a relay is wrong.
    #[default]
    Never,
    /// It may.
    May,
    /// It must, or the run proves nothing.
    Must,
}

/// Whether a program looks a user up, which reads the user database.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum Users<'a> {
    /// It must not.
    #[default]
    Never,
    /// Once, as a Tor client does when it starts: each file is opened once
    /// at the most.
    Once,
    /// As often as it likes, for the reason given.
    Often(&'a str),
}

/// A program that another may start.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Start<'a> {
    /// The program's path.
    pub(crate) program: &'a str,
    /// An argument it must be given, if one tells it from another start of
    /// the same program. Such a start goes before one without.
    pub(crate) with: Option<&'a str>,
    /// The role it takes, or `None` to be held to the rules of the program
    /// that started it.
    pub(crate) role: Option<&'a str>,
}

/// Files that are opened one after the other, once in a run, such as those
/// a language's runtime reads as it starts.
#[derive(Clone, Debug, Default)]
pub(crate) struct Once<'a> {
    /// The files, all that the process opens or calls between the first and
    /// the last.
    pub(crate) opens: Vec<&'a str>,
    /// Why this is no lookup.
    pub(crate) why: &'a str,
}

/// What a program may do.
#[derive(Clone, Debug, Default)]
pub(crate) struct May<'a> {
    /// Whether it reaches Tor.
    pub(crate) tor: Tor,
    /// Private addresses it connects to over TCP and listens on. One whose host
    /// is named here or among the datagrams may be bound at a port that the
    /// system chooses, and at no other that is not named. An address has no
    /// scope, since the record gives the name of an interface and not its number.
    pub(crate) connections: Vec<SocketAddr>,
    /// Private addresses it sends datagrams to and receives them on. A
    /// connection over TCP to the same address has to be among the connections.
    pub(crate) datagrams: Vec<SocketAddr>,
    /// Private hosts it sends datagrams to at any port, for a protocol that
    /// answers from another port than it was asked at. The port of lookups
    /// is not among them.
    pub(crate) datagram_hosts: Vec<IpAddr>,
    /// Resolvers it asks, such as for the name of a bridge's own server.
    /// Whoever runs them checks what they are asked.
    pub(crate) resolvers: Vec<SocketAddr>,
    /// Whether it sends datagrams to volunteers at whatever addresses they
    /// give, all in 198.18.0.0/15, the block for testing networks. The port
    /// of lookups is not among them.
    pub(crate) volunteers: bool,
    /// The local ports it binds Tor's own connections to, on every
    /// interface, since those connections leave the machine.
    pub(crate) relay_ports: Option<RangeInclusive<u16>>,
    /// Whether it runs a pluggable transport, a program that listens on a
    /// loopback address for the Tor client. If the two have roles of their
    /// own, both need it.
    pub(crate) transport: bool,
    /// The programs it starts.
    pub(crate) starts: Vec<Start<'a>>,
    /// Unix sockets it connects and sends to, by path. A resolver's is wrong
    /// even here.
    pub(crate) sockets: Vec<&'a str>,
    /// Why it may use any Unix socket by its whole path or its abstract name,
    /// if it may. A resolver's is wrong, and the system's bus needs to be
    /// named among the sockets, since a resolver is asked over it too. A link
    /// to one of these does not show.
    pub(crate) any_socket: Option<&'a str>,
    /// Whether it looks a user up.
    pub(crate) users: Users<'a>,
    /// Files of the resolver it opens in one exact order, once.
    pub(crate) once: Vec<Once<'a>>,
    /// Files of the resolver it reads though it looks nothing up, each with
    /// the reason. A program that makes a network interface names its device,
    /// such as `/dev/net/tun`, here too, as it opens it, and what it sends there
    /// does not show.
    pub(crate) reads: Vec<(&'a str, &'a str)>,
    /// Why it may ask for an `io_uring` that the system refuses, if it may.
    /// One that the system gives is always wrong.
    pub(crate) refused_io_uring: Option<&'a str>,
    /// Why a program of this role that reaches Tor may start without the proxy
    /// settings that lead to the bait, if it may. The run doesn't show then
    /// that it follows none.
    pub(crate) no_bait: Option<&'a str>,
}

impl May<'_> {
    /// Whether it has any use for an IP socket.
    fn needs_ip(&self) -> bool {
        self.tor != Tor::Never
            || self.transport
            || self.needs_datagrams()
            || !self.connections.is_empty()
    }

    fn needs_datagrams(&self) -> bool {
        self.volunteers
            || !(self.datagrams.is_empty()
                && self.datagram_hosts.is_empty()
                && self.resolvers.is_empty())
    }

    /// Whether it was asked to bind a socket to `at` on this machine.
    fn binds(&self, at: &SocketAddr) -> bool {
        self.listens(at)
            || self.datagram_hosts.iter().any(|ip| same_ip(*ip, at.ip()))
            || is_named(&self.datagrams, at)
    }

    /// Whether it was asked to listen at `at`, over TCP.
    fn listens(&self, at: &SocketAddr) -> bool {
        (self.transport && at.ip().to_canonical().is_loopback()) || is_named(&self.connections, at)
    }

    fn sends_to(&self, to: &SocketAddr) -> bool {
        let of_host = self.datagram_hosts.iter().any(|ip| same_ip(*ip, to.ip()));
        let host = of_host && is_private(to.ip());
        let volunteer = self.volunteers && is_for_tests(to.ip());
        has(&self.resolvers, to)
            || (has(&self.datagrams, to) && is_private(to.ip()))
            || (to.port() != LOOKUPS && (host || volunteer))
    }

    /// Whether it may use the Unix socket at `path`.
    fn uses(&self, path: &str) -> bool {
        let path = in_run(path);
        let named = self.sockets.iter().any(|named| in_run(named) == path);
        // Where a path without its root leads is not in the record.
        let any = self.any_socket.is_some() && path != SYSTEM_BUS && path.starts_with(['/', '@']);
        !is_a_resolvers(&path) && (named || any)
    }
}

/// A program with rules of its own.
#[derive(Clone, Debug, Default)]
pub(crate) struct Role<'a> {
    /// Its name, which [`Start::role`] gives and messages show.
    pub(crate) name: &'a str,
    /// What it may do.
    pub(crate) may: May<'a>,
}

/// What a traced run is held to.
#[derive(Clone, Debug)]
pub(crate) struct Expected<'a> {
    /// The path of the program that was traced.
    pub(crate) program: &'a str,
    /// The roles, the traced program's own first.
    pub(crate) roles: Vec<Role<'a>>,
    /// The addresses of the Tor relays, or of the bridges, where these are
    /// the only way to Tor.
    pub(crate) relays: &'a HashSet<SocketAddr>,
    /// Where the proxy settings of the environment lead, which nothing may
    /// follow, even where a rule would allow it.
    pub(crate) bait: SocketAddr,
    /// The public addresses it reaches through Tor. None may be a relay's,
    /// or a direct connection there would pass for one of Tor's.
    pub(crate) through_tor: Vec<SocketAddr>,
}

/// Returns whether an address is in a private range, which is reached
/// directly.
pub(crate) fn is_private(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(ip) => ip.is_private() || ip.is_loopback() || ip.is_link_local(),
        IpAddr::V6(ip) => ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local(),
    }
}

/// Returns the one spelling of an address: a socket of IPv6 that reaches an
/// address of IPv4 names it as `::ffff:192.0.2.1`.
fn canonical(address: &SocketAddr) -> SocketAddr {
    SocketAddr::new(address.ip().to_canonical(), address.port())
}

fn same_ip(one: IpAddr, other: IpAddr) -> bool {
    one.to_canonical() == other.to_canonical()
}

/// Whether `list` has `address`, in either spelling.
fn has(list: &[SocketAddr], address: &SocketAddr) -> bool {
    list.iter().any(|one| canonical(one) == canonical(address))
}

/// Whether `list` has `at`, or its host where the system chooses the port.
fn is_named(list: &[SocketAddr], at: &SocketAddr) -> bool {
    has(list, at) || at.port() == 0 && list.iter().any(|one| same_ip(one.ip(), at.ip()))
}

fn is_for_tests(ip: IpAddr) -> bool {
    matches!(ip.to_canonical(), IpAddr::V4(ip) if matches!(ip.octets(), [198, 18 | 19, ..]))
}

/// Returns the one spelling of a Unix socket's path: `/var/run` is a link to
/// `/run`. An abstract name is no path, and is what it is.
fn in_run(path: &str) -> String {
    if path.starts_with('@') {
        return path.to_owned();
    }
    let path = plain(path);
    match path.strip_prefix("/var/run/") {
        Some(rest) => format!("/run/{rest}"),
        None => path,
    }
}

/// Returns whether the Unix socket at `path`, as [`in_run`] spells it, is
/// nscd's.
fn is_nscds(path: &str) -> bool {
    NSCD.contains(&path)
}

/// Returns whether the Unix socket at `path`, as [`in_run`] spells it, looks
/// up hosts.
fn is_a_resolvers(path: &str) -> bool {
    path.starts_with(RESOLVER_FOLDER) || path == AVAHI || ANDROIDS.contains(&path) || is_nscds(path)
}

/// Returns whether opening `path` means that a host is looked up.
fn is_the_resolvers(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    RESOLVER_FILES.contains(&name) || RESOLVER_LIBRARIES.iter().any(|lib| name.starts_with(lib))
}

/// Returns whether `path`, as [`plain`] spells it, is a device that takes packets.
/// The record doesn't show where a path without its root begins, so one that may lead
/// to such a device is taken for it.
fn is_a_tunnel(path: &str) -> bool {
    let is_one = |path: &str| {
        let number = path.strip_prefix(TAP);
        TUNNELS.contains(&path)
            || number.is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
    };
    if path.starts_with('/') {
        return is_one(path);
    }
    let rest = path.trim_start_matches("../");
    let folders = ["/", "/dev/", "/dev/net/"];
    folders
        .iter()
        .any(|folder| is_one(&format!("{folder}{rest}")))
}

/// Returns what is wrong with a traced run, or nothing if it is in order.
pub(crate) fn wrong(record: &Record, expected: &Expected<'_>) -> Vec<String> {
    let mut found = wrong_so_far(record, expected);
    if !record.ended {
        let cut = "the record stops before the program's end, so it may lack calls";
        found.push(cut.to_owned());
    } else if record.unended > 0 {
        found.push(format!(
            "the record has no end of {} of the processes and threads that were started, so it \
             may lack calls",
            record.unended
        ));
    }
    found
}

/// Returns what is wrong with the part of a run that is over, for a program
/// that is used while it runs: before it is told to connect, it may be held to
/// stricter rules than later. The whole run needs [`wrong`] all the same.
pub(crate) fn wrong_so_far(record: &Record, expected: &Expected<'_>) -> Vec<String> {
    let mut judge = Judge::new(record, expected);
    judge.setting();
    let mut calls = record.calls.iter().enumerate();
    // What strace starts is the traced program, and a record that does not
    // begin with it is not read as it was written.
    match calls.next().map(|(_, made)| &made.call) {
        Some(Call::Run {
            program,
            error: None,
            proxies,
            ..
        }) if program == expected.program => {
            if let Some(what) = judge.baited(0, program, proxies.as_deref()) {
                judge.say(0, &what);
            }
        }
        other => judge.found.push(format!(
            "the record does not begin with the start of {}, so it is not read as it is \
             written: {other:?}",
            expected.program
        )),
    }
    for (at, made) in calls {
        judge.call(at, made.by, &made.call);
    }
    judge.reached();
    judge.found
}

/// Returns whether `wrong` names both leaks of a tool that knows nothing of
/// Tor: a lookup by the system, and a direct connection. A proof runs such
/// a tool too, since checks that miss it would prove nothing.
pub(crate) fn catches(wrong: &[String]) -> bool {
    let has = |what| wrong.iter().any(|wrong: &String| wrong.contains(what));
    has(LOOKED_UP) && has(NO_RELAY)
}

const LOOKED_UP: &str = "which a lookup of a host reads";
const NO_RELAY: &str = "which is no Tor relay";

struct Judge<'a> {
    record: &'a Record,
    expected: &'a Expected<'a>,
    /// The role of each process, by its place in the expected ones.
    roles: Vec<usize>,
    /// The files of the user database each role has opened.
    opened: HashMap<usize, HashSet<&'static str>>,
    /// The relays, each in the one spelling of its address.
    relays: HashSet<SocketAddr>,
    /// The loopback addresses the system gave the sockets that the roles with
    /// a transport listen on. Its program reads its own, to tell the client.
    given: HashSet<SocketAddr>,
    /// The calls that a [`Once`] allows.
    allowed: HashSet<usize>,
    /// The roles that reached a relay.
    reached: HashSet<usize>,
    found: Vec<String>,
}

impl<'a> Judge<'a> {
    fn new(record: &'a Record, expected: &'a Expected<'a>) -> Self {
        Self {
            relays: expected.relays.iter().map(canonical).collect(),
            given: HashSet::new(),
            record,
            expected,
            roles: vec![0; record.processes.max(1)],
            opened: HashMap::new(),
            allowed: HashSet::new(),
            reached: HashSet::new(),
            found: Vec::new(),
        }
    }

    /// Checks that what is expected can be judged at all.
    fn setting(&mut self) {
        let expected = self.expected;
        for destination in &expected.through_tor {
            if self.relays.contains(&canonical(destination)) {
                self.found.push(format!(
                    "{destination}, which is reached through Tor, is a relay's address: a \
                     direct connection to it would pass for one of Tor's own"
                ));
            }
        }
        for role in &expected.roles {
            let may = &role.may;
            let lists = [&may.connections, &may.datagrams, &may.resolvers];
            for address in lists.into_iter().flatten() {
                if matches!(address, SocketAddr::V6(six) if six.scope_id() != 0) {
                    self.found.push(format!(
                        "{address} names its interface by a number, which the record does not \
                         have: give the address without it"
                    ));
                }
            }
            let named = role.may.starts.iter().filter_map(|start| start.role);
            for name in named {
                if !expected.roles.iter().any(|role| role.name == name) {
                    self.found.push(format!("no role is named {name:?}"));
                }
            }
        }
        if expected.roles.is_empty() {
            self.found.push("no role is given".to_owned());
        }
    }

    /// Adds what is wrong, with the role where there are several.
    fn say(&mut self, role: usize, what: &str) {
        let roles = &self.expected.roles;
        self.found.push(match roles.get(role) {
            Some(role) if roles.len() > 1 => format!("{}: {what}", role.name),
            _ => what.to_owned(),
        });
    }

    fn call(&mut self, at: usize, by: usize, call: &'a Call) {
        let role = self.roles[by];
        let Some(may) = self.expected.roles.get(role).map(|role| &role.may) else {
            return;
        };
        if let Some(what) = match call {
            Call::Fork(child) => {
                self.roles[*child] = role;
                None
            }
            Call::Serves(address) => {
                let address = canonical(address);
                if may.transport && address.ip().is_loopback() {
                    self.given.insert(address);
                }
                None
            }
            Call::Run {
                program,
                arguments,
                error,
                proxies,
            } => self
                .run(by, may, program, arguments, error.as_deref())
                .or_else(|| {
                    self.baited(by, program, proxies.as_deref())
                        .filter(|_| error.is_none())
                }),
            Call::Open(path) => self.open(at, by, role, may, path),
            Call::Connect {
                to,
                failed,
                unknown,
            } => self.connection(role, may, to, !(*failed || *unknown)),
            other => self.other(may, other),
        } {
            self.say(role, &what);
        }
    }

    fn run(
        &mut self,
        by: usize,
        may: &May<'_>,
        program: &str,
        arguments: &[String],
        error: Option<&str>,
    ) -> Option<String> {
        let name = |path: &str| path.rsplit('/').next().unwrap_or(path).to_owned();
        let given = |start: &&Start<'_>| {
            start
                .with
                .is_none_or(|with| arguments.iter().any(|given| given == with))
        };
        // A program named without its folder is tried in each, and starts
        // where it is found.
        let missing = error == Some("ENOENT");
        let starts = may.starts.iter().filter(given).filter(|start| {
            start.program == program || (missing && name(start.program) == name(program))
        });
        let mut starts: Vec<_> = starts.collect();
        // One that names an argument says more than one that does not.
        if starts.iter().any(|start| start.with.is_some()) {
            starts.retain(|start| start.with.is_some());
        }
        let Some(start) = starts.first() else {
            return Some(format!(
                "started the program {program:?}, which it was not to start: {arguments:?}"
            ));
        };
        if starts.iter().any(|other| other.role != start.role) {
            return Some(format!(
                "started the program {program:?}, which its rules give several roles: \
                 {arguments:?}"
            ));
        }
        if error.is_none()
            && let Some(role) = start.role
        {
            let mut roles = self.expected.roles.iter();
            if let Some(role) = roles.position(|given| given.name == role) {
                self.roles[by] = role;
            }
        }
        None
    }

    /// Checks that a program that reaches Tor was started with the bait, by its
    /// proxy settings, since else nothing shows that it leaves it alone.
    fn baited(&self, by: usize, program: &str, proxies: Option<&[Setting]>) -> Option<String> {
        let may = &self.expected.roles.get(self.roles[by])?.may;
        if may.tor == Tor::Never || may.no_bait.is_some() {
            return None;
        }
        let bait = self.expected.bait.to_string();
        let leads = |one: &Setting| {
            let to = one.value.split_once("://").map_or("", |(_, to)| to);
            // The longest values are cut short in the record.
            to.trim_end_matches('/') == bait || !one.whole && !to.is_empty() && bait.starts_with(to)
        };
        let how = match proxies {
            None => "with proxy settings that the record does not have".to_owned(),
            Some(all) => {
                let given = |name: &&str| all.iter().any(|one| one.name == **name);
                if ["http_proxy", "https_proxy", "all_proxy"].iter().all(given) {
                    let other = all.iter().find(|one| !leads(one))?;
                    format!(
                        "with {}={:?}, which is not the bait",
                        other.name, other.value
                    )
                } else {
                    "without the proxy settings".to_owned()
                }
            }
        };
        Some(format!(
            "started {program:?} {how}, so the run does not show that it follows none"
        ))
    }

    fn open(
        &mut self,
        at: usize,
        by: usize,
        role: usize,
        may: &'a May<'_>,
        path: &str,
    ) -> Option<String> {
        let path = plain(path);
        if self.allowed.contains(&at) || may.reads.iter().any(|(read, _)| *read == path) {
            return None;
        }
        // The system's own lookup of a bridge's server reads its files.
        if !may.resolvers.is_empty() && (is_the_resolvers(&path) || path == SEARCH_ORDER) {
            return None;
        }
        if self.begins_once(at, by, may, &path) {
            return None;
        }
        if is_the_resolvers(&path) {
            return Some(format!("opened {path}, {LOOKED_UP}"));
        }
        if is_a_tunnel(&path) {
            return Some(format!(
                "opened {path}, and what is sent through a network interface of its own is not in \
                 the record"
            ));
        }
        let file = USER_DATABASE.iter().find(|file| **file == path)?;
        match may.users {
            Users::Often(_) => None,
            Users::Once if self.opened.entry(role).or_default().insert(file) => None,
            Users::Once => Some(format!(
                "opened {path} again, which is another lookup of a user than the one it may make"
            )),
            Users::Never => Some(format!("opened {path}, which a lookup of a user reads")),
        }
    }

    /// Returns whether the call at `at` is the first of the files that are
    /// opened once in a run, all in their order and with nothing between,
    /// and allows the others with it.
    fn begins_once(&mut self, at: usize, by: usize, may: &May<'_>, path: &str) -> bool {
        for once in &may.once {
            if once.opens.first() != Some(&path) || self.began(once) {
                continue;
            }
            let calls = self.record.calls.iter().enumerate().skip(at);
            let own = calls.filter(|(_, made)| made.by == by);
            let next: Vec<_> = own.take(once.opens.len()).collect();
            let same = next.len() == once.opens.len()
                && next.iter().zip(&once.opens).all(|((_, made), wanted)| {
                    matches!(&made.call, Call::Open(path) if plain(path) == **wanted)
                });
            if same {
                self.allowed.extend(next.iter().map(|(at, _)| *at));
                return true;
            }
        }
        false
    }

    /// Returns whether the files of `once` were opened in the run already.
    fn began(&self, once: &Once<'_>) -> bool {
        self.allowed.iter().any(|at| {
            matches!(&self.record.calls[*at].call,
                Call::Open(path) if Some(&plain(path).as_str()) == once.opens.first())
        })
    }

    /// Judges a connection to `to`, which `went` ahead if the record shows it.
    fn connection(
        &mut self,
        role: usize,
        may: &May<'_>,
        to: &SocketAddr,
        went: bool,
    ) -> Option<String> {
        let relay = self.relays.contains(&canonical(to));
        if self.is_bait(to) {
            return Some(format!(
                "connected to {to}, where the proxy settings of the environment lead"
            ));
        }
        // On a private network the relays have private addresses.
        if is_private(to.ip()) && !relay {
            // A transport is reached only at an address the system gave a
            // socket of this run, and nowhere else on loopback.
            let known =
                (may.transport && self.given.contains(&canonical(to))) || has(&may.connections, to);
            return (!known).then(|| {
                format!("connected to {to}, a private address it was not asked to reach")
            });
        }
        // Some relays have port 53, so that what lets only lookups through
        // lets Tor through.
        if !relay {
            let lookup = if to.port() == LOOKUPS {
                ", at the port of lookups"
            } else {
                ""
            };
            return Some(format!("connected to {to}, {NO_RELAY}{lookup}"));
        }
        if may.tor == Tor::Never {
            return Some(format!(
                "connected to the Tor relay {to}, though it was not to reach Tor"
            ));
        }
        if went {
            self.reached.insert(role);
        }
        None
    }

    fn is_bait(&self, to: &SocketAddr) -> bool {
        canonical(to) == canonical(&self.expected.bait)
    }

    fn other(&self, may: &May<'_>, call: &Call) -> Option<String> {
        let sends = |to: &SocketAddr| !self.is_bait(to) && may.sends_to(to);
        match call {
            Call::Unread(line) => Some(format!(
                "a call that the record does not let be read, which is not taken for \
                 harmless: {line}"
            )),
            Call::Raw(line) => Some(format!("a raw or packet socket: {line}")),
            Call::Stream(line) => (!may.needs_ip())
                .then(|| format!("an IP socket, though it was to use no network: {line}")),
            Call::Datagram(line) => {
                (!may.needs_datagrams()).then(|| format!("a socket that is not TCP: {line}"))
            }
            Call::KernelLookup(line) => Some(format!("had the kernel look a host up: {line}")),
            Call::ConnectDatagram(to) => (!sends(to)).then(|| {
                format!(
                    "connected a socket that is not TCP to {to}, which it was not asked to send to"
                )
            }),
            Call::SendTo(to) => (!sends(to))
                .then(|| format!("sent a message to {to}, which it was not asked to send to")),
            Call::SendLocal(path) => (!may.uses(path)).then(|| {
                format!("sent a message to the Unix socket {path}, which it was not to use")
            }),
            // A lookup of a user tries nscd first. Where nothing answers it
            // goes on to the files, which are judged.
            Call::ConnectLocal { path, failed: true }
                if is_nscds(&in_run(path)) && may.users != Users::Never =>
            {
                None
            }
            Call::ConnectLocal { path, .. } => (!may.uses(path)).then(|| {
                let what = if is_a_resolvers(&in_run(path)) {
                    "resolver's"
                } else {
                    "Unix"
                };
                format!("connected to the {what} socket {path}, which it was not to use")
            }),
            Call::Bind(at) => bound(may, at),
            Call::Listen(None) => Some(
                "listened on a socket bound to no address, which is every interface".to_owned(),
            ),
            Call::Listen(Some(at)) if !is_private(at.ip()) => {
                Some(format!("listened on {at}, which is no private address"))
            }
            Call::Listen(Some(at)) => (!may.listens(at))
                .then(|| format!("listened on {at}, a private address it was not asked to use")),
            Call::IoUring { refused } => (!(*refused && may.refused_io_uring.is_some()))
                .then(|| "asked for an io_uring instance, which strace cannot see into".to_owned()),
            Call::Claim(_)
            | Call::Named(_)
            | Call::Serves(_)
            | Call::Fork(_)
            | Call::Run { .. }
            | Call::Open(_)
            | Call::Connect { .. } => None,
        }
    }

    /// Checks that each role that must reach Tor did.
    fn reached(&mut self) {
        let expected = self.expected;
        for (at, role) in expected.roles.iter().enumerate() {
            if role.may.tor == Tor::Must && !self.reached.contains(&at) {
                self.say(at, "never reached a Tor relay");
            }
        }
    }
}

fn bound(may: &May<'_>, at: &SocketAddr) -> Option<String> {
    if at.ip().is_unspecified() {
        // The route of a datagram is found with a socket on any port of
        // every interface, which is dropped without sending.
        let probe = at.port() == 0 && may.needs_datagrams();
        let ports = may.relay_ports.as_ref();
        let to_a_relay = ports.is_some_and(|ports| ports.contains(&at.port()));
        return (!(probe || to_a_relay))
            .then(|| format!("bound a socket to every interface, at {at}"));
    }
    if !is_private(at.ip()) {
        return Some(format!("bound a socket to {at}, a public address"));
    }
    (!may.binds(at))
        .then(|| format!("bound a socket to {at}, a private address it was not asked to use"))
}

/// Returns a path without what makes two spellings of it differ: `//`, `.`
/// and `..`.
fn plain(path: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." if parts.last().is_some_and(|last| *last != "..") => _ = parts.pop(),
            ".." if path.starts_with('/') => {}
            part => parts.push(part),
        }
    }
    let root = if path.starts_with('/') { "/" } else { "" };
    format!("{root}{}", parts.join("/"))
}

#[cfg(test)]
mod tests {
    use super::super::record::{Made, read};
    use super::*;

    const RELAY: &str = "192.0.2.1:9001";
    const HERE: &str = "127.0.0.1:47001";

    fn at(address: &str) -> SocketAddr {
        address.parse().expect("an address")
    }

    fn open(path: &str) -> Call {
        Call::Open(path.to_owned())
    }

    fn line() -> String {
        "a line".to_owned()
    }

    fn connect(to: &str) -> Call {
        Call::Connect {
            to: at(to),
            failed: false,
            unknown: false,
        }
    }

    fn local(path: &str, failed: bool) -> Call {
        let path = path.to_owned();
        Call::ConnectLocal { path, failed }
    }

    /// The settings that lead to the bait.
    fn baited() -> Vec<Setting> {
        let names = ["http_proxy", "https_proxy", "all_proxy", "HTTP_PROXY"];
        names.map(|name| setting(name, "http://127.0.0.1:9")).into()
    }

    fn setting(name: &str, value: &str) -> Setting {
        Setting {
            name: name.to_owned(),
            value: value.to_owned(),
            whole: true,
        }
    }

    fn run(program: &str, arguments: &[&str], error: Option<&str>) -> Call {
        Call::Run {
            program: program.to_owned(),
            arguments: arguments.iter().map(|&given| given.to_owned()).collect(),
            error: error.map(str::to_owned),
            proxies: Some(baited()),
        }
    }

    /// Returns what is wrong with a run of `/p` that made `calls`.
    fn judged(roles: Vec<Role<'_>>, calls: &[(usize, Call)]) -> Vec<String> {
        let start = (0, run("/p", &["p"], None));
        let all = std::iter::once(&start).chain(calls);
        let record = Record {
            calls: all
                .map(|(by, call)| Made {
                    by: *by,
                    call: call.clone(),
                })
                .collect(),
            processes: 9,
            ended: true,
            unended: 0,
        };
        wrong(&record, &expected(roles, &HashSet::from([at(RELAY)])))
    }

    fn expected<'a>(roles: Vec<Role<'a>>, relays: &'a HashSet<SocketAddr>) -> Expected<'a> {
        Expected {
            program: "/p",
            roles,
            relays,
            bait: at("127.0.0.1:9"),
            through_tor: Vec::new(),
        }
    }

    fn alone(may: &May<'_>, calls: &[Call]) -> Vec<String> {
        let calls: Vec<_> = calls.iter().map(|call| (0, call.clone())).collect();
        let may = may.clone();
        judged(vec![Role { name: "p", may }], &calls)
    }

    /// Checks that each of `calls` alone breaks the rules once.
    fn each_is_wrong(may: &May<'_>, calls: &[Call]) {
        for call in calls {
            let wrong = alone(may, std::slice::from_ref(call));
            assert_eq!(wrong.len(), 1, "{call:?}: {wrong:?}");
        }
    }

    fn none_is_wrong(may: &May<'_>, calls: &[Call]) {
        assert_eq!(alone(may, calls), Vec::<String>::new());
    }

    /// Calls that are wrong whatever the settings.
    fn always_wrong() -> Vec<Call> {
        vec![
            Call::Unread(line()),
            Call::Raw(line()),
            connect("203.0.113.1:443"),
            connect("203.0.113.1:53"),
            connect("192.0.2.1:53"),
            connect("127.0.0.1:9050"),
            connect("[::ffff:10.0.0.1]:80"),
            connect("127.0.0.1:9"),
            Call::ConnectDatagram(at(RELAY)),
            Call::ConnectDatagram(at("127.0.0.1:9")),
            Call::SendTo(at(RELAY)),
            Call::SendTo(at("127.0.0.2:69")),
            Call::SendTo(at("127.0.0.1:9")),
            Call::SendTo(at("127.0.0.3:53")),
            Call::SendLocal("/run/systemd/resolve/io.systemd.Resolve".to_owned()),
            local("/run/systemd/resolve/io.systemd.Resolve", true),
            local("/run/nscd/socket", false),
            local("/var/run/systemd/resolve/io.systemd.Resolve", false),
            local("//run/systemd/./resolve/io.systemd.Resolve", false),
            local("//run/nscd/socket", false),
            local("/run/avahi-daemon/socket", false),
            local("/var/run/avahi-daemon/socket", false),
            local("/dev/socket/dnsproxyd", false),
            local("/dev/socket/dnsproxyd", true),
            local("/dev//socket/./dnsproxyd", false),
            local("/dev/socket/mdnsd", false),
            Call::SendLocal("/dev/socket/dnsproxyd".to_owned()),
            local("/run/dbus/system_bus_socket", false),
            local("/var/run/dbus/system_bus_socket", false),
            local("nscd/socket", false),
            Call::Bind(at("[::]:8080")),
            Call::Bind(at("192.168.1.7:0")),
            Call::Bind(at("203.0.113.5:0")),
            Call::Listen(None),
            Call::Listen(Some(at("0.0.0.0:8080"))),
            Call::Listen(Some(at("203.0.113.5:8080"))),
            Call::Listen(Some(at("192.168.1.7:80"))),
            Call::IoUring { refused: false },
            run("/bin/other", &["other"], None),
            run("", &[], None),
        ]
    }

    fn lookups() -> Vec<Call> {
        [
            "/etc/resolv.conf",
            "/etc/host.conf",
            "/etc/gai.conf",
            "/run/systemd/resolve/stub-resolv.conf",
            "/etc//ssl/../resolv.conf",
            "resolv.conf",
            "/run/systemd/resolve/resolv.conf",
            "/lib/x86_64-linux-gnu/libnss_dns.so.2",
            "/lib/x86_64-linux-gnu/libnss_resolve.so.2",
        ]
        .map(open)
        .into()
    }

    /// Everything a single program may be allowed at once.
    fn most() -> May<'static> {
        May {
            tor: Tor::May,
            connections: vec![at(HERE)],
            datagrams: vec![at(HERE)],
            datagram_hosts: vec![at("127.0.0.3:0").ip()],
            relay_ports: Some(45000..=45100),
            starts: vec![Start {
                program: "/bin/named",
                ..Start::default()
            }],
            sockets: vec!["/tmp/named"],
            any_socket: Some("a test"),
            users: Users::Often("a test"),
            refused_io_uring: Some("a test"),
            ..May::default()
        }
    }

    #[test]
    fn the_default_allows_nothing() {
        let strict = May::default();
        each_is_wrong(&strict, &always_wrong());
        each_is_wrong(&strict, &lookups());
        each_is_wrong(
            &strict,
            &[
                connect(RELAY),
                connect(HERE),
                Call::Stream(line()),
                Call::Datagram(line()),
                Call::SendTo(at(HERE)),
                Call::ConnectDatagram(at(HERE)),
                Call::SendLocal("/dev/log".to_owned()),
                local("/tmp/named", false),
                local("/run/nscd/socket", true),
                Call::Bind(at("0.0.0.0:0")),
                Call::Bind(at("0.0.0.0:45007")),
                Call::Bind(at(HERE)),
                Call::Listen(Some(at(HERE))),
                Call::IoUring { refused: true },
                open("/etc/passwd"),
                open("/etc/group"),
                open("/etc/nsswitch.conf"),
                run("/bin/named", &["named"], None),
            ],
        );
        none_is_wrong(
            &strict,
            &[
                open("/etc/hosts"),
                open("/etc/ssl/certs/ca-certificates.crt"),
                Call::Named(at("203.0.113.5:80")),
                Call::Claim(at("172.17.0.3:0")),
                Call::Fork(1),
            ],
        );
    }

    #[test]
    fn a_client_without_the_bait_is_said() {
        let with = |proxies: Option<Vec<Setting>>, error: Option<&str>| Call::Run {
            program: "/bin/named".to_owned(),
            arguments: vec!["named".to_owned()],
            error: error.map(str::to_owned),
            proxies,
        };
        let bare = |error| with(Some(Vec::new()), error);
        let more = |more: Setting| Some([baited(), vec![more]].concat());
        let cut = |value: &str| Setting {
            whole: false,
            ..setting("ALL_PROXY", value)
        };
        for (proxies, what) in [
            (None, "the record does not have"),
            (Some(baited().split_off(1)), "without the proxy settings"),
            (more(setting("no_proxy", "*")), "with no_proxy="),
            (
                more(setting("ALL_PROXY", "http://10.9.9.9:1")),
                "with ALL_PROXY=",
            ),
            (
                more(setting("ALL_PROXY", "http://127.0.0.1:90")),
                "with ALL_PROXY=",
            ),
            (more(cut("http://10.9")), "with ALL_PROXY="),
            (more(cut("http://127.0.")), ""),
            (more(setting("ALL_PROXY", "socks5://127.0.0.1:9/")), ""),
        ] {
            let found = alone(&most(), &[connect(RELAY), with(proxies, None)]);
            assert_eq!(found.len(), usize::from(!what.is_empty()), "{found:?}");
            assert!(found.iter().all(|one| one.contains(what)), "{found:?}");
        }
        // `most` reaches Tor, and starts it in its own role.
        let found = alone(&most(), &[connect(RELAY), bare(None)]);
        assert!(
            matches!(&found[..], [one] if one.contains("without the proxy settings")),
            "{found:?}"
        );
        let calls = [connect(RELAY), bare(Some("ENOENT"))];
        assert_eq!(alone(&most(), &calls).len(), 0);
        let may = May {
            no_bait: Some("a daemon starts with nothing set"),
            ..most()
        };
        assert_eq!(alone(&may, &[connect(RELAY), bare(None)]).len(), 0);
        let quiet = May {
            starts: most().starts,
            ..May::default()
        };
        assert_eq!(alone(&quiet, &[bare(None)]).len(), 0);
    }

    #[test]
    fn no_setting_allows_more_than_it_says() {
        each_is_wrong(&most(), &always_wrong());
        each_is_wrong(&most(), &lookups());
        none_is_wrong(
            &most(),
            &[
                connect(RELAY),
                connect(HERE),
                Call::Stream(line()),
                Call::Datagram(line()),
                Call::SendTo(at(HERE)),
                Call::SendTo(at("127.0.0.3:40000")),
                Call::ConnectDatagram(at(HERE)),
                Call::ConnectDatagram(at("127.0.0.3:1")),
                Call::SendLocal("/tmp/other".to_owned()),
                local("/tmp/named", false),
                local("/run/nscd/socket", true),
                Call::Bind(at("0.0.0.0:0")),
                Call::Bind(at("0.0.0.0:45007")),
                Call::Bind(at("127.0.0.1:0")),
                Call::Listen(Some(at(HERE))),
                Call::IoUring { refused: true },
                open("/etc/passwd"),
                open("/etc/passwd"),
                run("/bin/named", &["named"], None),
                run("/sbin/named", &["named"], Some("ENOENT")),
            ],
        );
        // A path that is not there is no other program, and one that did
        // not start for another reason is.
        each_is_wrong(
            &most(),
            &[
                run("/sbin/named", &["named"], Some("EACCES")),
                run("/sbin/other", &["other"], Some("ENOENT")),
            ],
        );
    }

    #[test]
    fn a_public_address_is_never_reached_by_naming_it() {
        let public = at("203.0.113.1:443");
        let may = May {
            connections: vec![public],
            datagrams: vec![public],
            datagram_hosts: vec![public.ip()],
            ..May::default()
        };
        each_is_wrong(
            &may,
            &[
                connect("203.0.113.1:443"),
                Call::SendTo(public),
                Call::ConnectDatagram(public),
                Call::Bind(public),
                Call::Listen(Some(public)),
            ],
        );
    }

    #[test]
    fn a_run_reaches_tor_only_where_it_is_to_and_where_it_must() {
        let may = |tor| May {
            tor,
            ..May::default()
        };
        let refused = Call::Connect {
            to: at(RELAY),
            failed: true,
            unknown: false,
        };
        none_is_wrong(&may(Tor::Must), &[connect(RELAY)]);
        none_is_wrong(&may(Tor::May), &[]);
        assert_eq!(alone(&may(Tor::Must), &[]).len(), 1);
        assert_eq!(
            alone(&may(Tor::Must), std::slice::from_ref(&refused)).len(),
            1
        );
        each_is_wrong(&may(Tor::Never), &[connect(RELAY), refused]);
    }

    #[test]
    fn one_lookup_of_the_user_is_tors_and_a_second_is_not() {
        let once = May {
            users: Users::Once,
            ..May::default()
        };
        let mut calls = vec![
            local("/var/run/nscd/socket", true),
            open("/etc/nsswitch.conf"),
            open("/etc/passwd"),
            local("/var/run/nscd/socket", true),
            open("/etc/group"),
        ];
        none_is_wrong(&once, &calls);
        for again in USER_DATABASE {
            calls.push(open(again));
            assert_eq!(alone(&once, &calls).len(), 1);
            calls.pop();
        }
    }

    #[test]
    fn files_opened_once_are_allowed_in_their_order_alone() {
        let (first, second) = ("/etc/resolv.conf", "/etc/nsswitch.conf");
        let may = May {
            once: vec![Once {
                opens: vec![first, second],
                why: "a test",
            }],
            ..May::default()
        };
        let whole = [open("/a"), open(first), open(second)];
        none_is_wrong(&may, &whole);
        let twice = [&whole[..], &whole[..]].concat();
        assert_eq!(alone(&may, &twice).len(), 2);
        assert_eq!(alone(&may, &[open(first)]).len(), 1);
        assert_eq!(alone(&may, &[open(second), open(first)]).len(), 2);
        assert_eq!(
            alone(&may, &[open(first), open("/a"), open(second)]).len(),
            2
        );
        // What another process does meanwhile is no part of it.
        let role = Role { name: "p", may };
        let calls = [(0, open(first)), (1, open("/a")), (0, open(second))];
        assert_eq!(judged(vec![role], &calls), Vec::<String>::new());
    }

    #[test]
    fn a_resolver_is_asked_only_where_one_is_named() {
        let may = May {
            resolvers: vec![at("198.18.0.53:53")],
            ..May::default()
        };
        none_is_wrong(
            &may,
            &[
                open("/etc/resolv.conf"),
                open("/etc/nsswitch.conf"),
                Call::Datagram(line()),
                Call::ConnectDatagram(at("198.18.0.53:53")),
                Call::SendTo(at("198.18.0.53:53")),
            ],
        );
        each_is_wrong(
            &may,
            &[
                Call::SendTo(at("198.18.0.54:53")),
                connect("198.18.0.53:53"),
                open("/etc/passwd"),
            ],
        );
        let reads = May {
            reads: vec![("/etc/resolv.conf", "a test")],
            ..May::default()
        };
        none_is_wrong(
            &reads,
            &[open("/etc/resolv.conf"), open("/etc/resolv.conf")],
        );
        each_is_wrong(&reads, &[open("/etc/gai.conf")]);
        let volunteers = May {
            volunteers: true,
            datagram_hosts: vec![at(HERE).ip()],
            ..May::default()
        };
        // The port of lookups is asked only at an address that is named.
        let mut lookups = vec![
            Call::SendTo(at("198.18.0.53:53")),
            Call::ConnectDatagram(at("198.18.0.53:53")),
            Call::SendTo(at("127.0.0.1:53")),
            Call::SendTo(at("127.0.0.1:9")),
        ];
        each_is_wrong(&volunteers, &lookups);
        lookups.truncate(3);
        let named = May {
            resolvers: vec![at("198.18.0.53:53")],
            datagrams: vec![at("127.0.0.1:53")],
            ..volunteers.clone()
        };
        none_is_wrong(&named, &lookups);
        none_is_wrong(&volunteers, &[Call::SendTo(at("198.19.3.4:1"))]);
        each_is_wrong(&volunteers, &[Call::SendTo(at("198.20.3.4:1"))]);
    }

    #[test]
    fn a_unix_socket_is_known_by_every_spelling() {
        let may = May {
            sockets: vec![
                "/run/dbus/system_bus_socket",
                "/run/nscd/socket",
                "own/socket",
            ],
            ..May::default()
        };
        none_is_wrong(
            &may,
            &[
                local("/var/run/dbus/system_bus_socket", false),
                local("own/socket", false),
            ],
        );
        each_is_wrong(
            &may,
            &[
                local("/var/run/nscd/socket", false),
                local("/tmp/other", false),
                local("@/run/dbus/system_bus_socket", false),
            ],
        );
    }

    #[test]
    fn a_transport_is_reached_where_it_listens_and_nowhere_else_on_loopback() {
        let may = May {
            transport: true,
            ..May::default()
        };
        let own = Call::Serves(at("127.0.0.1:41000"));
        let calls = [
            Call::Bind(at("127.0.0.1:0")),
            Call::Listen(Some(at("127.0.0.1:0"))),
            own.clone(),
            connect("127.0.0.1:41000"),
        ];
        none_is_wrong(&may, &calls);
        assert_eq!(alone(&may, &[own, connect("127.0.0.1:8118")]).len(), 1);
        let bait = Call::Serves(at("127.0.0.1:9"));
        assert_eq!(alone(&may, &[bait, connect("127.0.0.1:9")]).len(), 1);
        // A listener of a role without one is not a transport's.
        let other = May {
            starts: vec![Start {
                program: "/t",
                with: None,
                role: Some("transport"),
            }],
            ..May::default()
        };
        let roles = vec![
            Role {
                name: "other",
                may: other,
            },
            Role {
                name: "transport",
                may,
            },
        ];
        let calls = [
            (0, Call::Fork(1)),
            (1, run("/t", &["t"], None)),
            (0, Call::Serves(at("127.0.0.1:41000"))),
            (1, connect("127.0.0.1:41000")),
        ];
        assert_eq!(judged(roles, &calls).len(), 1);
    }

    #[test]
    fn each_program_is_held_to_its_own_rules() {
        let start = |program, with, role| Start {
            program,
            with,
            role,
        };
        let roles = || {
            vec![
                Role {
                    name: "port",
                    may: May {
                        starts: vec![
                            start("/p", Some("daemon"), Some("daemon")),
                            start("/usr/bin/getent", None, Some("helper")),
                        ],
                        reads: vec![("/etc/resolv.conf", "a test")],
                        ..May::default()
                    },
                },
                Role {
                    name: "daemon",
                    may: May {
                        tor: Tor::Must,
                        users: Users::Once,
                        ..May::default()
                    },
                },
                Role {
                    name: "helper",
                    may: May {
                        users: Users::Often("a test"),
                        any_socket: Some("a test"),
                        ..May::default()
                    },
                },
            ]
        };
        let fine = vec![
            (0, open("/etc/resolv.conf")),
            (0, Call::Fork(1)),
            (1, run("/p", &["p", "daemon"], None)),
            (1, Call::Fork(2)),
            (2, connect(RELAY)),
            (0, Call::Fork(3)),
            (3, run("/usr/bin/getent", &["getent"], None)),
            (3, open("/etc/passwd")),
            (3, open("/etc/passwd")),
        ];
        assert_eq!(judged(roles(), &fine), Vec::<String>::new());
        for (planted, role) in [
            ((0, connect(RELAY)), "port: "),
            ((0, Call::Stream(line())), "port: "),
            ((0, run("/p", &["p", "other"], None)), "port: "),
            ((1, open("/etc/resolv.conf")), "daemon: "),
            ((2, open("/etc/resolv.conf")), "daemon: "),
            ((1, run("/usr/bin/getent", &["getent"], None)), "daemon: "),
            ((3, Call::Stream(line())), "helper: "),
            ((3, Call::IoUring { refused: false }), "helper: "),
        ] {
            let mut calls = fine.clone();
            calls.push(planted);
            let wrong = judged(roles(), &calls);
            assert!(wrong.len() == 1 && wrong[0].starts_with(role), "{wrong:?}");
        }
        // The daemon that must reach Tor never ran.
        assert_eq!(judged(roles(), &[]), ["daemon: never reached a Tor relay"]);
        // A start that did not happen gives no role.
        let failed = [
            (0, run("/p", &["p", "daemon"], Some("ENOENT"))),
            (0, connect(RELAY)),
        ];
        assert_eq!(judged(roles(), &failed).len(), 2);
        let mut unknown = roles();
        unknown[0].may.starts[0].role = Some("nobody");
        assert!(judged(unknown, &[])[0].contains("nobody"));
        assert_eq!(judged(Vec::new(), &[]).len(), 1);
    }

    #[test]
    fn a_start_with_an_argument_goes_before_one_without() {
        let start = |with, role| Start {
            program: "/q",
            with,
            role: Some(role),
        };
        let found = |starts, arguments: &[&str]| {
            let (tor, starts) = (Tor::May, starts);
            let roles = vec![
                Role {
                    name: "first",
                    may: May {
                        starts,
                        ..May::default()
                    },
                },
                Role {
                    name: "loose",
                    may: May {
                        tor,
                        ..May::default()
                    },
                },
                Role {
                    name: "strict",
                    may: May::default(),
                },
            ];
            judged(
                roles,
                &[(0, run("/q", arguments, None)), (0, connect(RELAY))],
            )
        };
        let both = vec![start(None, "loose"), start(Some("--safe"), "strict")];
        assert_eq!(found(both.clone(), &["q"]), Vec::<String>::new());
        let wrong = found(both, &["q", "--safe"]);
        assert!(wrong.len() == 1 && wrong[0].starts_with("strict: "));
        let unclear = vec![start(Some("-a"), "loose"), start(Some("-b"), "strict")];
        assert!(found(unclear, &["q", "-a", "-b"])[0].contains("several roles"));
    }

    #[test]
    fn a_record_is_trusted_only_from_its_start_to_its_end() {
        let relays = HashSet::from([at(RELAY)]);
        let role = || Role {
            name: "p",
            may: May::default(),
        };
        let found = |log: &str| wrong(&read(log), &expected(vec![role()], &relays)).len();
        let start = "1 execve(\"/p\", [\"p\"], 0x7ffd /* 9 vars */) = 0\n";
        let end = "1 +++ exited with 0 +++\n";
        assert_eq!(found(&format!("{start}{end}")), 0);
        assert_eq!(found(start), 1);
        assert_eq!(found(end), 1);
        assert_eq!(found(""), 2);
        assert_eq!(found(&format!("{}{end}", start.replace("/p", "/q"))), 1);
        assert_eq!(
            found(&format!(
                "{}{end}",
                start.replace("= 0", "= -1 EACCES (No)")
            )),
            1
        );
        let mut through = expected(vec![role()], &relays);
        through.through_tor = vec![at(RELAY)];
        assert_eq!(wrong(&read(&format!("{start}{end}")), &through).len(), 1);
    }

    #[test]
    fn a_tool_that_knows_nothing_of_tor_is_caught() {
        let may = May {
            tor: Tor::May,
            ..May::default()
        };
        let (lookup, direct) = (open("/etc/resolv.conf"), connect("203.0.113.1:443"));
        assert!(catches(&alone(&may, &[lookup.clone(), direct.clone()])));
        assert!(!catches(&alone(&may, &[lookup])));
        assert!(!catches(&alone(&may, &[direct])));
    }

    const START: &str = r#"1 execve("/p", ["p"], ["http_proxy=http://127.0.0.1:9", "https_proxy=http://127.0.0.1:9", "all_proxy=socks5://127.0.0.1:9"]) = 0"#;
    const END: &str = "1 +++ exited with 0 +++";
    const TCP: &str = "1 socket(AF_INET, SOCK_STREAM, IPPROTO_TCP) = 3";

    /// Returns what is wrong with a record of these lines alone, for which `relay`
    /// is the only one.
    fn whole(lines: &[&str], may: May<'_>, relay: &str) -> Vec<String> {
        let relays = HashSet::from([at(relay)]);
        let log = super::super::record::without_environment(&lines.join("\n"));
        wrong(
            &read(&log),
            &expected(vec![Role { name: "p", may }], &relays),
        )
    }

    /// Returns what is wrong with a run of `/p` that has `lines`.
    fn traced(lines: &[&str], may: May<'_>) -> Vec<String> {
        whole(&[&[START][..], lines, &[END]].concat(), may, RELAY)
    }

    /// Writes a call on descriptor 3 with an address.
    fn call(name: &str, to: &str) -> String {
        let to = at(to);
        format!(
            r#"1 {name}(3, {{sa_family=AF_INET, sin_port=htons({}), sin_addr=inet_addr("{}")}}, 16) = 0"#,
            to.port(),
            to.ip()
        )
    }

    fn reaches(tor: Tor) -> May<'static> {
        May {
            tor,
            ..May::default()
        }
    }

    /// Checks that `found` is one line, which has `what`.
    fn is_said(found: &[String], what: &str) {
        assert!(
            matches!(found, [one] if one.contains(what)),
            "{what}: {found:?}"
        );
    }

    #[test]
    fn every_process_of_a_record_has_its_end() {
        let judged = |lines: &[&str]| whole(lines, May::default(), RELAY);
        let child = "1 fork() = 2";
        let thread = "1 clone3({flags=CLONE_FILES|CLONE_THREAD}, 88) = 2";
        let ends = "2 +++ killed by SIGSEGV (core dumped) +++";
        for start in [child, thread] {
            is_said(&judged(&[START, start, END]), "no end of 1");
            assert_eq!(judged(&[START, start, ends, END]), Vec::<String>::new());
        }
        // An end that is cut short is none, nor is a start without a result.
        assert_eq!(judged(&[START, "1 +++ ex"]).len(), 2);
        let cut = r#"1 execve("/p", ["p"], []"#;
        is_said(&judged(&[cut, END]), "does not begin with the start");
    }

    #[test]
    fn a_message_over_a_socket_that_nothing_connected_is_said() {
        let named = r#"1 getsockname(8, {sa_family=AF_INET, sin_port=htons(47000), sin_addr=inet_addr("10.0.0.2")}, [16]) = 0"#;
        let sent = r#"1 sendto(8, "x", 1, 0, NULL, 0) = 1"#;
        let header = r#"{msg_name=NULL, msg_namelen=0, msg_iov=[{iov_base="x", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}"#;
        let message = format!("1 sendmsg(8, {header}, 0) = 1");
        let several = format!("1 sendmmsg(8, [{{msg_hdr={header}, msg_len=1}}], 1, 0) = 1");
        for sent in [sent, &message, &several] {
            is_said(
                &traced(&[named, sent], May::default()),
                "does not let be read",
            );
        }
        let failed = sent.replace("= 1", "= -1 ENOTCONN (Transport endpoint is not connected)");
        assert_eq!(traced(&[named, &failed], May::default()).len(), 0);
        // Who came to a listener of its own, with an address asked for or not, and a
        // pair with the number of a socket that was closed.
        let own = May {
            connections: vec![at("10.0.0.2:47000")],
            ..May::default()
        };
        let came = r#"1 accept4(3, {sa_family=AF_INET, sin_port=htons(5), sin_addr=inet_addr("10.0.0.9")}, [128 => 16], SOCK_CLOEXEC) = 8"#;
        let unasked = "1 accept(3, NULL, NULL) = 8";
        for came in [came, unasked] {
            let lines = [TCP, came, named, sent];
            assert_eq!(traced(&lines, own.clone()), Vec::<String>::new());
        }
        let pair = "1 socketpair(AF_UNIX, SOCK_STREAM|SOCK_CLOEXEC, 0, [3, 4]) = 0";
        let over = "1 sendto(3, \"x\", 1, 0, NULL, 0) = 1";
        assert_eq!(traced(&[TCP, pair, over], own), Vec::<String>::new());
    }

    #[test]
    fn the_traced_program_itself_has_the_bait() {
        let relay = call("connect", RELAY);
        let bare = r#"1 execve("/p", ["p"], []) = 0"#;
        let judged = |may| whole(&[bare, TCP, &relay, END], may, RELAY);
        is_said(&judged(reaches(Tor::Must)), "without the proxy settings");
        let may = May {
            no_bait: Some("a test"),
            ..reaches(Tor::Must)
        };
        assert_eq!(judged(may), Vec::<String>::new());
    }

    #[test]
    fn an_address_of_ipv4_is_the_same_in_both_spellings() {
        let mapped = at("[::ffff:192.0.2.1]:9001");
        let relays = HashSet::from([at(RELAY)]);
        let mut through = expected(vec![Role::default()], &relays);
        through.through_tor = vec![mapped];
        let record = read(&[START, END].join("\n"));
        is_said(&wrong(&record, &through), "is a relay's address");
        let to = |to| Call::Connect {
            to,
            failed: false,
            unknown: false,
        };
        none_is_wrong(&reaches(Tor::Must), &[to(mapped)]);
        let found = alone(&most(), &[connect("[::ffff:127.0.0.1]:9")]);
        is_said(&found, "where the proxy settings");
        none_is_wrong(&most(), &[connect("[::ffff:127.0.0.1]:47001")]);
    }

    #[test]
    fn a_relay_with_a_private_address_is_a_relay() {
        let relay = "10.0.0.1:9001";
        let connected = call("connect", relay);
        let judged = |tor, connections| {
            let may = May {
                connections,
                ..reaches(tor)
            };
            whole(&[START, TCP, &connected, END], may, relay)
        };
        for named in [vec![], vec![at(relay)]] {
            assert_eq!(judged(Tor::Must, named), Vec::<String>::new());
        }
        is_said(&judged(Tor::Never, vec![at(relay)]), "not to reach Tor");
    }

    #[test]
    fn what_is_allowed_for_one_use_is_not_for_another() {
        let datagrams = May {
            datagrams: vec![at("10.0.0.1:53")],
            ..May::default()
        };
        let to = call("connect", "10.0.0.1:53");
        is_said(&traced(&[TCP, &to], datagrams), "not asked to reach");
        // A listener has the port that was named, or one that the system chose.
        let one = || May {
            connections: vec![at("127.0.0.1:80")],
            ..May::default()
        };
        let listen = |port: u16| {
            let bind = call("bind", &format!("127.0.0.1:{port}"));
            traced(&[TCP, &bind, "1 listen(3, 128) = 0"], one())
        };
        assert_eq!(listen(8080).len(), 2);
        assert_eq!(listen(80), Vec::<String>::new());
        assert_eq!(listen(0), Vec::<String>::new());
        let datagrams = May {
            datagrams: vec![at(HERE)],
            ..May::default()
        };
        none_is_wrong(&datagrams, &[Call::Bind(at(HERE))]);
        each_is_wrong(&datagrams, &[Call::Listen(Some(at(HERE)))]);
    }

    #[test]
    fn an_abstract_name_is_no_path() {
        let local = |name: &str| {
            let to = format!("1 connect(3, {{sa_family=AF_UNIX, sun_path=@\"{name}\"}}, 10) = 0");
            let may = May {
                sockets: vec!["@test/a"],
                ..May::default()
            };
            traced(&["1 socket(AF_UNIX, SOCK_STREAM, 0) = 3", &to], may)
        };
        assert_eq!(local("test/a"), Vec::<String>::new());
        for other in ["test//a", "test/./a", "test/b/../a"] {
            is_said(&local(other), "which it was not to use");
        }
    }

    #[test]
    fn only_what_is_listened_on_is_a_transports() {
        let named = r#"1 getsockname(3, {sa_family=AF_INET, sin_port=htons(47000), sin_addr=inet_addr("127.0.0.1")}, [16]) = 0"#;
        let another = "1 socket(AF_INET, SOCK_STREAM, IPPROTO_TCP) = 4";
        let to = call("connect", "127.0.0.1:47000").replace("(3,", "(4,");
        let bind = call("bind", "127.0.0.1:0");
        let judged = |between: &[&str]| {
            let may = May {
                transport: true,
                ..May::default()
            };
            traced(&[&[TCP, &bind][..], between, &[another, &to]].concat(), may)
        };
        let listen = "1 listen(3, 128) = 0";
        is_said(&judged(&[named]), "not asked to reach");
        is_said(&judged(&[listen]), "not asked to reach");
        let failed = "1 listen(3, 128) = -1 EADDRINUSE (Address already in use)";
        is_said(&judged(&[named, failed]), "not asked to reach");
        // The two in either order.
        assert_eq!(judged(&[listen, named]), Vec::<String>::new());
        assert_eq!(judged(&[named, listen]), Vec::<String>::new());
    }

    #[test]
    fn a_connection_without_an_outcome_reaches_no_relay() {
        let relay = call("connect", RELAY);
        let end = |with: &str| relay.replace(") = 0", with);
        let waiting = end(" <unfinished ...>");
        let restarted = end(") = ? ERESTARTSYS (To be restarted if SA_RESTART is set)");
        let refused = end(") = -1 EAGAIN (Resource temporarily unavailable)");
        let interrupted = end(") = -1 EINTR (Interrupted system call)");
        for cut in [&waiting, &restarted, &refused, &interrupted] {
            is_said(&traced(&[TCP, cut], reaches(Tor::Must)), "never reached");
            let never = traced(&[TCP, cut], reaches(Tor::Never));
            assert!(never[1].contains("not to reach Tor"), "{never:?}");
        }
        let under_way = end(") = -1 EINPROGRESS (Operation now in progress)");
        for lines in [&[TCP, &under_way][..], &[TCP, &restarted, &relay]] {
            assert_eq!(traced(lines, reaches(Tor::Must)), Vec::<String>::new());
        }
    }

    #[test]
    fn an_address_with_a_scope_is_refused() {
        let to = |scope| {
            format!(
                r#"1 connect(3, {{sa_family=AF_INET6, sin6_port=htons(80), sin6_flowinfo=htonl(0), inet_pton(AF_INET6, "fe80::1", &sin6_addr), sin6_scope_id={scope}}}, 28) = 0"#
            )
        };
        let socket = "1 socket(AF_INET6, SOCK_STREAM, IPPROTO_TCP) = 3";
        for scope in ["2", "if_nametoindex(\"eth0\")"] {
            let judged = |named| {
                let may = May {
                    connections: vec![at(named)],
                    ..May::default()
                };
                traced(&[socket, &to(scope)], may)
            };
            assert_eq!(judged("[fe80::1]:80"), Vec::<String>::new());
            assert!(judged("[fe80::1%2]:80")[0].contains("without it"));
        }
    }

    #[test]
    fn a_datagram_to_an_address_of_no_family_is_judged() {
        let udp = "1 socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP) = 3";
        let connect = call("connect", "10.0.0.1:69");
        let no_family = r#"{sa_family=AF_UNSPEC, sa_data="\0\t\313\0q\5\0\0\0\0\0\0\0\0"}"#;
        let may = || May {
            datagrams: vec![at("10.0.0.1:69")],
            ..May::default()
        };
        let sendto = format!(r#"1 sendto(3, "x", 1, 0, {no_family}, 16) = 1"#);
        let sendmsg = format!("1 sendmsg(3, {{msg_name={no_family}, msg_namelen=16}}, 0) = 1");
        for sent in [&sendto, &sendmsg] {
            is_said(&traced(&[udp, &connect, sent], may()), "not let be read");
        }
        // It ends a connection, and reaches no one.
        let disconnect = format!("1 connect(3, {no_family}, 16) = 0");
        let found = traced(&[udp, &connect, &disconnect], may());
        assert_eq!(found, Vec::<String>::new());
    }

    #[test]
    fn a_connection_that_is_opened_with_data_is_a_connection() {
        let there = "10.0.0.1:53";
        let address = r#"{sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("10.0.0.1")}"#;
        let datagrams = || May {
            datagrams: vec![at(there)],
            ..May::default()
        };
        let connections = || May {
            connections: vec![at(there)],
            ..May::default()
        };
        let flags = "MSG_NOSIGNAL|MSG_FASTOPEN";
        let sendto = format!(r#"1 sendto(3, "x", 1, {flags}, {address}, 16) = 1"#);
        let header = format!("{{msg_name={address}, msg_namelen=16}}");
        let sendmsg = format!("1 sendmsg(3, {header}, {flags}) = 1");
        let several = format!("1 sendmmsg(3, [{{msg_hdr={header}, msg_len=1}}], 1, {flags}) = 1");
        for sent in [&sendto, &sendmsg, &several] {
            is_said(
                &traced(&[TCP, sent], datagrams()),
                "connected to 10.0.0.1:53",
            );
            assert_eq!(traced(&[TCP, sent], connections()), Vec::<String>::new());
            // Of a socket that the record does not have, nothing is known.
            is_said(&traced(&[sent], connections()), "not let be read");
            // The flag means nothing for a datagram.
            let udp = "1 socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP) = 3";
            assert_eq!(traced(&[udp, sent], datagrams()), Vec::<String>::new());
        }
    }

    #[test]
    fn a_process_that_a_cut_off_call_may_have_made_is_missed() {
        let fork = "1 fork( <unfinished ...>";
        is_said(&traced(&[fork], May::default()), "no end of 1");
        // Its calls are there, so it is known.
        let child = "2 +++ exited with 0 +++";
        assert_eq!(traced(&[fork, child], May::default()), Vec::<String>::new());
    }

    #[test]
    fn what_ends_the_sharing_of_descriptors_is_followed() {
        let relay = call("connect", RELAY).replacen('1', "2", 1);
        let judged = |flags: &str, own: &str| {
            let may = May {
                tor: Tor::May,
                datagrams: vec![at("10.0.0.1:69")],
                no_bait: Some("a test"),
                starts: vec![Start {
                    program: "/t",
                    ..Start::default()
                }],
                ..May::default()
            };
            let lines = [
                &format!("1 clone(child_stack=NULL, flags={flags}SIGCHLD) = 2"),
                own,
                "2 socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP) = 3",
                TCP,
                &relay,
                "2 +++ exited with 0 +++",
            ];
            traced(&lines, may)
        };
        let nothing = "2 unshare(CLONE_FS) = 0";
        is_said(&judged("", nothing), "a socket that is not TCP");
        assert_eq!(judged("CLONE_FILES|", nothing), Vec::<String>::new());
        for own in [
            r#"2 execve("/t", ["t"], []) = 0"#,
            "2 unshare(CLONE_FS|CLONE_FILES) = 0",
            "2 close_range(3, 4294967295, CLOSE_RANGE_UNSHARE) = 0",
        ] {
            is_said(&judged("CLONE_FILES|", own), "a socket that is not TCP");
        }
        let failed = "2 unshare(CLONE_FILES) = -1 EPERM (Operation not permitted)";
        assert_eq!(judged("CLONE_FILES|", failed), Vec::<String>::new());
    }

    #[test]
    fn what_reaches_out_by_no_socket_is_wrong() {
        let key = |kind: &str| format!(r#"1 request_key("{kind}", "a.example", "", 0) = 7"#);
        let lookup = key("dns_resolver");
        is_said(
            &traced(&[&lookup], May::default()),
            "the kernel look a host up",
        );
        assert_eq!(
            traced(&[&key("user")], May::default()),
            Vec::<String>::new()
        );
        let cut = "1 request_key(0x7ffd, 0x7ffe, NULL, 0) = 7";
        is_said(&traced(&[cut], May::default()), "not let be read");

        let tunnel = r#"1 openat(AT_FDCWD, "/dev/net/tun", O_RDWR|O_CLOEXEC) = 3"#;
        is_said(&traced(&[tunnel], May::default()), "a network interface");
        let named = May {
            reads: vec![("/dev/net/tun", "it makes an interface")],
            ..May::default()
        };
        assert_eq!(traced(&[tunnel], named), Vec::<String>::new());
    }

    #[test]
    fn the_name_of_a_file_is_no_start_of_a_program() {
        let open = r#"1 openat(AT_FDCWD, "/tmp/execve(", O_RDONLY) = 3"#;
        assert_eq!(traced(&[open], May::default()), Vec::<String>::new());
    }

    #[test]
    fn a_device_that_takes_packets_is_known_by_every_path() {
        let devices = [
            "/dev/net/tun",
            "/dev//net/./tun",
            "/dev/tun",
            "/dev/ppp",
            "/dev/tap5",
            "tun",
            "./tun",
            "net/tun",
            "dev/net/tun",
            "../../dev/net/tun",
            "tap12",
            "ppp",
        ];
        each_is_wrong(&May::default(), &devices.map(open));
        let others = [
            "/dev/net",
            "/dev/tap",
            "/dev/tape0",
            "/dev/null",
            "/home/a/tun",
            "src/tun",
            "tun.rs",
            "tap",
            "/sys/class/net/tap5",
        ];
        none_is_wrong(&May::default(), &others.map(open));
        // It is named as it was opened.
        let may = May {
            reads: vec![("tun", "it makes an interface")],
            ..May::default()
        };
        none_is_wrong(&may, &[open("/dev/net"), open("tun")]);
        each_is_wrong(&may, &[open("/dev/net/tun")]);
    }
}
