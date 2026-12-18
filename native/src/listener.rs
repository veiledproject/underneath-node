//! Listeners of the core, which the TypeScript layer's `Server` accepts
//! from.

use std::sync::{Arc, Mutex, PoisonError};

use napi::Env;
use napi::bindgen_prelude::Unknown;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use tokio::sync::{Notify, Semaphore};
use underneath::{Net, Session};

use crate::error::failure;
use crate::session::Onions;
use crate::stream::NativeStream;

/// Where a listener hands each stream it accepts, or an error it met
/// accepting. While it is referenced it keeps the event loop alive, as a
/// listening server does in Node.js.
type ConnectionSink =
    ThreadsafeFunction<NativeStream, Unknown<'static>, NativeStream, napi::Status, true, false>;

/// Where a listener says, once, that its onion address is published, or
/// what failed. Like the connection sink, it follows the listener's `ref`
/// and `unref`, so a wait for publication, which goes on while publishing
/// fails, keeps the event loop alive only while the listener is referenced.
type ReachedSink = ThreadsafeFunction<(), Unknown<'static>, (), napi::Status, true, false>;

/// The sink of a wait for publication, until it is told or the listener
/// stops.
type Reached = Arc<Mutex<Option<Arc<Mutex<ReachedSink>>>>>;

/// The most accepted streams on their way to JavaScript at once. Accepting
/// waits while this many are, so a slow event loop leaves clients in the
/// system's backlog, or the core's, rather than in a queue of the addon's.
const MOST_DELIVERING: usize = 64;

/// Where a listener listens, as `server.address()` reports it.
#[napi(object)]
#[derive(Clone, Debug)]
pub struct NativeListenerAddress {
    /// An address, an onion address, or a path.
    pub address: String,
    /// `IPv4`, `IPv6`, `onion`, or `path`.
    pub family: String,
    pub port: u16,
}

/// The socket file a Unix listener made, which closing removes: its full
/// path, taken as it was bound, and the identity of the file, so that a
/// file put in its place since is left alone.
#[cfg(unix)]
struct SocketFile {
    path: std::path::PathBuf,
    identity: Option<(u64, u64)>,
}

#[cfg(unix)]
impl SocketFile {
    fn identity(path: &std::path::Path) -> Option<(u64, u64)> {
        use std::os::unix::fs::{FileTypeExt as _, MetadataExt as _};
        let metadata = std::fs::symlink_metadata(path).ok()?;
        metadata
            .file_type()
            .is_socket()
            .then(|| (metadata.dev(), metadata.ino()))
    }

