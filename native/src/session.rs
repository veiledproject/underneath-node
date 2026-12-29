//! Sessions, one per name in the process, shared by every handle that
//! asks for that name, in any worker.

use std::collections::{HashMap, HashSet};
use std::hash::{BuildHasher as _, Hash as _, Hasher as _, RandomState};
use std::sync::{Arc, Condvar, LazyLock, Mutex, PoisonError};
use std::task::{Context, Poll, Waker};
use std::time::Duration;

use napi::Env;
use napi::bindgen_prelude::{Buffer, PromiseRaw, Unknown, within_runtime_if_available};
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use tokio::sync::oneshot;
use underneath::bridge::{Lookup, Transport};
use underneath::onion::{ClientKey, Defences};
use underneath::{
    Blockage, Condition, Config, ErrorKind, Event, IpVersion, Keep, Metrics, Net, Reach, Session,
};

use crate::datagram::NativeUdpSocket;
use crate::error::{closed, coded, exposure_name, exposure_named, failure, invalid};
use crate::listener::{NativeListener, OnionLease};
use crate::onion::{NativeClientKey, NativeOnionKey, public_key_of};
use crate::reach::{LookupSink, NativeBridgeRequest, NativeReach, bridge_of, lookup_of, way_name};
use crate::stream::NativeStream;

/// A pluggable transport, as the TypeScript layer passes it.
#[napi(object)]
#[derive(Clone, Debug)]
pub struct NativeTransport {
    /// The program's full path.
    pub path: String,
    /// The transport names it provides, such as `obfs4`.
    pub protocols: Vec<String>,
    /// The arguments its program is started with.
    pub args: Option<Vec<String>>,
}

/// What a session starts with, already checked by the TypeScript layer.
/// It has no `Debug`, since it may hold the identity.
#[napi(object)]
pub struct NativeSessionOptions {
    pub name: String,
    /// `state`, `freshGuards` or `nothing`.
    pub persist: String,
    pub strict: bool,
    /// The names of the exposures to refuse.
    pub refuse: Vec<String>,
    /// The hosts file to read in place of the system's.
    pub hosts_file: Option<String>,
    /// Reads no hosts file at all.
    pub no_hosts_file: bool,
    /// By the relays if there is none, or as the session of the name that
    /// was opened without one goes by now.
    pub reach: Option<NativeReach>,
    /// Who looks up the names that reaching Tor takes: `system`,
    /// `application`, for the function given to `open`, or `refused`.
    pub bridge_lookup: String,
    pub transports: Vec<NativeTransport>,
    /// The folder the state is kept in, in place of the user's cache folder.
    pub state_dir: Option<String>,
    /// The folder the working folder is made in.
    pub work_dir: Option<String>,
    /// The identity the state is sealed for, in place of the detected one.
    pub identity: Option<Buffer>,
    /// The addresses the session gives names, as a hosts file would.
    pub hosts: Option<Vec<NativeHost>>,
    /// A digest of the names above, of the client keys the session is opened
    /// with and of which function its `bridge_lookup` is, so that a second
    /// opening of the name with others fails as it does for the options
    /// above.
    pub given: Option<String>,
}

/// The addresses a session gives one name.
#[napi(object)]
pub struct NativeHost {
    pub name: String,
    pub addresses: Vec<String>,
}

/// How an onion address is listened on, already checked by the TypeScript
/// layer.
#[napi(object)]
pub struct NativeOnionOptions {
    /// Reports each client's circuit as its address.
    pub circuit_addresses: bool,
    /// The public keys of the clients the address admits, 32 bytes each;
    /// any client if absent.
    pub clients: Option<Vec<Buffer>>,
    /// The clients a second the introduction points pass on, with
    /// `introduction_burst`.
    pub introduction_rate: Option<u32>,
    pub introduction_burst: Option<u32>,
    /// How many introduction points the address keeps.
    pub introduction_points: Option<u32>,
    /// How many clients the descriptor lists at least while the address
    /// admits named ones.
    pub client_padding: Option<u32>,
    /// Keeps the address from being published.
    pub unpublished: bool,
}

/// The rules of a scope of a session, already checked by the TypeScript
/// layer.
#[napi(object)]
#[derive(Clone, Default)]
pub struct NativeScope {
    /// The key of the circuits its connections through Tor keep to.
    pub isolation: Option<String>,
    /// Gives each connection and lookup through Tor a circuit of its own,
    /// in place of `isolation`.
    pub fresh: bool,
    /// 4 or 6: the only addresses its lookups give.
    pub family: Option<u32>,
    /// The names of the exposures it refuses, beyond the session's.
    pub refuse: Vec<String>,
    /// Refuses every exposure.
    pub strict: bool,
    /// Reads no hosts file.
    pub no_hosts_file: bool,
    /// Ports the exit relay of its connections to addresses also allows.
    pub exit_ports: Option<Vec<u16>>,
    /// Shares the exit relay a connection to the same address kept.
    pub share_exit: bool,
    /// Keeps one exit relay for each host.
    pub keep_exit: bool,
}

impl NativeScope {
    /// Returns this scope with `more` added: what either refuses is
    /// refused, and what `more` sets replaces this scope's.
    fn with(&self, more: NativeScope) -> NativeScope {
        let mut refuse = self.refuse.clone();
        refuse.extend(more.refuse);
        // `fresh` and `isolation` replace each other, as the core's handles
        // do: the one `more` sets wins.
        let (isolation, fresh) = if more.fresh {
            (None, true)
        } else if more.isolation.is_some() {
            (more.isolation, false)
        } else {
            (self.isolation.clone(), self.fresh)
        };
        NativeScope {
            isolation,
            fresh,
            family: more.family.or(self.family),
            refuse,
            strict: self.strict || more.strict,
            no_hosts_file: self.no_hosts_file || more.no_hosts_file,
            exit_ports: more.exit_ports.or_else(|| self.exit_ports.clone()),
            share_exit: self.share_exit || more.share_exit,
            keep_exit: self.keep_exit || more.keep_exit,
        }
    }
}

