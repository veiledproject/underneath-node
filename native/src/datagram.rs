//! Datagram sockets of the core, which the TypeScript layer's
//! `dgram.Socket` sends and receives through.
//!
//! Tor carries no datagrams, so the core's socket reaches only private
//! addresses, each admitted by the session's gate.

use std::net::SocketAddr;
use std::sync::{Arc, Mutex, PoisonError};

use napi::Env;
use napi::bindgen_prelude::{Buffer, Unknown};
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use tokio::sync::{RwLock, Semaphore};
use underneath::net::UdpSocket;
use underneath::{IpVersion, Net};

use crate::error::{coded, failure, invalid};
use crate::stream::NativeAddress;

/// The largest datagram one receive takes, which is larger than any UDP
/// datagram, so none is cut short.
const MOST_RECEIVED: usize = 65_536;

/// The most datagrams on their way to JavaScript at once. Receiving waits
/// while this many are, so a slow event loop leaves datagrams in the
/// system's buffer, which drops what does not fit, as it does for any UDP
/// socket, rather than in a queue of the addon's without a limit.
const MOST_DELIVERING: usize = 64;

/// A datagram received, with its sender.
#[napi(object)]
pub struct NativeDatagram {
    pub data: Buffer,
    pub address: String,
    /// `IPv4` or `IPv6`.
    pub family: String,
    pub port: u16,
}

/// Where a socket hands each datagram it receives, or an error it met
/// receiving. While it is referenced it keeps the event loop alive, as a
/// bound socket does in Node.js.
type DatagramSink =
    ThreadsafeFunction<NativeDatagram, Unknown<'static>, NativeDatagram, napi::Status, true, false>;

/// The socket, shared by the receiving task and each send. A disconnect
/// takes it out to put another in its place.
type Shared = Arc<RwLock<Option<UdpSocket>>>;

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Returns the failure for a call on a socket that has been closed.
fn not_running() -> napi::Error {
    coded("ERR_SOCKET_DGRAM_NOT_RUNNING", "Not running")
}

/// Returns the core's handle limited to the addresses of `family`, 4 or 6,
/// so a name the session knows gives an address of the socket's family.
fn of_family(net: &Net, family: u32) -> napi::Result<Net> {
    match family {
        4 => Ok(net.with_ip_version(IpVersion::V4)),
        6 => Ok(net.with_ip_version(IpVersion::V6)),
        other => Err(invalid(format!("no address family is numbered {other}"))),
    }
}

/// A datagram socket of the core.
#[napi]
pub struct NativeUdpSocket {
    net: Net,
    socket: Shared,
    /// Where the socket is bound, which a disconnect binds to again.
    local: SocketAddr,
    /// The peer of a connected socket.
    peer: Mutex<Option<SocketAddr>>,
    /// The TTL the application set, which a disconnect sets again.
    ttl: Mutex<Option<u32>>,
    sink: Mutex<Option<Arc<Mutex<DatagramSink>>>>,
    receiver: Mutex<Option<tokio::task::JoinHandle<()>>>,
    closed: Mutex<bool>,
}

impl NativeUdpSocket {
    /// Binds a socket to `host` and `port`, a private address of this
    /// machine of `family`.
    pub async fn bind(net: &Net, host: &str, port: u16, family: u32) -> napi::Result<Self> {
        let net = of_family(net, family)?;
        let socket = UdpSocket::bind(&net, (host, port))
            .await
            .map_err(|e| failure(&e))?;
        Self::of(net, socket)
    }

    /// Binds a socket to the local address the system reaches `host` and
    /// `port` from, a private destination the gate admits.
    pub async fn bind_for(net: &Net, host: &str, port: u16, family: u32) -> napi::Result<Self> {
        let net = of_family(net, family)?;
        let socket = underneath::local::udp_socket_for(&net, (host, port))
            .await
            .map_err(|e| failure(&e))?;
        Self::of(net, socket)
    }

