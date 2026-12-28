//! Streams of the core, read and written by the TypeScript layer's
//! `Socket`.

use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::task::{Context, Poll, ready};

use napi::Env;
use napi::bindgen_prelude::{Buffer, PromiseRaw, Unknown};
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::sync::Notify;
use underneath::Net;
use underneath::net::tcp::{OwnedReadHalf, OwnedWriteHalf};

use crate::error::{failure, stream_failure};

/// The most one read returns.
const MOST_READ: usize = 64 * 1024;

/// What a stream of any kind is to this module.
pub trait Io: AsyncRead + AsyncWrite + Send + Unpin + 'static {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin + 'static> Io for T {}

/// The reading side of a stream.
type Reader = Box<dyn AsyncRead + Send + Unpin>;

/// The writing side of a stream.
type Writer = Box<dyn AsyncWrite + Send + Unpin>;

/// The writing side, shared with a write in progress.
type Writing = Arc<tokio::sync::Mutex<Option<Writer>>>;

/// The reading side of a TCP stream, which shares the stream with
/// `connect_beside`: it reads through a shared reference, as the core's
/// own read half does.
struct TcpReading(Arc<OwnedReadHalf>);

impl AsyncRead for TcpReading {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        let stream: &underneath::net::TcpStream = (*self.0).as_ref();
        loop {
            ready!(stream.poll_read_ready(cx))?;
            match stream.try_read(buf.initialize_unfilled()) {
                Ok(read) => {
                    buf.advance(read);
                    return Poll::Ready(Ok(()));
                }
                // Readiness can be stale; polling again registers the wake.
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {}
                Err(error) => return Poll::Ready(Err(error)),
            }
        }
    }
}

/// The writing side of a TCP stream. Dropped, it leaves the stream's
/// writing open, as the other kinds' writing sides do: only `shutdown`
/// ends it, and dropping the whole stream closes it.
struct TcpWriting(Option<OwnedWriteHalf>);

impl TcpWriting {
    fn half(&mut self) -> Pin<&mut OwnedWriteHalf> {
        Pin::new(self.0.as_mut().expect("held until dropped"))
    }
}

impl AsyncWrite for TcpWriting {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        self.half().poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        self.half().poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        self.half().poll_shutdown(cx)
    }
}

impl Drop for TcpWriting {
    fn drop(&mut self) {
        if let Some(half) = self.0.take() {
            half.forget();
        }
    }
}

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
    reading: Mutex<Option<Reader>>,
    /// The TCP stream, for `connect_beside` and `connected`, until the
    /// stream is destroyed.
    beside: Mutex<Option<Arc<OwnedReadHalf>>>,
    writing: Writing,
    /// Woken once for each chunk JavaScript asks for.
    wanted: Arc<Notify>,
    sink: Mutex<Option<Arc<Mutex<DataSink>>>>,
    reader: Mutex<Option<tokio::task::JoinHandle<()>>>,
    destroyed: Arc<Destroyed>,
    peer: Option<NativeAddress>,
    local: Option<NativeAddress>,
    /// The SID of the account of a named pipe's client.
    account: Option<String>,
}

impl NativeStream {
    pub fn new(stream: Box<dyn Io>, peer: Option<SocketAddr>, local: Option<SocketAddr>) -> Self {
        let (reading, writing) = tokio::io::split(stream);
        Self::of(Box::new(reading), Box::new(writing), None, peer, local)
    }

    /// Returns a TCP stream, which can open connections beside itself.
    pub fn tcp(stream: underneath::net::TcpStream) -> Self {
        let peer = stream.peer_addr().ok();
        let local = stream.local_addr().ok();
        let (reading, writing) = stream.into_split();
        let reading = Arc::new(reading);
        Self::of(
            Box::new(TcpReading(Arc::clone(&reading))),
            Box::new(TcpWriting(Some(writing))),
            Some(reading),
            peer,
            local,
        )
    }