/// An event of the core, flattened for JavaScript: `kind` says which, and
/// only the fields of that kind are set.
#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct NativeEvent {
    pub kind: String,
    pub exposure: Option<String>,
    pub to: Option<String>,
    pub from: Option<String>,
    pub address: Option<String>,
    pub lacking: Option<String>,
    pub reason: Option<String>,
    /// For `trying`, `notReached` and `ready`: the way to the Tor network.
    pub way: Option<String>,
    /// For `ready`: whether the client started from the kept state.
    pub from_kept_state: Option<bool>,
    /// For `ready`: how long the start took, in milliseconds.
    pub took: Option<f64>,
}

/// How a session's connections fare. Times are in milliseconds, absent while
/// there is nothing to go by. A count is a float, which holds every whole
/// number up to 2^53.
#[napi(object)]
#[derive(Clone, Debug)]
pub struct NativeMetrics {
    pub condition: String,
    pub relay_connections: f64,
    pub relay_round_trip: Option<f64>,
    pub circuits_ready: f64,
    pub circuits_building: f64,
    pub circuits_built: f64,
    pub circuits_failed: f64,
    pub circuit_build_time: Option<f64>,
    pub connections_opened: f64,
    pub connections_failed: f64,
    pub connections_retried: f64,
    pub connect_time: Option<f64>,
    pub onion_connections_opened: f64,
    pub onion_connections_failed: f64,
    pub onion_connections_retried: f64,
    pub onion_connect_time: Option<f64>,
    pub bytes_received: f64,
    pub bytes_sent: f64,
}

/// Returns the name the TypeScript layer knows `condition` by.
fn condition_name(condition: Condition) -> &'static str {
    match condition {
        Condition::NotStarted => "notStarted",
        Condition::Starting => "starting",
        Condition::Stalled => "stalled",
        Condition::Offline => "offline",
        Condition::Suspended => "suspended",
        // The core's version is pinned, so `Online` is the only one left.
        _ => "online",
    }
}

#[allow(
    clippy::cast_precision_loss,
    reason = "JavaScript's numbers are exact up to 2^53, which no count reaches"
)]
fn metrics_of(metrics: &Metrics) -> NativeMetrics {
    let millis = |time: Option<Duration>| time.map(|time| time.as_secs_f64() * 1000.0);
    NativeMetrics {
        condition: condition_name(metrics.condition).to_owned(),
        relay_connections: metrics.relay_connections as f64,
        relay_round_trip: millis(metrics.relay_round_trip),
        circuits_ready: metrics.circuits_ready as f64,
        circuits_building: metrics.circuits_building as f64,
        circuits_built: metrics.circuits_built as f64,
        circuits_failed: metrics.circuits_failed as f64,
        circuit_build_time: millis(metrics.circuit_build_time),
        connections_opened: metrics.streams_opened as f64,
        connections_failed: metrics.streams_failed as f64,
        connections_retried: metrics.streams_retried as f64,
        connect_time: millis(metrics.stream_open_time),
        onion_connections_opened: metrics.onion_streams_opened as f64,
        onion_connections_failed: metrics.onion_streams_failed as f64,
        onion_connections_retried: metrics.onion_streams_retried as f64,
        onion_connect_time: millis(metrics.onion_stream_open_time),
        bytes_received: metrics.bytes_received as f64,
        bytes_sent: metrics.bytes_sent as f64,
    }
}

/// A JavaScript listener for a session's events. It never keeps the event
/// loop alive: a session's upkeep is no reason for a script to keep
/// running.
type EventSink =
    ThreadsafeFunction<NativeEvent, Unknown<'static>, NativeEvent, napi::Status, false, true>;

/// The JavaScript listeners of one session, which its observer tells.
#[derive(Default)]
struct Listeners {
    next: u32,
    sinks: Vec<(u32, EventSink)>,
}

/// An onion address that listeners of a session hold, with what it was
/// started with, which every further listener on it must ask for too.
pub struct Onion {
    /// The listeners on it, those still binding included.
    pub listeners: usize,
    /// The listeners on it still binding, which the core does not count
    /// as listening yet.
    pub binding: usize,
    pub published: bool,
    pub defences: Defences,
    pub client_padding: Option<usize>,
}

/// The onion addresses a session's listeners hold, by address.
pub type Onions = Arc<Mutex<HashMap<String, Onion>>>;

/// A session of the core, and what every handle on it shares.
struct Shared {
    session: Session,
    /// The options it was opened with, so a second opening of the name with
    /// other options fails rather than silently getting these.
    options: u64,
    /// How it may reach the Tor network now, which `set_reach` changes: a
    /// second opening that asks for another way fails too, as it would get
    /// more than it asked for, or less.
    reach: u64,
    /// Whether it was opened without a `reach`.
    any_reach: bool,
    listeners: Arc<Mutex<Listeners>>,
    onions: Onions,
    /// The handles open on it; the last to close closes the session.
    handles: usize,
    /// Set once the last handle has closed, until the session has sealed
    /// its state: the name cannot be opened or purged meanwhile.
    closing: bool,
}

/// Every session in the process, by name: those open, and those closing.
static SESSIONS: LazyLock<Mutex<HashMap<String, Shared>>> = LazyLock::new(Mutex::default);

/// The names whose state is being purged.
static PURGING: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Mutex::default);

/// Woken each time a session finishes closing or a purge ends.
static SETTLED: Condvar = Condvar::new();

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn sessions() -> std::sync::MutexGuard<'static, HashMap<String, Shared>> {
    SESSIONS.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Returns the registry once no session of `name` is closing and no purge
/// of it is running, so that work on one generation of the name's state
/// never overlaps the next.
fn settled(name: &str) -> std::sync::MutexGuard<'static, HashMap<String, Shared>> {
    let mut sessions = sessions();
    while sessions.get(name).is_some_and(|shared| shared.closing) || lock(&PURGING).contains(name) {
        sessions = SETTLED
            .wait(sessions)
            .unwrap_or_else(PoisonError::into_inner);
    }
    sessions
}