    fn of(net: Net, socket: UdpSocket) -> napi::Result<Self> {
        let local = socket.local_addr().map_err(|e| failure(&e))?;
        Ok(Self {
            net,
            socket: Arc::new(RwLock::new(Some(socket))),
            local,
            peer: Mutex::new(None),
            ttl: Mutex::new(None),
            sink: Mutex::new(None),
            receiver: Mutex::new(None),
            closed: Mutex::new(false),
        })
    }

    /// Starts the task that hands each datagram to `sink`.
    fn receive(&self, sink: Arc<Mutex<DatagramSink>>) {
        let socket = Arc::clone(&self.socket);
        let task = napi::bindgen_prelude::spawn(async move {
            let socket = socket.read_owned().await;
            let Some(socket) = socket.as_ref() else {
                return;
            };
            let delivering = Arc::new(Semaphore::new(MOST_DELIVERING));
            let mut buffer = vec![0; MOST_RECEIVED];
            loop {
                let Ok(permit) = Arc::clone(&delivering).acquire_owned().await else {
                    return;
                };
                let received = socket.recv_from(&mut buffer).await;
                let failed = received.is_err();
                let received = received
                    .map(|(read, from)| {
                        let from = NativeAddress::from(from);
                        NativeDatagram {
                            data: buffer[..read].to_vec().into(),
                            address: from.address,
                            family: from.family,
                            port: from.port,
                        }
                    })
                    .map_err(|e| failure(&e));
                let status = lock(&sink).call_with_return_value(
                    received,
                    ThreadsafeFunctionCallMode::NonBlocking,
                    move |_, _| {
                        drop(permit);
                        Ok(())
                    },
                );
                // JavaScript takes no more, as when its environment is
                // closing.
                if status != napi::Status::Ok {
                    return;
                }
                if failed {
                    // An error such as a refusal that an earlier datagram
                    // met is passed on, and receiving goes on; a short
                    // pause keeps a lasting one from becoming a busy loop.
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                }
            }
        });
        *lock(&self.receiver) = Some(task);
    }

    /// Stops the receiving task and waits until it has let go of the
    /// socket.
    async fn stop_receiving(&self) {
        let task = lock(&self.receiver).take();
        if let Some(task) = task {
            task.abort();
            let _ = task.await;
        }
    }

    fn is_closed(&self) -> bool {
        *lock(&self.closed)
    }

    /// Binds a socket to the address again, with the TTL set before.
    async fn rebind(&self) -> napi::Result<UdpSocket> {
        let fresh = UdpSocket::bind(&self.net, self.local)
            .await
            .map_err(|e| failure(&e))?;
        if let Some(ttl) = *lock(&self.ttl) {
            fresh.set_ttl(ttl).map_err(|e| failure(&e))?;
        }
        Ok(fresh)
    }
}

impl Drop for NativeUdpSocket {
    /// A socket collected while open, as when its worker exits, stops
    /// receiving, so its task does not keep the port.
    fn drop(&mut self) {
        if let Some(task) = lock(&self.receiver).take() {
            task.abort();
        }
    }
}

#[napi]
impl NativeUdpSocket {
    /// Where the socket is bound.
    #[napi(getter)]
    pub fn address(&self) -> NativeAddress {
        self.local.into()
    }

    /// The peer of a connected socket.
    #[napi(getter)]
    pub fn peer(&self) -> Option<NativeAddress> {
        lock(&self.peer).map(Into::into)
    }

    /// Starts receiving: each datagram, or each error met receiving, goes
    /// to `sink`. Called once.
    #[napi]
    pub fn start(&self, sink: DatagramSink) {
        if lock(&self.sink).is_some() || self.is_closed() {
            return;
        }
        let sink = Arc::new(Mutex::new(sink));
        *lock(&self.sink) = Some(Arc::clone(&sink));
        self.receive(sink);
    }