    /// Removes the file if it is still the socket this listener made.
    fn remove(&self) {
        if self.identity.is_some() && Self::identity(&self.path) == self.identity {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

enum Listening {
    Tcp(underneath::net::TcpListener),
    #[cfg(unix)]
    /// A listener on a path, with the file it made, or on an abstract name,
    /// which has none.
    Unix(underneath::net::UnixListener, Option<SocketFile>),
    /// A named pipe: the handle that makes its instances, its name, the
    /// accounts it admits, and its first instance until accepting starts.
    #[cfg(windows)]
    Pipe(
        Net,
        String,
        Vec<underneath::net::windows::named_pipe::Account>,
        Mutex<Option<underneath::net::windows::named_pipe::NamedPipeServer>>,
    ),
}

/// A listener's share of an onion address of its session. The last share
/// to go takes the address's key back from the session, so the session
/// does not keep the key of every address it ever listened on.
pub struct OnionLease {
    session: Session,
    onions: Onions,
    address: String,
}

impl OnionLease {
    /// Returns the share of a listener counted already in `onions`.
    pub fn new(session: Session, onions: Onions, address: String) -> Self {
        Self {
            session,
            onions,
            address,
        }
    }
}

impl Drop for OnionLease {
    fn drop(&mut self) {
        let mut onions = lock(&self.onions);
        let Some(onion) = onions.get_mut(&self.address) else {
            return;
        };
        onion.listeners -= 1;
        if onion.listeners == 0 {
            onions.remove(&self.address);
            self.session.remove_onion_key(&self.address);
        }
    }
}

/// A listener of the core.
#[napi]
pub struct NativeListener {
    /// What listens, until `close` lets go of it.
    listening: Mutex<Option<Arc<Listening>>>,
    address: NativeListenerAddress,
    sink: Mutex<Option<Arc<Mutex<ConnectionSink>>>>,
    acceptor: Mutex<Option<tokio::task::JoinHandle<()>>>,
    /// Woken when the listener closes, which ends a wait for reachability.
    closing: Arc<Notify>,
    /// The sink of the wait for reachability, while it waits.
    reached: Reached,
    /// The task of that wait, which `close` waits for, since it holds what
    /// listens while it runs.
    reaching: Mutex<Option<tokio::task::JoinHandle<()>>>,
    /// The share of the onion address, for a listener on one.
    lease: Mutex<Option<OnionLease>>,
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl NativeListener {
    fn new(listening: Listening, address: NativeListenerAddress) -> Self {
        Self {
            listening: Mutex::new(Some(Arc::new(listening))),
            address,
            sink: Mutex::new(None),
            acceptor: Mutex::new(None),
            closing: Arc::new(Notify::new()),
            reached: Arc::default(),
            reaching: Mutex::new(None),
            lease: Mutex::new(None),
        }
    }

    /// Listens on `host`'s onion address at `port`, reporting each client's
    /// circuit as its address if `circuit_addresses` is set. The listener
    /// holds `lease` until it closes; a failure lets go of it at once.
    pub async fn bind_onion(
        net: &Net,
        host: &str,
        port: u16,
        circuit_addresses: bool,
        lease: OnionLease,
    ) -> napi::Result<Self> {
        let listener = underneath::net::TcpListener::bind(net, (host, port))
            .await
            .map_err(|e| failure(&e))?;
        listener.set_circuit_addresses(circuit_addresses);
        let made = Self::of(listener)?;
        *lock(&made.lease) = Some(lease);
        Ok(made)
    }

    pub async fn bind(net: &Net, host: &str, port: u16) -> napi::Result<Self> {
        let listener = underneath::net::TcpListener::bind(net, (host, port))
            .await
            .map_err(|e| failure(&e))?;
        Self::of(listener)
    }

    /// Wraps a bound listener, with the address it listens on.
    fn of(listener: underneath::net::TcpListener) -> napi::Result<Self> {
        let address = match listener.onion_addr() {
            Ok(onion) => NativeListenerAddress {
                address: onion.host().to_owned(),
                family: "onion".to_owned(),
                port: onion.port(),
            },
            Err(_) => {
                let local = listener.local_addr().map_err(|e| failure(&e))?;
                let local = crate::stream::NativeAddress::from(local);
                NativeListenerAddress {
                    address: local.address,
                    family: local.family,
                    port: local.port,
                }
            }
        };
        Ok(Self::new(Listening::Tcp(listener), address))
    }

    #[cfg(unix)]
    pub fn bind_path(net: &Net, path: &str, admit: Vec<String>) -> napi::Result<Self> {
        if !admit.is_empty() {
            return Err(failure(&std::io::Error::new(
                std::io::ErrorKind::Unsupported,
                "admitting accounts is for named pipes, on Windows",
            )));
        }
        if let Some(name) = path.strip_prefix('\0') {
            let address = abstract_address(name)?;
            let listener =
                underneath::net::UnixListener::bind_addr(net, &address).map_err(|e| failure(&e))?;
            return Ok(Self::new(
                Listening::Unix(listener, None),
                path_address(path),
            ));
        }
        // Taken before binding, while the working folder is the one the
        // path is relative to, so that closing removes this file and no
        // other, wherever the process has moved since.
        let full = std::path::absolute(path).map_err(|e| failure(&e))?;
        let listener = underneath::net::UnixListener::bind(net, path).map_err(|e| failure(&e))?;
        let file = SocketFile {
            identity: SocketFile::identity(&full),
            path: full,
        };
        Ok(Self::new(
            Listening::Unix(listener, Some(file)),
            path_address(path),
        ))
    }

    #[cfg(windows)]
    pub fn bind_path(net: &Net, path: &str, admit: Vec<String>) -> napi::Result<Self> {
        use underneath::net::windows::named_pipe::{Account, ServerOptions};
        let accounts = admit
            .iter()
            .map(|sid| Account::parse(sid))
            .collect::<std::io::Result<Vec<_>>>()
            .map_err(|e| crate::error::invalid(e.to_string()))?;
        // The first instance is made here, so a pipe that cannot be made or
        // that the gate refuses fails the bind; accepting takes it over.
        let mut options = ServerOptions::new();
        options.first_pipe_instance(true);
        for account in &accounts {
            options.admit(account.clone());
        }
        let first = options.create(net, path).map_err(|e| failure(&e))?;
        Ok(Self::new(
            Listening::Pipe(
                net.clone(),
                path.to_owned(),
                accounts,
                Mutex::new(Some(first)),
            ),
            path_address(path),
        ))
    }
}

fn path_address(path: &str) -> NativeListenerAddress {
    NativeListenerAddress {
        address: path.to_owned(),
        family: "path".to_owned(),
        port: 0,
    }
}

/// Accepts one stream, or returns the error that kept it from coming.
async fn accept(listening: &Listening) -> std::io::Result<NativeStream> {
    match listening {
        Listening::Tcp(listener) => {
            let (stream, _) = listener.accept().await?;
            let peer = stream.peer_addr().ok();
            let local = stream.local_addr().ok();
            Ok(NativeStream::new(Box::new(stream), peer, local))
        }
        #[cfg(unix)]
        Listening::Unix(listener, _) => {
            let (stream, _) = listener.accept().await?;
            Ok(NativeStream::new(Box::new(stream), None, None))
        }
        #[cfg(windows)]
        Listening::Pipe(..) => unreachable!("pipes are accepted by accept_pipes"),
    }
}

/// Whether an error accepting is final: the core's listener on an onion
/// address accepts nothing more once the Tor client has ended.
fn is_final(error: &std::io::Error) -> bool {
    matches!(
        underneath::Error::of(error).map(underneath::Error::kind),
        Some(underneath::ErrorKind::Stopped)
    )
}

/// Hands `accepted` to `sink` once fewer than [`MOST_DELIVERING`] streams
/// are on their way. Returns `false` once JavaScript takes no more, as when
/// its environment is closing.
async fn deliver(
    sink: &Mutex<ConnectionSink>,
    delivering: &Arc<Semaphore>,
    accepted: napi::Result<NativeStream>,
) -> bool {
    let Ok(permit) = Arc::clone(delivering).acquire_owned().await else {
        return false;
    };
    let status = lock(sink).call_with_return_value(
        accepted,
        ThreadsafeFunctionCallMode::NonBlocking,
        move |_, _| {
            drop(permit);
            Ok(())
        },
    );
    status == napi::Status::Ok
}

/// Returns whether connecting a pipe's instance failed for its client
/// alone: one of an account the pipe does not admit, or one that closed
/// its end first (`ERROR_NO_DATA`).
#[cfg(windows)]
fn client_gone(error: &std::io::Error) -> bool {
    const ERROR_NO_DATA: i32 = 232;
    error.kind() == std::io::ErrorKind::PermissionDenied
        || error.raw_os_error() == Some(ERROR_NO_DATA)
}

/// Accepts clients of a named pipe: each instance waits for one client,
/// and the next instance is made before the connected one is handed on.
#[cfg(windows)]
async fn accept_pipes(
    net: Net,
    path: String,
    accounts: Vec<underneath::net::windows::named_pipe::Account>,
    mut server: underneath::net::windows::named_pipe::NamedPipeServer,
    sink: Arc<Mutex<ConnectionSink>>,
) {
    use underneath::net::windows::named_pipe::ServerOptions;
    let delivering = Arc::new(Semaphore::new(MOST_DELIVERING));
    let mut options = ServerOptions::new();
    options.first_pipe_instance(false);
    // Every instance admits the same accounts as the first.
    for account in accounts {
        options.admit(account);
    }
    loop {
        if let Err(error) = server.connect().await {
            // A client the pipe does not admit, which the core has already
            // disconnected, or one that left before it was connected, ends
            // only its own connection: the next instance takes the next
            // client. Any other failure is passed on, and the next instance
            // waits a moment, as a TCP listener does after an error.
            let gone = client_gone(&error);
            if !gone && !deliver(&sink, &delivering, Err(failure(&error))).await {
                return;
            }
            match options.create(&net, &path) {
                Ok(next) => server = next,
                Err(error) => {
                    deliver(&sink, &delivering, Err(failure(&error))).await;
                    return;
                }
            }
            if !gone {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
            continue;
        }
        // Read now, while the client is connected; the core disconnects a
        // client whose account the pipe does not admit before this.
        let account = server
            .client_account()
            .ok()
            .map(|account| account.sid().to_owned());
        match options.create(&net, &path) {
            Ok(next) => {
                let connected = std::mem::replace(&mut server, next);
                let stream =
                    NativeStream::new(Box::new(connected), None, None).with_account(account);
                if !deliver(&sink, &delivering, Ok(stream)).await {
                    return;
                }
            }
            Err(error) => {
                // No instance is left to take the next client, so accepting
                // ends; the client already connected is still handed on.
                let stream = NativeStream::new(Box::new(server), None, None).with_account(account);
                if deliver(&sink, &delivering, Ok(stream)).await {
                    deliver(&sink, &delivering, Err(failure(&error))).await;
                }
                return;
            }
        }
    }
}

#[napi]
impl NativeListener {
    /// Where the listener listens.
    #[napi(getter)]
    pub fn address(&self) -> NativeListenerAddress {
        self.address.clone()
    }

    /// Starts accepting: each stream, or each error met accepting, goes to
    /// `sink`. Called once.
    #[napi]
    pub fn start(&self, sink: ConnectionSink) {
        if lock(&self.acceptor).is_some() {
            return;
        }
        let Some(listening) = lock(&self.listening).clone() else {
            return;
        };
        let sink = Arc::new(Mutex::new(sink));
        *lock(&self.sink) = Some(Arc::clone(&sink));
        #[cfg(windows)]
        if let Listening::Pipe(net, path, accounts, first) = listening.as_ref() {
            let Some(first) = lock(first).take() else {
                return;
            };
            let task = napi::bindgen_prelude::spawn(accept_pipes(
                net.clone(),
                path.clone(),
                accounts.clone(),
                first,
                sink,
            ));
            *lock(&self.acceptor) = Some(task);
            return;
        }
        let task = napi::bindgen_prelude::spawn(async move {
            let delivering = Arc::new(Semaphore::new(MOST_DELIVERING));
            loop {
                let accepted = accept(&listening).await;
                let last = accepted.as_ref().err().is_some_and(is_final);
                let failed = accepted.is_err();
                if !deliver(&sink, &delivering, accepted.map_err(|e| failure(&e))).await || last {
                    return;
                }
                if failed {
                    // An error accepting one client, such as too many open
                    // files, is passed on; a short pause keeps it from
                    // becoming a busy loop while it lasts.
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                }
            }
        });
        *lock(&self.acceptor) = Some(task);
    }

    /// Tells `sink`, once, when the onion address is published on the Tor
    /// network, or what failed; at once for any other listener, and
    /// nothing once the listener closes.
    ///
    /// A failure to publish is not the end, since the Tor client keeps
    /// trying: the core reports it at once each time it is asked, so this
    /// waits a moment between asking. The sink follows the listener's
    /// `ref` and `unref`.
    #[napi]
    pub fn reachable(&self, sink: ReachedSink) {
        let sink = Arc::new(Mutex::new(sink));
        let Some(listening) = lock(&self.listening).clone() else {
            return;
        };
        let onion = self.address.family == "onion";
        let Listening::Tcp(_) = listening.as_ref() else {
            lock(&sink).call(Ok(()), ThreadsafeFunctionCallMode::NonBlocking);
            return;
        };
        if !onion {
            lock(&sink).call(Ok(()), ThreadsafeFunctionCallMode::NonBlocking);
            return;
        }
        *lock(&self.reached) = Some(Arc::clone(&sink));
        let reached = Arc::clone(&self.reached);
        let closing = Arc::clone(&self.closing);
        let task = napi::bindgen_prelude::spawn(async move {
            let closed = closing.notified();
            tokio::pin!(closed);
            // Registered before the slot is looked at, so a close in
            // between still ends the wait: `stop` empties the slot, then
            // wakes the waiters.
            closed.as_mut().enable();
            if lock(&reached).is_none() {
                return;
            }
            let Listening::Tcp(listener) = listening.as_ref() else {
                return;
            };
            let outcome = loop {
                let attempt = tokio::select! {
                    attempt = listener.reachable() => attempt,
                    () = closed.as_mut() => return,
                };
                match attempt {
                    Err(error)
                        if underneath::Error::of(&error).map(underneath::Error::kind)
                            == Some(underneath::ErrorKind::NotPublished) =>
                    {
                        tokio::select! {
                            () = tokio::time::sleep(std::time::Duration::from_secs(1)) => {}
                            () = closed.as_mut() => return,
                        }
                    }
                    attempt => break attempt.map_err(|e| failure(&e)),
                }
            };
            // The listener held `listening` only while it waited.
            drop(listening);
            if let Some(sink) = lock(&reached).take() {
                lock(&sink).call(outcome, ThreadsafeFunctionCallMode::NonBlocking);
            }
        });
        *lock(&self.reaching) = Some(task);
    }

    /// Stops listening, and resolves once what listened is closed, so the
    /// port is free when the server says it is closed. A Unix socket's
    /// file is removed, as Node.js does, if it is still the one the
    /// listener made.
    #[napi]
    pub async fn close(&self) {
        if let Some(task) = self.stop() {
            // The task held what listens until it ended: aborting it only
            // asks it to end.
            let _ = task.await;
        }
        // So does a wait for reachability, which `stop` woke.
        let reaching = lock(&self.reaching).take();
        if let Some(task) = reaching {
            let _ = task.await;
        }
    }

    /// Keeps the event loop alive while the listener listens.
    #[napi(js_name = "ref")]
    #[allow(
        deprecated,
        reason = "napi_ref_threadsafe_function is the call Node.js documents"
    )]
    pub fn refer(&self, env: Env) -> napi::Result<()> {
        if let Some(sink) = lock(&self.sink).as_ref() {
            lock(sink).refer(&env)?;
        }
        if let Some(sink) = lock(&self.reached).as_ref() {
            lock(sink).refer(&env)?;
        }
        Ok(())
    }

    /// Lets the event loop end while the listener listens.
    #[napi]
    #[allow(
        deprecated,
        reason = "napi_unref_threadsafe_function is the call Node.js documents"
    )]
    pub fn unref(&self, env: Env) -> napi::Result<()> {
        if let Some(sink) = lock(&self.sink).as_ref() {
            lock(sink).unref(&env)?;
        }
        if let Some(sink) = lock(&self.reached).as_ref() {
            lock(sink).unref(&env)?;
        }
        Ok(())
    }
}

impl NativeListener {
    /// Stops accepting, ends a wait for reachability, and lets go of what
    /// listens and of the onion address. Returns the accepting task, which
    /// is asked to end, so that a caller can wait for it.
    fn stop(&self) -> Option<tokio::task::JoinHandle<()>> {
        let task = lock(&self.acceptor).take();
        if let Some(task) = &task {
            task.abort();
        }
        lock(&self.sink).take();
        lock(&self.reached).take();
        self.closing.notify_waiters();
        lock(&self.lease).take();
        let Some(listening) = lock(&self.listening).take() else {
            return task;
        };
        #[cfg(unix)]
        if let Listening::Unix(_, Some(file)) = listening.as_ref() {
            file.remove();
        }
        drop(listening);
        task
    }
}

impl Drop for NativeListener {
    /// A listener collected while open, as when its worker exits, stops
    /// as if closed, so its task does not keep the port.
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::Onion;