/// Returns the addresses of `text`, or the failure for one that is not an
/// IP address.
fn addresses_of(text: &[String]) -> napi::Result<Vec<std::net::IpAddr>> {
    text.iter()
        .map(|address| {
            address
                .parse()
                .map_err(|_| invalid(format!("{address:?} is not an IP address")))
        })
        .collect()
}

/// Removes the session of `name` from the registry once it has closed.
fn closed_down(name: &str) {
    let mut sessions = sessions();
    if sessions.get(name).is_some_and(|shared| shared.closing) {
        sessions.remove(name);
    }
    drop(sessions);
    SETTLED.notify_all();
}

/// The key the options are hashed with, the same for the whole process.
static FINGERPRINTS: LazyLock<RandomState> = LazyLock::new(RandomState::new);

/// Returns the options as one comparable value, with what is unordered
/// put in order. It is a keyed hash, so that it holds neither the bridge
/// lines nor the identity, which are secrets.
fn fingerprint(options: &NativeSessionOptions) -> u64 {
    let mut refuse = options.refuse.clone();
    refuse.sort();
    refuse.dedup();
    let mut hasher = FINGERPRINTS.build_hasher();
    (
        &options.persist,
        options.strict,
        refuse,
        &options.hosts_file,
        options.no_hosts_file,
        &options.bridge_lookup,
        &options.state_dir,
        &options.work_dir,
        &options.given,
    )
        .hash(&mut hasher);
    for transport in &options.transports {
        (&transport.path, &transport.protocols, &transport.args).hash(&mut hasher);
    }
    match &options.identity {
        Some(identity) => {
            true.hash(&mut hasher);
            identity.as_ref().hash(&mut hasher);
        }
        None => false.hash(&mut hasher),
    }
    hasher.finish()
}

/// Returns `reach` as one comparable value, a keyed hash as [`fingerprint`]
/// is.
fn reach_fingerprint(reach: &NativeReach) -> u64 {
    FINGERPRINTS.hash_one(reach)
}

/// Builds the core's configuration from the options.
fn config(
    options: &NativeSessionOptions,
    lookup: Lookup,
    listeners: Arc<Mutex<Listeners>>,
) -> napi::Result<Config> {
    let keep = match options.persist.as_str() {
        "state" => Keep::State,
        "freshGuards" => Keep::StateWithNewGuards,
        "nothing" => Keep::Nothing,
        other => return Err(invalid(format!("persist cannot be {other:?}"))),
    };
    let mut config = Config::new(&options.name)
        .keep(keep)
        .reach(match &options.reach {
            Some(reach) => reach.reach()?,
            None => Reach::direct(),
        })
        .bridge_lookup(lookup);
    if options.strict {
        config = config.strict();
    }
    for name in &options.refuse {
        let exposure = exposure_named(name)
            .ok_or_else(|| invalid(format!("no exposure is named {name:?}")))?;
        config = config.refuse(exposure);
    }
    if options.no_hosts_file {
        config = config.without_hosts_file();
    } else if let Some(path) = &options.hosts_file {
        config = config.hosts_file(path);
    }
    for transport in &options.transports {
        let made = Transport::new(&transport.path, &transport.protocols).map_err(|why| {
            invalid(format!(
                "the transport {:?} cannot be used: {why}",
                transport.path
            ))
        })?;
        config = config.transport(made.args(transport.args.iter().flatten()));
    }
    if let Some(folder) = &options.state_dir {
        config = config.state_folder(folder);
    }
    if let Some(folder) = &options.work_dir {
        config = config.working_folder(folder);
    }
    if let Some(identity) = &options.identity {
        config = config.identity(identity.to_vec());
    }
    Ok(config.on_event(move |event| deliver(&listeners, event)))
}

/// Tells each of `listeners` of `event`, if this package passes it on.
fn deliver(listeners: &Mutex<Listeners>, event: &Event) {
    let Some(event) = flatten(event) else { return };
    let listeners = lock(listeners);
    for (_, sink) in &listeners.sinks {
        sink.call(event.clone(), ThreadsafeFunctionCallMode::NonBlocking);
    }
}

/// Returns an event as JavaScript sees it, or `None` for one this package
/// does not pass on.
fn flatten(event: &Event) -> Option<NativeEvent> {
    let plain = |kind: &str| NativeEvent {
        kind: kind.to_owned(),
        ..NativeEvent::default()
    };
    Some(match event {
        Event::Starting => plain("starting"),
        Event::Trying { way, .. } => NativeEvent {
            way: Some(way_name(*way).to_owned()),
            ..plain("trying")
        },
        Event::NotReached { way, why, .. } => NativeEvent {
            way: Some(way_name(*way).to_owned()),
            reason: Some(blockage_name(*why).to_owned()),
            ..plain("notReached")
        },
        Event::StateDiscarded => plain("stateDiscarded"),
        Event::StateNotKept => plain("stateNotKept"),
        Event::Ready {
            way,
            from_kept_state,
            took,
            ..
        } => NativeEvent {
            way: Some(way_name(*way).to_owned()),
            from_kept_state: Some(*from_kept_state),
            took: Some(took.as_secs_f64() * 1000.0),
            ..plain("ready")
        },
        Event::Online => plain("online"),
        Event::Outdated { lacking, .. } => NativeEvent {
            lacking: Some(lacking.clone()),
            ..plain("outdated")
        },
        Event::Obsolete { lacking, .. } => NativeEvent {
            lacking: Some(lacking.clone()),
            ..plain("obsolete")
        },
        Event::Exposed { exposure, to, .. } => NativeEvent {
            exposure: Some(exposure_name(*exposure).to_owned()),
            to: Some(to.to_string()),
            ..plain("exposure")
        },
        Event::Reachable { address, .. } => NativeEvent {
            address: Some(address.clone()),
            ..plain("reachable")
        },
        Event::Unreachable { address, .. } => NativeEvent {
            address: Some(address.clone()),
            ..plain("unreachable")
        },
        Event::Offline { why, .. } => NativeEvent {
            reason: Some(blockage_name(*why).to_owned()),
            ..plain("offline")
        },
        Event::ConnectFailed { to, from, .. } => NativeEvent {
            to: Some(to.to_string()),
            from: from.map(|from| from.to_string()),
            ..plain("connectFailed")
        },
        Event::Dropped { from, .. } => NativeEvent {
            from: Some(from.to_string()),
            ..plain("dropped")
        },
        _ => return None,
    })
}

