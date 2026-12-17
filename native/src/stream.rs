//! Streams of the core, read and written by the TypeScript layer's
//! `Socket`.

use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use napi::Env;
use napi::bindgen_prelude::{Buffer, PromiseRaw, Unknown};
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadHalf, WriteHalf};
use tokio::sync::Notify;
use underneath::Net;

use crate::error::failure;

/// The most one read returns.
const MOST_READ: usize = 64 * 1024;

/// What a stream of any kind is to this module.
pub trait Io: AsyncRead + AsyncWrite + Send + Unpin + 'static {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin + 'static> Io for T {}

/// The writing side, shared with a write in progress.
type Writing = Arc<tokio::sync::Mutex<Option<WriteHalf<Box<dyn Io>>>>>;

/// Whether the stream has been destroyed, which ends a write or a
/// shutdown in progress: one that waits for a peer that reads nothing
/// would otherwise keep the stream, and the process, alive.
#[derive(Default)]
struct Destroyed {
    set: AtomicBool,
    woken: Notify,
}

impl Destroyed {
    fn set(&self) {
        self.set.store(true, Ordering::SeqCst);
        self.woken.notify_waiters();
    }

    /// Returns whether the stream has been destroyed.
    fn is_set(&self) -> bool {
        self.set.load(Ordering::SeqCst)
    }

    /// Returns once the stream is destroyed.
    async fn wait(&self) {
        let woken = self.woken.notified();
        tokio::pin!(woken);
        // Registered before the flag is read, so a destroy in between
        // still wakes it.
        woken.as_mut().enable();
        if !self.set.load(Ordering::SeqCst) {
            woken.await;
        }
    }
}

/// The failure of a write to a stream that is closed.
fn broken() -> napi::Error {
    failure(&std::io::Error::from(std::io::ErrorKind::BrokenPipe))
}

/// An address and port, as `net.Socket` reports them.
#[napi(object)]
#[derive(Clone, Debug)]
pub struct NativeAddress {
    pub address: String,
    /// `IPv4` or `IPv6`.
    pub family: String,
    pub port: u16,
}

impl From<SocketAddr> for NativeAddress {
    fn from(address: SocketAddr) -> Self {
        Self {
            address: address.ip().to_string(),
            family: if address.is_ipv4() { "IPv4" } else { "IPv6" }.to_owned(),
            port: address.port(),
        }
    }
}

/// Where the reading side hands what it read: a chunk, `null` at the end,
/// or an error. While it is referenced it keeps the event loop alive, as
/// an open socket does in Node.js.
type DataSink =
    ThreadsafeFunction<Option<Buffer>, Unknown<'static>, Option<Buffer>, napi::Status, true, false>;

/// A stream of the core.
#[napi]
pub struct NativeStream {
    reading: Mutex<Option<ReadHalf<Box<dyn Io>>>>,
    writing: Writing,
    /// Woken once for each chunk JavaScript asks for.
    wanted: Arc<Notify>,
    sink: Mutex<Option<Arc<Mutex<DataSink>>>>,
    reader: Mutex<Option<tokio::task::JoinHandle<()>>>,
    destroyed: Arc<Destroyed>,
    peer: Option<NativeAddress>,
    local: Option<NativeAddress>,
}

impl NativeStream {
    pub fn new(stream: Box<dyn Io>, peer: Option<SocketAddr>, local: Option<SocketAddr>) -> Self {
        let (reading, writing) = tokio::io::split(stream);
        Self {
            reading: Mutex::new(Some(reading)),
            writing: Arc::new(tokio::sync::Mutex::new(Some(writing))),
            wanted: Arc::new(Notify::new()),
            sink: Mutex::new(None),
            reader: Mutex::new(None),
            destroyed: Arc::default(),
            peer: peer.map(Into::into),
            local: local.map(Into::into),
        }
    }

    pub async fn connect(net: &Net, host: &str, port: u16) -> napi::Result<Self> {
        let stream = underneath::net::TcpStream::connect(net, (host, port))
            .await
            .map_err(|e| failure(&e))?;
        let peer = stream.peer_addr().ok();
        let local = stream.local_addr().ok();
        Ok(Self::new(Box::new(stream), peer, local))
    }

    #[cfg(unix)]
    pub async fn connect_path(net: &Net, path: &str) -> napi::Result<Self> {
        let stream = match path.strip_prefix('\0') {
            Some(name) => {
                let address = crate::listener::abstract_address(name)?;
                underneath::net::UnixStream::connect_addr(net, &address).await
            }
            None => underneath::net::UnixStream::connect(net, path).await,
        }
        .map_err(|e| failure(&e))?;
        Ok(Self::new(Box::new(stream), None, None))
    }