    /// Sends `data` to `host` and `port`, or to the peer of a connected
    /// socket if both are absent. Returns the number of bytes sent.
    #[napi]
    pub async fn send(
        &self,
        data: Buffer,
        host: Option<String>,
        port: Option<u16>,
    ) -> napi::Result<u32> {
        let socket = self.socket.read().await;
        let socket = socket.as_ref().ok_or_else(not_running)?;
        let sent = match (host, port) {
            (Some(host), Some(port)) => socket.send_to(&data, (host.as_str(), port)).await,
            _ => socket.send(&data).await,
        }
        .map_err(|e| failure(&e))?;
        Ok(u32::try_from(sent).unwrap_or(u32::MAX))
    }

    /// Connects the socket to `host` and `port`, a private address the gate
    /// admits: it then sends to and receives from that address alone.
    #[napi]
    pub async fn connect(&self, host: String, port: u16) -> napi::Result<NativeAddress> {
        let socket = self.socket.read().await;
        let socket = socket.as_ref().ok_or_else(not_running)?;
        socket
            .connect((host.as_str(), port))
            .await
            .map_err(|e| failure(&e))?;
        let peer = socket.peer_addr().map_err(|e| failure(&e))?;
        *lock(&self.peer) = Some(peer);
        Ok(peer.into())
    }

    /// Disconnects the socket from its peer.
    ///
    /// The core has no call that undoes a connect, so the socket is closed
    /// and another is bound to the same address in its place, with the
    /// same TTL, receiving into the same sink. A UDP port is free again as
    /// soon as its socket closes.
    ///
    /// If the address cannot be bound again, the socket is closed, as
    /// `close` closes it, and the call fails: it has no socket left.
    #[napi]
    pub async fn disconnect(&self) -> napi::Result<()> {
        self.stop_receiving().await;
        {
            let mut socket = self.socket.write().await;
            if socket.take().is_none() {
                return Err(not_running());
            }
            *lock(&self.peer) = None;
            let rebound = self.rebind().await;
            if self.is_closed() {
                return Err(not_running());
            }
            match rebound {
                Ok(fresh) => *socket = Some(fresh),
                Err(error) => {
                    *lock(&self.closed) = true;
                    lock(&self.sink).take();
                    return Err(error);
                }
            }
        }
        let sink = lock(&self.sink).clone();
        if let Some(sink) = sink {
            self.receive(sink);
        }
        Ok(())
    }

    /// Sets the TTL of the datagrams the socket sends.
    #[napi]
    pub fn set_ttl(&self, ttl: u32) -> napi::Result<()> {
        let socket = self
            .socket
            .try_read()
            .map_err(|_| coded("EBUSY", "the socket is being bound again"))?;
        let socket = socket.as_ref().ok_or_else(not_running)?;
        socket.set_ttl(ttl).map_err(|e| failure(&e))?;
        *lock(&self.ttl) = Some(ttl);
        Ok(())
    }

    /// Closes the socket: stops receiving, and lets go of the event loop.
    #[napi]
    pub fn close(&self) {
        *lock(&self.closed) = true;
        if let Some(task) = lock(&self.receiver).take() {
            task.abort();
        }
        lock(&self.sink).take();
        if let Ok(mut socket) = self.socket.try_write() {
            socket.take();
        } else {
            // A send, or the receiving task as it stops, holds the socket:
            // drop it once they let go.
            let socket = Arc::clone(&self.socket);
            napi::bindgen_prelude::spawn(async move {
                socket.write().await.take();
            });
        }
    }

    /// Keeps the event loop alive while the socket is open.
    #[napi(js_name = "ref")]
    #[allow(
        deprecated,
        reason = "napi_ref_threadsafe_function is the call Node.js documents"
    )]
    pub fn refer(&self, env: Env) -> napi::Result<()> {
        if let Some(sink) = lock(&self.sink).as_ref() {
            lock(sink).refer(&env)?;
        }
        Ok(())
    }

    /// Lets the event loop end while the socket is open.
    #[napi]
    #[allow(
        deprecated,
        reason = "napi_unref_threadsafe_function is the call Node.js documents"
    )]
    pub fn unref(&self, env: Env) -> napi::Result<()> {
        if let Some(sink) = lock(&self.sink).as_ref() {
            lock(sink).unref(&env)?;
        }
        Ok(())
    }
}