/// Returns whether `event` concerns the whole session rather than what
/// one handle did.
fn session_wide(event: &Event) -> bool {
    startup(event)
        || matches!(
            event,
            Event::Online | Event::Outdated { .. } | Event::Obsolete { .. } | Event::Offline { .. }
        )
}

/// Returns whether `event` concerns starting the client, which the handle
/// whose call started it hears as well as the session.
fn startup(event: &Event) -> bool {
    matches!(
        event,
        Event::Starting
            | Event::Trying { .. }
            | Event::NotReached { .. }
            | Event::StateDiscarded
            | Event::StateNotKept
            | Event::Ready { .. }
    )
}

/// Returns whether a scope's own listeners hear `event`, which the core
/// reports to the scope's observer: what the scope did, and the starting
/// of the client by its call.
fn for_scope(event: &Event) -> bool {
    !session_wide(event) || startup(event)
}

fn blockage_name(why: Blockage) -> &'static str {
    match why {
        Blockage::NoNetwork => "noNetwork",
        Blockage::Filtered => "filtered",
        Blockage::TorUnreachable => "torUnreachable",
        Blockage::ClockSkewed => "clockSkewed",
        Blockage::NoRelayList => "noRelayList",
        Blockage::ServerNotFound => "serverNotFound",
        _ => "other",
    }
}

/// A handle on a session of the core. Each JavaScript `Session` holds one;
/// handles of one name share the core's session.
#[napi]
pub struct NativeSession {
    name: String,
    /// The core's session while this handle is open.
    session: Mutex<Option<Session>>,
    /// The listeners this handle added, removed when it closes.
    subscribed: Mutex<Vec<u32>>,
    /// The rules of a scope made with `derive`; `None` for a session's own
    /// handle.
    scope: Option<NativeScope>,
    /// A scope's own listeners, which hear the events of what the scope
    /// does, as the core's observed handles do.
    own: Option<Arc<Mutex<Listeners>>>,
    /// The onion addresses of the session's listeners, shared by its
    /// handles.
    onions: Onions,
    /// The client key a scope's connections to its onion service use,
    /// held by the core only while they are made.
    client_key: Option<ClientKey>,
    /// What ends each trial of a bridge and request for bridges under way,
    /// by the number the TypeScript layer gave the call.
    calls: Calls,
}

/// The calls of a handle that can be ended, by number.
type Calls = Arc<Mutex<HashMap<u32, oneshot::Sender<()>>>>;

/// A call that can be ended, which leaves its handle's list as it ends.
struct Call {
    calls: Calls,
    id: u32,
    ended: oneshot::Receiver<()>,
}

impl Call {
    /// Runs `work` until it is done or the call is ended.
    async fn run<T>(mut self, work: impl Future<Output = napi::Result<T>>) -> napi::Result<T> {
        tokio::select! {
            done = work => done,
            _ = &mut self.ended => Err(coded("ABORT_ERR", "the call was aborted")),
        }
    }
}

impl Drop for Call {
    fn drop(&mut self) {
        lock(&self.calls).remove(&self.id);
    }
}

#[napi]
impl NativeSession {
    /// Opens a handle on the session of `options.name`, starting the
    /// session, with its names and `client_keys`, if no handle in the
    /// process has it open. `lookup` is asked for the names that reaching
    /// Tor takes, if `options.bridge_lookup` is `application`.
    #[napi(factory)]
    pub fn open(
        mut options: NativeSessionOptions,
        client_keys: Option<Vec<&NativeClientKey>>,
        #[napi(ts_arg_type = "(question: NativeLookup) => void")] lookup: Option<LookupSink>,
    ) -> napi::Result<Self> {
        // The core folds the name to lower case, so the registry does too:
        // `App` and `app` are one application, with one state folder.
        options.name = options.name.to_ascii_lowercase();
        let wanted = fingerprint(&options);
        let reach = options.reach.as_ref().map(reach_fingerprint);
        let mut sessions = settled(&options.name);
        if let Some(shared) = sessions.get_mut(&options.name) {
            let agrees = reach.map_or(shared.any_reach, |reach| reach == shared.reach);
            if shared.options != wanted || !agrees {
                return Err(coded(
                    "ERR_UNDERNEATH_SESSION_CONFLICT",
                    format!(
                        "a session named {:?} is already open in this process with other options",
                        options.name
                    ),
                ));
            }
            shared.handles += 1;
            return Ok(Self {
                name: options.name,
                session: Mutex::new(Some(shared.session.clone())),
                subscribed: Mutex::default(),
                scope: None,
                own: None,
                onions: Arc::clone(&shared.onions),
                client_key: None,
                calls: Calls::default(),
            });
        }
        let hosts = options
            .hosts
            .iter()
            .flatten()
            .map(|host| Ok((host.name.as_str(), addresses_of(&host.addresses)?)))
            .collect::<napi::Result<Vec<_>>>()?;
        let listeners = Arc::new(Mutex::new(Listeners::default()));
        let lookup = lookup_of(&options.bridge_lookup, lookup)?;
        let session = Session::new(config(&options, lookup, Arc::clone(&listeners))?)
            .map_err(|e| failure(&e))?;
        // The session gets its names and client keys before it is in the
        // registry: a handle of the name opened in another worker meanwhile
        // must never find it without them.
        let given = client_keys
            .iter()
            .flatten()
            .try_for_each(|key| session.add_client_key(key.key().clone()))
            .and_then(|()| {
                hosts
                    .into_iter()
                    .try_for_each(|(name, addresses)| session.resolve(name, addresses))
            });
        if let Err(error) = given {
            let _ = session.close();
            return Err(failure(&error));
        }
        let onions = Onions::default();
        sessions.insert(
            options.name.clone(),
            Shared {
                session: session.clone(),
                options: wanted,
                reach: reach.unwrap_or_else(|| reach_fingerprint(&NativeReach::direct())),
                any_reach: reach.is_none(),
                listeners,
                onions: Arc::clone(&onions),
                handles: 1,
                closing: false,
            },
        );
        Ok(Self {
            name: options.name,
            session: Mutex::new(Some(session)),
            subscribed: Mutex::default(),
            scope: None,
            own: None,
            onions,
            client_key: None,
            calls: Calls::default(),
        })
    }