    fn of(
        reading: Reader,
        writing: Writer,
        beside: Option<Arc<OwnedReadHalf>>,
        peer: Option<SocketAddr>,
        local: Option<SocketAddr>,
    ) -> Self {
        Self {
            reading: Mutex::new(Some(reading)),
            beside: Mutex::new(beside),
            writing: Arc::new(tokio::sync::Mutex::new(Some(writing))),
            wanted: Arc::new(Notify::new()),
            sink: Mutex::new(None),
            reader: Mutex::new(None),
            destroyed: Arc::default(),
            peer: peer.map(Into::into),
            local: local.map(Into::into),
            account: None,
        }
    }

    /// Returns the stream with the SID of its client's account.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn with_account(mut self, account: Option<String>) -> Self {
        self.account = account;
        self
    }

    pub async fn connect(net: &Net, host: &str, port: u16) -> napi::Result<Self> {
        let stream = underneath::net::TcpStream::connect(net, (host, port))
            .await
            .map_err(|e| failure(&e))?;
        Ok(Self::tcp(stream))
    }

    /// Connects as [`Self::connect`] does, but returns a stream through an
    /// exit relay before its connection is confirmed.
    pub async fn connect_early(net: &Net, host: &str, port: u16) -> napi::Result<Self> {
        let stream = underneath::net::TcpStream::connect_early(net, (host, port))
            .await
            .map_err(|e| failure(&e))?;
        Ok(Self::tcp(stream))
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
        // Every instance of a pipe is busy while its server makes the next
        // one, so a client that comes then waits and tries again, as
        // libuv's do for `node:net`, for as long as libuv waits.
        const ERROR_PIPE_BUSY: i32 = 231;
        let options = underneath::net::windows::named_pipe::ClientOptions::new();
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
        let pipe = loop {
            match options.open(net, path) {
                Err(error)
                    if error.raw_os_error() == Some(ERROR_PIPE_BUSY)
                        && tokio::time::Instant::now() < deadline =>
                {
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                }
                opened => break opened.map_err(|e| failure(&e))?,
            }
        };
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

    /// The SID of the account of a named pipe's client, on Windows.
    #[napi(getter)]
    pub fn account(&self) -> Option<String> {
        self.account.clone()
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
                    Err(error) if far_end_closed(&error) => {
                        sink.call(Ok(None), ThreadsafeFunctionCallMode::NonBlocking);
                        return;
                    }
                    Err(error) => {
                        sink.call(
                            Err(stream_failure(&error)),
                            ThreadsafeFunctionCallMode::NonBlocking,
                        );
                        return;
                    }
                }
            }
        });
        *lock(&self.reader) = Some(task);
    }

    /// Opens a connection to `address` at `port` through Tor, on the
    /// circuit this stream was opened on, so it leaves through the same
    /// exit relay. Destroying this stream while the connection is being
    /// made ends it with `EPIPE`.
    #[napi]
    pub async fn connect_beside(&self, address: String, port: u16) -> napi::Result<NativeStream> {
        let ip: std::net::IpAddr = address
            .parse()
            .map_err(|_| crate::error::invalid(format!("{address:?} is not an IP address")))?;
        let Some(stream) = lock(&self.beside).clone() else {
            return Err(match self.destroyed.is_set() {
                true => broken(),
                false => failure(&std::io::Error::new(
                    std::io::ErrorKind::Unsupported,
                    "a connection beside a stream that is not a TCP stream",
                )),
            });
        };
        // The connection being made holds this stream, so a destroy ends
        // it: otherwise the stream would stay open until it was made.
        let opened = tokio::select! {
            opened = (*stream).as_ref().connect_beside(SocketAddr::new(ip, port)) => {
                opened.map_err(|e| failure(&e))?
            }
            () = self.destroyed.wait() => return Err(broken()),
        };
        drop(stream);
        if self.destroyed.is_set() {
            return Err(broken());
        }
        Ok(Self::tcp(opened))
    }

    /// Waits until the connection is confirmed, and fails as making it did.
    /// Only a stream of the session's `connect_early` may not be yet.
    /// Destroying the stream ends the wait with `EPIPE`.
    #[napi]
    pub async fn connected(&self) -> napi::Result<()> {
        let Some(stream) = lock(&self.beside).clone() else {
            return match self.destroyed.is_set() {
                true => Err(broken()),
                // Not a TCP stream, so connected when it was made.
                false => Ok(()),
            };
        };
        tokio::select! {
            outcome = (*stream).as_ref().connected() => outcome.map_err(|e| failure(&e)),
            () = self.destroyed.wait() => Err(broken()),
        }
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
            let mut held = tokio::select! {
                held = writing.lock() => held,
                () = destroyed.wait() => return Err(broken()),
            };
            let Some(half) = held.as_mut() else {
                return Err(broken());
            };
            let written = tokio::select! {
                written = half.write_all(&data) => written.map_err(|e| stream_failure(&e)),
                () = destroyed.wait() => Err(broken()),
            };
            drop(held);
            let_go(&writing, &destroyed);
            written
        })
    }

    /// Ends the writing side once what was written has gone. Destroying
    /// the stream ends the wait.
    #[napi]
    pub async fn shutdown(&self) -> napi::Result<()> {
        let mut held = tokio::select! {
            held = self.writing.lock() => held,
            () = self.destroyed.wait() => return Ok(()),
        };
        let Some(half) = held.as_mut() else {
            return Ok(());
        };
        let shut = tokio::select! {
            shut = half.shutdown() => shut.map_err(|e| stream_failure(&e)),
            () = self.destroyed.wait() => Ok(()),
        };
        drop(held);
        let_go(&self.writing, &self.destroyed);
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
        lock(&self.beside).take();
        lock(&self.sink).take();
        self.destroyed.set();
        // Otherwise a write or a shutdown holds the side: woken above, it
        // drops it as it ends.
        let_go(&self.writing, &self.destroyed);
    }
}