    #[test]
    fn the_last_share_of_an_address_takes_its_key_back() {
        let folder = std::env::temp_dir().join(format!("underneath-lease-{}", std::process::id()));
        let session = Session::new(
            underneath::Config::new("lease-test")
                .keep(underneath::Keep::Nothing)
                .working_folder(&folder),
        )
        .unwrap();
        let key = underneath::onion::OnionKey::generate().unwrap();
        let address = key.address().to_owned();
        session.add_onion_key(key).unwrap();
        let onions = Onions::default();
        lock(&onions).insert(
            address.clone(),
            Onion {
                listeners: 2,
                binding: 0,
                published: true,
                defences: underneath::onion::Defences::new(),
                client_padding: None,
            },
        );
        let first = OnionLease::new(session.clone(), Arc::clone(&onions), address.clone());
        let second = OnionLease::new(session.clone(), Arc::clone(&onions), address.clone());
        drop(first);
        assert!(session.onion_clients(&address).is_some());
        drop(second);
        assert!(session.onion_clients(&address).is_none());
        assert!(lock(&onions).is_empty());
        let _ = session.close();
        let _ = std::fs::remove_dir_all(folder);
    }
}

/// Returns the abstract Unix socket address `name`, as `node:net` names one
/// with a path that starts with a NUL byte: on Linux and Android only.
#[cfg(unix)]
pub fn abstract_address(name: &str) -> napi::Result<underneath::net::unix::SocketAddr> {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        #[cfg(target_os = "android")]
        use std::os::android::net::SocketAddrExt as _;
        #[cfg(target_os = "linux")]
        use std::os::linux::net::SocketAddrExt as _;
        let address = std::os::unix::net::SocketAddr::from_abstract_name(name.as_bytes())
            .map_err(|e| failure(&e))?;
        Ok(address.into())
    }
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    {
        let _ = name;
        Err(failure(&std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "abstract Unix socket names exist on Linux and Android only",
        )))
    }
}