    /// Returns the core's session, or the failure for a closed handle.
    fn session(&self) -> napi::Result<Session> {
        lock(&self.session).clone().ok_or_else(closed)
    }

    /// Returns the core's handle for what this handle does: the session's
    /// own, or a scope's, with its rules and its observer.
    fn net(&self) -> napi::Result<Net> {
        let mut net = self.session()?.net();
        let Some(scope) = &self.scope else {
            return Ok(net);
        };
        if let Some(own) = &self.own {
            let own = Arc::clone(own);
            // The core tells the handle that started the client of the
            // session's own events too. Those of starting the client, such
            // as `Ready`, go to the scope whose call started it as well as
            // to the session, as the guide says; the others go to the
            // session alone.
            net = net.observed(move |event| {
                if for_scope(event) {
                    deliver(&own, event);
                }
            });
        }
        if let Some(isolation) = &scope.isolation {
            net = net.isolated(isolation);
        }
        if scope.fresh {
            net = net.fresh();
        }
        if let Some(key) = &self.client_key {
            net = net.with_client_key(key.clone());
        }
        match scope.family {
            Some(4) => net = net.with_ip_version(IpVersion::V4),
            Some(6) => net = net.with_ip_version(IpVersion::V6),
            _ => {}
        }
        for name in &scope.refuse {
            let exposure = exposure_named(name)
                .ok_or_else(|| invalid(format!("no exposure is named {name:?}")))?;
            net = net.refusing(exposure);
        }
        if scope.strict {
            net = net.strict();
        }
        if scope.no_hosts_file {
            net = net.without_hosts_file();
        }
        if let Some(ports) = &scope.exit_ports {
            net = net.exit_allowing(ports);
        }
        if scope.share_exit {
            net = net.sharing_exit();
        }
        if scope.keep_exit {
            net = net.keeping_exit();
        }
        Ok(net)
    }

    /// Opens a handle on the same session with `scope`'s rules added to
    /// this handle's: a scope refuses more, never less. `client_key`
    /// replaces this handle's client key.
    #[napi]
    pub fn derive(
        &self,
        scope: NativeScope,
        client_key: Option<&NativeClientKey>,
    ) -> napi::Result<NativeSession> {
        let session = self.session()?;
        let mut sessions = sessions();
        let shared = sessions
            .get_mut(&self.name)
            .filter(|shared| !shared.closing)
            .ok_or_else(closed)?;
        shared.handles += 1;
        let merged = match &self.scope {
            None => scope,
            Some(parent) => parent.with(scope),
        };
        Ok(Self {
            name: self.name.clone(),
            session: Mutex::new(Some(session)),
            subscribed: Mutex::default(),
            scope: Some(merged),
            own: Some(Arc::default()),
            onions: Arc::clone(&self.onions),
            client_key: client_key
                .map(|key| key.key().clone())
                .or_else(|| self.client_key.clone()),
            calls: Calls::default(),
        })
    }

    /// Calls `sink` with each event of the session until this handle
    /// closes.
    #[napi]
    pub fn subscribe(&self, sink: EventSink) -> napi::Result<()> {
        self.session()?;
        if let Some(own) = &self.own {
            let mut own = lock(own);
            let id = own.next;
            own.next += 1;
            own.sinks.push((id, sink));
            return Ok(());
        }
        let sessions = sessions();
        let shared = sessions.get(&self.name).ok_or_else(closed)?;
        let mut listeners = shared
            .listeners
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let id = listeners.next;
        listeners.next += 1;
        listeners.sinks.push((id, sink));
        lock(&self.subscribed).push(id);
        Ok(())
    }

    /// Whether the session has connected to the Tor network.
    #[napi(getter)]
    pub fn started(&self) -> bool {
        lock(&self.session)
            .as_ref()
            .is_some_and(Session::is_started)
    }

    /// Connects the session to the Tor network, if it has not.
    #[napi]
    pub async fn start(&self) -> napi::Result<()> {
        // A scope's start reports to its observer, and fails with the gate's
        // refusal if the scope refuses what starting exposes. The session's
        // own handle starts the same way: the core's blocking start fails
        // on a thread of the addon's runtime, its blocking pool included.
        self.net()?.start().await.map_err(|e| failure(&e))
    }

    /// Connects to `host` and `port`: through Tor, or directly where the
    /// gate admits it.
    #[napi]
    pub async fn connect(&self, host: String, port: u16) -> napi::Result<NativeStream> {
        let net = self.net()?;
        NativeStream::connect(&net, &host, port).await
    }

    /// Connects to `host` and `port` as `connect` does, but returns a
    /// stream through an exit relay before its connection is confirmed: it
    /// can be written at once, and its `connected` gives the outcome.
    #[napi]
    pub async fn connect_early(&self, host: String, port: u16) -> napi::Result<NativeStream> {
        let net = self.net()?;
        NativeStream::connect_early(&net, &host, port).await
    }

    /// Connects to the Unix socket or the named pipe at `path`.
    #[napi]
    pub async fn connect_path(&self, path: String) -> napi::Result<NativeStream> {
        let net = self.net()?;
        NativeStream::connect_path(&net, &path).await
    }