    #[cfg(windows)]
    pub async fn connect_path(net: &Net, path: &str) -> napi::Result<Self> {
        let pipe = underneath::net::windows::named_pipe::ClientOptions::new()
            .open(net, path)
            .map_err(|e| failure(&e))?;
        Ok(Self::new(Box::new(pipe), None, None))
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[napi]
impl NativeStream {
    /// The far end's address, for a direct connection; `null` through Tor,
    /// where only the exit relay knows it.
    #[napi(getter)]
    pub fn peer(&self) -> Option<NativeAddress> {
        self.peer.clone()
    }

    /// This end's address, for a direct connection.
    #[napi(getter)]
    pub fn local(&self) -> Option<NativeAddress> {
        self.local.clone()
    }

    /// Starts reading: from now on each `want` makes one read, whose result
    /// goes to `sink`. Called once.
    #[napi]
    pub fn start(&self, sink: DataSink) {
        let Some(mut reading) = lock(&self.reading).take() else {
            return;
        };
        let sink = Arc::new(Mutex::new(sink));
        *lock(&self.sink) = Some(Arc::clone(&sink));
        let wanted = Arc::clone(&self.wanted);
        let task = napi::bindgen_prelude::spawn(async move {
            let mut buffer = vec![0; MOST_READ];
            loop {
                wanted.notified().await;
                let read = reading.read(&mut buffer).await;
                let sink = lock(&sink);
                match read {
                    Ok(0) => {
                        sink.call(Ok(None), ThreadsafeFunctionCallMode::NonBlocking);
                        return;
                    }
                    Ok(read) => {
                        let status = sink.call(
                            Ok(Some(buffer[..read].to_vec().into())),
                            ThreadsafeFunctionCallMode::NonBlocking,
                        );
                        // JavaScript takes no more, as when its environment
                        // is closing.
                        if status != napi::Status::Ok {
                            return;
                        }
                    }
                    // A stream through Tor that its far end closed, rather
                    // than reset, has ended, as a TCP connection whose
                    // peer closed it has: Node.js code expects `'end'`.
                    Err(error)
                        if underneath::Error::of(&error).map(underneath::Error::kind)
                            == Some(underneath::ErrorKind::Closed) =>
                    {
                        sink.call(Ok(None), ThreadsafeFunctionCallMode::NonBlocking);
                        return;
                    }
                    Err(error) => {
                        sink.call(
                            Err(failure(&error)),
                            ThreadsafeFunctionCallMode::NonBlocking,
                        );
                        return;
                    }
                }
            }
        });
        *lock(&self.reader) = Some(task);
    }

    /// Asks for one more chunk.
    #[napi]
    pub fn want(&self) {
        self.wanted.notify_one();
    }

    /// Writes all of `data`. Destroying the stream ends the write with
    /// `EPIPE`.
    #[napi(ts_return_type = "Promise<void>")]
    pub fn write<'env>(&self, env: &'env Env, data: Buffer) -> napi::Result<PromiseRaw<'env, ()>> {
        // Copied while the call runs on JavaScript's thread: once it returns,
        // the caller may change the Buffer's bytes while the write waits.
        let data = data.to_vec();
        let writing = Arc::clone(&self.writing);
        let destroyed = Arc::clone(&self.destroyed);
        env.spawn_future(async move {
            let mut writing = tokio::select! {
                writing = writing.lock() => writing,
                () = destroyed.wait() => return Err(broken()),
            };
            let Some(half) = writing.as_mut() else {
                return Err(broken());
            };
            let written = tokio::select! {
                written = half.write_all(&data) => written.map_err(|e| failure(&e)),
                () = destroyed.wait() => Err(broken()),
            };
            // A destroy while this write held the writing side could not take
            // it, so the write lets go of it: otherwise the connection stays
            // open with no one to close it.
            if destroyed.is_set() {
                writing.take();
            }
            written
        })
    }

    /// Ends the writing side once what was written has gone. Destroying
    /// the stream ends the wait.
    #[napi]
    pub async fn shutdown(&self) -> napi::Result<()> {
        let mut writing = tokio::select! {
            writing = self.writing.lock() => writing,
            () = self.destroyed.wait() => return Ok(()),
        };
        let Some(half) = writing.as_mut() else {
            return Ok(());
        };
        let shut = tokio::select! {
            shut = half.shutdown() => shut.map_err(|e| failure(&e)),
            () = self.destroyed.wait() => Ok(()),
        };
        // As in `write`: a destroy that came meanwhile could not take it.
        if self.destroyed.is_set() {
            writing.take();
        }
        shut
    }

    /// Ends the stream at once: stops reading, ends a write in progress,
    /// drops the writing side, and lets go of the event loop.
    #[napi]
    pub fn destroy(&self) {
        self.stop();
    }

    /// Keeps the event loop alive while the stream is open.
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

    /// Lets the event loop end while the stream is open.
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

impl NativeStream {
    fn stop(&self) {
        if let Some(task) = lock(&self.reader).take() {
            task.abort();
        }
        lock(&self.reading).take();
        lock(&self.sink).take();
        self.destroyed.set();
        if let Ok(mut writing) = self.writing.try_lock() {
            writing.take();
        }
        // Otherwise a write or a shutdown holds the side: woken above, it
        // drops it as it ends.
    }
}

impl Drop for NativeStream {
    /// A stream collected while open, as when its worker exits, ends as if
    /// destroyed, so its reading task does not keep the connection.
    fn drop(&mut self) {
        self.stop();
    }
}