/// Returns whether a failed read means that the far end closed the stream,
/// which is its end, as a TCP connection's whose peer closed it: Node.js
/// code expects `'end'`.
///
/// The core's `ErrorKind::Closed` does not say so: a stream whose circuit is
/// gone has it too, and may have lost data, so it must fail.
fn far_end_closed(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::UnexpectedEof
}

/// Drops the writing side if the stream is destroyed and no write or
/// shutdown holds it.
///
/// A destroy calls this after it sets the flag, and each write and
/// shutdown after it lets go of the side. Whichever comes second finds both
/// the flag set and the side free, so the side is dropped even when the
/// destroy came while a write held it: otherwise the connection would stay
/// open with no one to close it. The fence keeps the flag and the lock from
/// each being seen without the other.
fn let_go(writing: &Writing, destroyed: &Destroyed) {
    std::sync::atomic::fence(Ordering::SeqCst);
    if destroyed.is_set()
        && let Ok(mut writing) = writing.try_lock()
    {
        writing.take();
    }
}

impl Drop for NativeStream {
    /// A stream collected while open, as when its worker exits, ends as if
    /// destroyed, so its reading task does not keep the connection.
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_close_by_the_far_end_is_an_end() {
        use std::io::ErrorKind as Io;
        assert!(far_end_closed(&Io::UnexpectedEof.into()));
        // A circuit that is gone, as the reader, the relays and a write
        // tell of it.
        for lost in [Io::NotConnected, Io::ConnectionAborted, Io::BrokenPipe] {
            assert!(!far_end_closed(&lost.into()), "{lost:?}");
        }
        assert!(!far_end_closed(&Io::ConnectionReset.into()));
    }

    #[test]
    fn a_destroy_while_a_write_holds_the_writing_side_still_drops_it() {
        let (near, _far) = tokio::io::duplex(64);
        let writing: Writing = Arc::new(tokio::sync::Mutex::new(Some(Box::new(near))));
        let destroyed = Destroyed::default();
        // A write that has read the flag before the destroy, and still
        // holds the side.
        let held = writing.try_lock().unwrap();
        destroyed.set();
        let_go(&writing, &destroyed);
        assert!(held.is_some());
        // The write ends as `write` and `shutdown` end.
        drop(held);
        let_go(&writing, &destroyed);
        assert!(writing.try_lock().unwrap().is_none());
    }
}