    /// Listens on `host` and `port`, a private address of this machine.
    #[napi]
    pub async fn listen(&self, host: String, port: u16) -> napi::Result<NativeListener> {
        let net = self.net()?;
        NativeListener::bind(&net, &host, port).await
    }

    /// Binds a datagram socket to `host` and `port`, a private address of
    /// this machine; `family` is 4 or 6.
    #[napi]
    pub async fn bind_udp(
        &self,
        host: String,
        port: u16,
        family: u32,
    ) -> napi::Result<NativeUdpSocket> {
        let net = self.net()?;
        NativeUdpSocket::bind(&net, &host, port, family).await
    }

    /// Binds a datagram socket to the local address the system reaches
    /// `host` and `port` from, a private destination the gate admits;
    /// `family` is 4 or 6.
    #[napi]
    pub async fn bind_udp_for(
        &self,
        host: String,
        port: u16,
        family: u32,
    ) -> napi::Result<NativeUdpSocket> {
        let net = self.net()?;
        NativeUdpSocket::bind_for(&net, &host, port, family).await
    }

    /// Listens on `key`'s onion address, at `port`.
    #[napi]
    pub async fn listen_onion(
        &self,
        key: &NativeOnionKey,
        port: u16,
        options: NativeOnionOptions,
    ) -> napi::Result<NativeListener> {
        let session = self.session()?;
        let net = self.net()?;
        // Given clients replace those the key came with, such as the
        // clients of the service folder it was read from: the address
        // admits exactly these. Without, it admits the key's own.
        let mut key = match &options.clients {
            Some(clients) => key.key().clone().without_clients().with_clients(
                clients
                    .iter()
                    .map(|client| public_key_of(client))
                    .collect::<napi::Result<Vec<_>>>()?,
            ),
            None => key.key().clone(),
        };
        let mut defences = Defences::new();
        if let (Some(rate), Some(burst)) = (options.introduction_rate, options.introduction_burst) {
            defences = defences.with_introduction_rate(rate, burst);
        }
        if let Some(points) = options.introduction_points {
            defences = defences.with_introduction_points(u8::try_from(points).unwrap_or(u8::MAX));
        }
        key = key.with_defences(defences);
        if let Some(count) = options.client_padding {
            key = key.with_client_padding(usize::try_from(count).unwrap_or(usize::MAX));
        }
        let client_padding = key.client_padding();
        let address = key.address().to_owned();
        let lease = {
            let mut onions = lock(&self.onions);
            // An address whose listeners are all bound, but which the core
            // no longer runs, as after it stopped, is launched afresh with
            // what this bind asks, as the core does.
            let running = onions
                .get(&address)
                .is_some_and(|onion| onion.binding > 0 || session.is_onion_listened(&address));
            if let Some(onion) = onions.get_mut(&address)
                && running
            {
                // The address runs, or is being bound, for another listener:
                // the core would join this one to it with the clients,
                // publication and defences it runs with, whatever this one
                // asks. Asking for others fails rather than change nothing.
                let wanted: HashSet<[u8; 32]> = key
                    .clients()
                    .iter()
                    .map(|client| client.to_bytes())
                    .collect();
                let running: HashSet<[u8; 32]> = session
                    .onion_clients(&address)
                    .unwrap_or_default()
                    .iter()
                    .map(|client| client.to_bytes())
                    .collect();
                if wanted != running
                    || onion.published == options.unpublished
                    || onion.defences != defences
                    || onion.client_padding != client_padding
                {
                    return Err(invalid(
                        "the onion address is listened on already with other clients, \
                         padding, publication or introduction settings: every server \
                         on one address must ask for the same",
                    ));
                }
                onion.listeners += 1;
                onion.binding += 1;
            } else {
                session.add_onion_key(key).map_err(|e| failure(&e))?;
                if options.unpublished
                    && let Err(error) = session.set_onion_published(&address, false)
                {
                    if !onions.contains_key(&address) {
                        session.remove_onion_key(&address);
                    }
                    return Err(failure(&error));
                }
                // Listeners of a stopped launch still hold their shares,
                // and give them back as they close.
                let held = onions.get(&address).map_or(0, |onion| onion.listeners);
                onions.insert(
                    address.clone(),
                    Onion {
                        listeners: held + 1,
                        binding: 1,
                        published: !options.unpublished,
                        defences,
                        client_padding,
                    },
                );
            }
            OnionLease::new(session, Arc::clone(&self.onions), address.clone())
        };
        let bound =
            NativeListener::bind_onion(&net, &address, port, options.circuit_addresses, lease)
                .await;
        if let Some(onion) = lock(&self.onions).get_mut(&address) {
            onion.binding -= 1;
        }
        bound
    }

    /// Replaces the clients the onion address `address` admits, while it
    /// keeps running.
    #[napi]
    pub fn set_onion_clients(&self, address: String, clients: Vec<Buffer>) -> napi::Result<()> {
        let clients = clients
            .iter()
            .map(|client| public_key_of(client))
            .collect::<napi::Result<Vec<_>>>()?;
        self.session()?
            .set_onion_clients(&address, clients)
            .map_err(|e| failure(&e))
    }

    /// Adds the key for an onion service that requires client
    /// authorization, replacing any for its service.
    #[napi]
    pub fn add_client_key(&self, key: &NativeClientKey) -> napi::Result<()> {
        self.session()?
            .add_client_key(key.key().clone())
            .map_err(|e| failure(&e))
    }

    /// Removes the key of the onion service `address`.
    #[napi]
    pub fn remove_client_key(&self, address: String) -> napi::Result<()> {
        self.session()?
            .remove_client_key(&address)
            .map_err(|e| failure(&e))
    }

    /// Listens on the Unix socket or the named pipe at `path`. `admit`,
    /// for a named pipe, names by their SIDs the accounts that may open it
    /// besides its owner and the system.
    #[napi]
    pub async fn listen_path(
        &self,
        path: String,
        admit: Option<Vec<String>>,
    ) -> napi::Result<NativeListener> {
        let net = self.net()?;
        NativeListener::bind_path(&net, &path, admit.unwrap_or_default())
    }

    /// Looks up `host`'s addresses: in the application's own names, or
    /// through Tor.
    #[napi]
    pub async fn lookup(&self, host: String) -> napi::Result<Vec<String>> {
        let net = self.net()?;
        let found = underneath::net::lookup_host(&net, (host.as_str(), 0))
            .await
            .map_err(|e| failure(&e))?;
        Ok(found.map(|address| address.ip().to_string()).collect())
    }

    /// Looks up the names of `address`: in the application's own names, or
    /// through Tor for an address Tor may look up.
    #[napi]
    pub async fn lookup_addr(&self, address: String) -> napi::Result<Vec<String>> {
        let net = self.net()?;
        let address: std::net::IpAddr = address
            .parse()
            .map_err(|_| invalid(format!("{address:?} is not an IP address")))?;
        let found = underneath::names::lookup_addr(&net, address)
            .await
            .map_err(|e| failure(&e))?;
        Ok(found.into_names())
    }

    /// Returns the onion key the session keeps under `label`, making and
    /// keeping a new one the first time.
    #[napi]
    pub async fn keep_onion_key(&self, label: String) -> napi::Result<NativeOnionKey> {
        let session = self.session()?;
        tokio::task::spawn_blocking(move || session.keep_onion_key(&label))
            .await
            .map_err(|_| closed())?
            .map(NativeOnionKey::of)
            .map_err(|e| failure(&e))
    }

    /// Wipes the onion key the session keeps under `label`, if any.
    #[napi]
    pub async fn wipe_onion_key(&self, label: String) -> napi::Result<()> {
        let session = self.session()?;
        tokio::task::spawn_blocking(move || session.wipe_onion_key(&label))
            .await
            .map_err(|_| closed())?
            .map_err(|e| failure(&e))
    }

    /// Gives `addresses` for `name` for the rest of the session, as a hosts
    /// file would.
    #[napi]
    pub fn set_host(&self, name: String, addresses: Vec<String>) -> napi::Result<()> {
        let addresses = addresses_of(&addresses)?;
        self.session()?
            .resolve(&name, addresses)
            .map_err(|e| failure(&e))
    }

    /// Forgets the addresses given for `name`, and returns whether any
    /// were given.
    #[napi]
    pub fn delete_host(&self, name: String) -> napi::Result<bool> {
        Ok(self.session()?.forget_name(&name))
    }

    /// Sets whether the onion address `address` is published.
    #[napi]
    pub fn set_onion_published(&self, address: String, published: bool) -> napi::Result<()> {
        self.session()?
            .set_onion_published(&address, published)
            .map_err(|e| failure(&e))?;
        let address = address.to_ascii_lowercase();
        if let Some(onion) = lock(&self.onions).get_mut(&address) {
            onion.published = published;
        }
        Ok(())
    }

    /// Puts the next connections on circuits apart from those before.
    #[napi]
    pub fn renew_circuits(&self) -> napi::Result<()> {
        self.session()?.renew_circuits();
        Ok(())
    }

    /// Puts the client to sleep while the application cannot use the
    /// network.
    #[napi]
    pub fn suspend(&self) -> napi::Result<()> {
        self.session()?.suspend();
        Ok(())
    }

    /// Wakes the client.
    #[napi]
    pub fn resume(&self) -> napi::Result<()> {
        self.session()?.resume();
        Ok(())
    }

    /// Tells the session the machine's network changed.
    #[napi]
    pub fn network_changed(&self) -> napi::Result<()> {
        self.session()?.network_changed();
        Ok(())
    }

    /// Has the client connect to its relays anew, ending the streams on
    /// the connections it replaces.
    #[napi]
    pub async fn reconnect(&self) -> napi::Result<()> {
        let session = self.session()?;
        session.reconnect().await.map_err(|e| failure(&e))
    }

    /// The way the session reaches the Tor network by, once it has started.
    #[napi(getter)]
    pub fn way(&self) -> Option<String> {
        let way = lock(&self.session).as_ref().and_then(Session::way)?;
        Some(way_name(way).to_owned())
    }

    /// How the session's connections fare now. Starts nothing.
    #[napi]
    pub fn metrics(&self) -> napi::Result<NativeMetrics> {
        Ok(metrics_of(&self.session()?.metrics()))
    }

    /// Changes how the session reaches the Tor network.
    // The change is in place before this returns, so that calls hold in the
    // order they are made in, and nothing after them goes by the old way.
    #[napi(ts_return_type = "Promise<void>")]
    pub fn set_reach<'env>(
        &self,
        env: &'env Env,
        reach: NativeReach,
    ) -> napi::Result<PromiseRaw<'env, ()>> {
        let session = self.session()?;
        let wanted = reach.reach()?;
        let mut change = Box::pin(async move { session.set_reach(wanted).await });
        // Held over the first look, so that two threads cannot leave the
        // registry with the way of one and the session with the other's.
        let mut sessions = sessions();
        // The core takes the new way up at the first look, or refuses it.
        let first = within_runtime_if_available(|| {
            change
                .as_mut()
                .poll(&mut Context::from_waker(Waker::noop()))
        });
        let refused = matches!(&first, Poll::Ready(Err(error))
            if underneath::Error::of(error).map(underneath::Error::kind)
                == Some(ErrorKind::InvalidConfig));
        if !refused && let Some(shared) = sessions.get_mut(&self.name) {
            shared.reach = reach_fingerprint(&reach);
        }
        drop(sessions);
        env.spawn_future(async move {
            match first {
                Poll::Ready(done) => done,
                Poll::Pending => change.await,
            }
            .map_err(|e| failure(&e))
        })
    }

    /// Returns the call `id`, which `end_call` ends.
    fn call(&self, id: u32) -> Call {
        let (end, ended) = oneshot::channel();
        lock(&self.calls).insert(id, end);
        Call {
            calls: Arc::clone(&self.calls),
            id,
            ended,
        }
    }

    /// Ends the trial of a bridge or the request for bridges `id`, which
    /// then fails with `ABORT_ERR`. Does nothing once it is done.
    #[napi]
    pub fn end_call(&self, id: u32) {
        if let Some(end) = lock(&self.calls).remove(&id) {
            let _ = end.send(());
        }
    }

    /// Tries the bridge of `line`, and returns how long it took to reach,
    /// in milliseconds.
    // The call is in the list before this returns, so an `end_call` that
    // follows at once finds it.
    #[napi(ts_return_type = "Promise<number>")]
    pub fn check_bridge<'env>(
        &self,
        env: &'env Env,
        line: String,
        id: u32,
    ) -> napi::Result<PromiseRaw<'env, f64>> {
        let session = self.session()?;
        let bridge = bridge_of(&line, "the bridge line")?;
        let call = self.call(id);
        env.spawn_future(call.run(async move {
            session
                .check_bridge(&bridge)
                .await
                .map(|took| took.as_secs_f64() * 1000.0)
                .map_err(|e| failure(&e))
        }))
    }

    /// Returns the lines of the bridges the Tor Project gives, in the order
    /// to try them.
    #[napi(ts_return_type = "Promise<string[]>")]
    pub fn fetch_bridges<'env>(
        &self,
        env: &'env Env,
        request: NativeBridgeRequest,
        id: u32,
    ) -> napi::Result<PromiseRaw<'env, Vec<String>>> {
        let session = self.session()?;
        let request = request.request()?;
        let call = self.call(id);
        env.spawn_future(call.run(async move {
            let bridges = session
                .fetch_bridges(&request)
                .await
                .map_err(|e| failure(&e))?;
            Ok(bridges
                .iter()
                .map(|bridge| bridge.line().to_owned())
                .collect())
        }))
    }

    /// Closes this handle. The last handle of a session closes it, sealing
    /// its state on a thread of its own.
    #[napi]
    pub async fn close(&self) -> napi::Result<()> {
        match self.release() {
            Some(session) => {
                let name = self.name.clone();
                tokio::task::spawn_blocking(move || {
                    let closed = session.close();
                    closed_down(&name);
                    closed
                })
                .await
                .map_err(|_| closed())?
                .map_err(|e| failure(&e))
            }
            None => Ok(()),
        }
    }

    /// Closes this handle at once, as the process exits.
    #[napi]
    pub fn close_sync(&self) -> napi::Result<()> {
        match self.release() {
            Some(session) => {
                let closed = session.close();
                closed_down(&self.name);
                closed.map_err(|e| failure(&e))
            }
            None => Ok(()),
        }
    }

    /// Lets go of this handle's share, and returns the session if it was
    /// the last handle on it. The session stays in the registry, closing,
    /// until the caller has closed it and calls `closed_down`.
    fn release(&self) -> Option<Session> {
        lock(&self.session).take()?;
        // A scope's own listeners hold JavaScript functions, which hold the
        // scope: let go of them, so a closed scope can be collected.
        if let Some(own) = &self.own {
            lock(own).sinks.clear();
        }
        let subscribed = std::mem::take(&mut *lock(&self.subscribed));
        let mut sessions = sessions();
        let shared = sessions.get_mut(&self.name)?;
        lock(&shared.listeners)
            .sinks
            .retain(|(id, _)| !subscribed.contains(id));
        shared.handles -= 1;
        if shared.handles > 0 {
            return None;
        }
        shared.closing = true;
        Some(shared.session.clone())
    }
}

impl Drop for NativeSession {
    /// A handle collected while open closes as if closed at exit, so a
    /// session is never left open with no handle on it.
    fn drop(&mut self) {
        if let Some(session) = self.release() {
            let name = self.name.clone();
            std::thread::spawn(move || {
                let _ = session.close();
                closed_down(&name);
            });
        }
    }
}

/// Deletes the state an application keeps, its kept onion keys included:
/// in `state_dir` if given, otherwise in the user's cache folder. Refused
/// while a session of that name is open in this process.
#[napi]
pub async fn purge(name: String, state_dir: Option<String>) -> napi::Result<()> {
    tokio::task::spawn_blocking(move || {
        let folded = name.to_ascii_lowercase();
        {
            // Waits for a session of the name that is closing to seal its
            // state, and for another purge of it. The name is then marked,
            // so no session of it opens until the state is deleted.
            let sessions = settled(&folded);
            if sessions.contains_key(&folded) {
                return Err(coded(
                    "ERR_UNDERNEATH_SESSION_OPEN",
                    format!("a session named {name:?} is open in this process: close it first"),
                ));
            }
            lock(&PURGING).insert(folded.clone());
        }
        let purged = match state_dir {
            Some(folder) => underneath::purge_in(folder, &name),
            None => underneath::purge(&name),
        };
        {
            // Under the registry's lock, which a waiter holds while it
            // looks, so no waiter misses the wake.
            let _sessions = sessions();
            lock(&PURGING).remove(&folded);
        }
        SETTLED.notify_all();
        purged.map_err(
            |e| match underneath::Error::of(&e).map(underneath::Error::kind) {
                // The core checks the name and the folder before anything else:
                // a refusal is of an argument.
                Some(underneath::ErrorKind::InvalidConfig) => invalid(e.to_string()),
                _ => failure(&e),
            },
        )
    })
    .await
    .map_err(|_| closed())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_scope_hears_the_start_of_the_client_it_started() {
        // `Ready` carries fields only the core can make; the matches name
        // it beside these.
        for event in [Event::Starting, Event::StateDiscarded, Event::StateNotKept] {
            assert!(session_wide(&event), "{event:?}");
            assert!(startup(&event), "{event:?}");
            assert!(for_scope(&event), "{event:?}");
        }
    }

    #[test]
    fn the_session_alone_hears_the_rest_of_its_own_events() {
        // The other events of the whole session carry fields that only the
        // core can make; `Online` stands for them.
        let event = Event::Online;
        assert!(session_wide(&event));
        assert!(!startup(&event));
        assert!(!for_scope(&event));
    }
}
