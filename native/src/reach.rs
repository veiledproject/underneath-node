//! How a session reaches the Tor network: its ways, the requests for
//! bridges, and the application's own lookup of the names this takes.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, LazyLock, Mutex, PoisonError};

use napi::bindgen_prelude::Unknown;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use tokio::sync::oneshot;
use underneath::bridge::{Bridge, Lookup, NotFetched, Request, Stage};
use underneath::{Reach, Way};

use crate::error::invalid;

/// How a session may reach the Tor network, already checked by the
/// TypeScript layer. It has no `Debug`, since bridge lines are secrets.
#[napi(object)]
#[derive(Clone, Hash)]
pub struct NativeReach {
    /// `direct`, `bridges` or `automatic`.
    pub mode: String,
    /// The bridge lines: those to use, or those an automatic session
    /// prefers.
    pub bridges: Vec<String>,
    /// For `automatic`: whether it may use the relays without a bridge.
    pub relays: bool,
    /// For `automatic`: whether it may do what shows the network that the
    /// user reaches for Tor: use the relays, or ask for bridges openly.
    pub direct: bool,
    /// For `automatic`: whether it may ask the Tor Project for bridges.
    pub fetch: bool,
    /// For `automatic`: how it asks.
    pub request: Option<NativeBridgeRequest>,
}

/// A request to the Tor Project for bridges.
#[napi(object)]
#[derive(Clone, Hash)]
pub struct NativeBridgeRequest {
    /// The code of the country to ask for, in place of the one the request
    /// comes from.
    pub country: Option<String>,
    /// Asks for what the service gives where it has no advice.
    pub defaults: bool,
    /// The address and port of the service, which is then not looked up.
    pub address: Option<String>,
    /// The lines of the meek bridges to ask through.
    pub through: Vec<String>,
    /// Whether it may ask openly.
    pub direct: bool,
}

/// Returns the bridge of `line`, called `what` in an error: the line is a
/// secret, so no error holds it.
pub fn bridge_of(line: &str, what: impl std::fmt::Display) -> napi::Result<Bridge> {
    line.parse()
        .map_err(|why| invalid(format!("{what} cannot be used: {why}")))
}

fn bridges_of(lines: &[String], what: &str) -> napi::Result<Vec<Bridge>> {
    lines
        .iter()
        .enumerate()
        .map(|(index, line)| bridge_of(line, format_args!("{what} {index}")))
        .collect()
}

impl NativeReach {
    /// Returns the form the TypeScript layer gives `'direct'`.
    pub fn direct() -> Self {
        Self {
            mode: "direct".to_owned(),
            bridges: Vec::new(),
            relays: true,
            direct: true,
            fetch: true,
            request: None,
        }
    }

    /// Returns the core's form of it.
    pub fn reach(&self) -> napi::Result<Reach> {
        let bridges = bridges_of(&self.bridges, "bridge")?;
        Ok(match self.mode.as_str() {
            "direct" => Reach::direct(),
            "bridges" => Reach::bridges(bridges),
            "automatic" => {
                let request = match &self.request {
                    Some(request) => Some(request.request()?),
                    None => None,
                };
                automatic(bridges, self.relays, self.direct, self.fetch, request)
            }
            other => return Err(invalid(format!("reach cannot be {other:?}"))),
        })
    }
}

/// Returns an automatic session's `Reach`. Apart from the rest, since the
/// tests can link nothing that holds an error of Node.js.
fn automatic(
    prefer: Vec<Bridge>,
    relays: bool,
    direct: bool,
    fetch: bool,
    request: Option<Request>,
) -> Reach {
    let mut automatic = Reach::automatic().prefer(prefer);
    if !relays {
        automatic = automatic.without_relays();
    }
    if !direct {
        automatic = automatic.never_direct();
    }
    if !fetch {
        automatic = automatic.without_fetching();
    } else if let Some(request) = request {
        automatic = automatic.fetch_with(request);
    }
    automatic.into()
}

impl NativeBridgeRequest {
    /// Returns the core's form of it.
    pub fn request(&self) -> napi::Result<Request> {
        let mut request = Request::new();
        if let Some(country) = &self.country {
            request = request.country(country);
        }
        if self.defaults {
            request = request.defaults();
        }
        if let Some(address) = &self.address {
            request = request.at(socket_address(address)?);
        }
        for bridge in bridges_of(&self.through, "the bridge to ask through")? {
            request = request.by_meek(bridge);
        }
        if !self.direct {
            request = request.never_direct();
        }
        Ok(request)
    }
}

fn socket_address(text: &str) -> napi::Result<SocketAddr> {
    text.parse()
        .map_err(|_| invalid(format!("{text:?} is not an address and port")))
}

/// Returns the bridge line `line` with `address`, an address and port, in
/// place of its own.
#[napi]
pub fn bridge_at(line: String, address: String) -> napi::Result<String> {
    let address = socket_address(&address)?;
    let bridge = bridge_of(&line, "the bridge line")?
        .with_addr(address)
        .map_err(|why| invalid(format!("the bridge line cannot be used: {why}")))?;
    Ok(bridge.line().to_owned())
}

/// Returns the name a way has in JavaScript.
pub fn way_name(way: Way) -> &'static str {
    match way {
        Way::Relays => "relays",
        Way::Bridges => "bridges",
        Way::Kept => "kept",
        Way::Fetched => "fetched",
        _ => "other",
    }
}

/// Returns the name a stage of reaching a bridge has in JavaScript.
pub fn stage_name(stage: Stage) -> &'static str {
    match stage {
        Stage::Connection => "connection",
        Stage::Transport => "transport",
        Stage::Handshake => "handshake",
        Stage::Identity => "identity",
        _ => "other",
    }
}

/// Returns the name the reason for having no bridges has in JavaScript.
pub fn not_fetched_name(why: NotFetched) -> &'static str {
    match why {
        NotFetched::Unreachable => "unreachable",
        NotFetched::TooOften => "tooOften",
        NotFetched::Refused => "refused",
        NotFetched::NoneForCountry => "noneForCountry",
        NotFetched::CountryUnknown => "countryUnknown",
        _ => "other",
    }
}

/// A question for the application's own lookup: the name to look up, or,
/// without one, that the answer to the question of that number is not
/// waited for any more.
#[napi(object)]
pub struct NativeLookup {
    pub id: u32,
    pub name: Option<String>,
}

/// The application's lookup. It never keeps the event loop alive: the call
/// that waits for the Tor network does.
pub type LookupSink =
    ThreadsafeFunction<NativeLookup, Unknown<'static>, NativeLookup, napi::Status, false, true>;

/// What an application's lookup gave.
type Answer = std::io::Result<Vec<IpAddr>>;

/// The questions that wait for their answer, by number.
static ASKED: LazyLock<Mutex<HashMap<u32, oneshot::Sender<Answer>>>> =
    LazyLock::new(Mutex::default);

fn asked() -> std::sync::MutexGuard<'static, HashMap<u32, oneshot::Sender<Answer>>> {
    ASKED.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The number of the next question.
static NEXT: AtomicU32 = AtomicU32::new(0);

/// A question that waits for its answer. Dropped before it has one, as when
/// the core's time for it is up, it tells the application so.
struct Question {
    id: u32,
    sink: Arc<LookupSink>,
}

impl Drop for Question {
    fn drop(&mut self) {
        let waiting = asked().remove(&self.id).is_some();
        if waiting {
            self.sink.call(
                NativeLookup {
                    id: self.id,
                    name: None,
                },
                ThreadsafeFunctionCallMode::NonBlocking,
            );
        }
    }
}

/// Asks the application for the addresses of `name`.
async fn ask(sink: Arc<LookupSink>, name: String) -> Answer {
    let gone = || std::io::Error::other("the application's lookup can no longer be called");
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let (answer, answered) = oneshot::channel();
    asked().insert(id, answer);
    let question = Question { id, sink };
    let status = question.sink.call(
        NativeLookup {
            id,
            name: Some(name),
        },
        ThreadsafeFunctionCallMode::NonBlocking,
    );
    if status != napi::Status::Ok {
        return Err(gone());
    }
    answered.await.unwrap_or_else(|_| Err(gone()))
}

/// Gives the answer to a question of the application's lookup: the
/// addresses, or why there are none. Does nothing if it is not waited for.
#[napi]
pub fn answer_lookup(id: u32, addresses: Vec<String>, failure: Option<String>) {
    let Some(waiting) = asked().remove(&id) else {
        return;
    };
    let answer = match failure {
        Some(why) => Err(std::io::Error::other(why)),
        None => addresses
            .iter()
            .map(|address| {
                address.parse().map_err(|_| {
                    std::io::Error::other("the application's lookup gave what is no IP address")
                })
            })
            .collect(),
    };
    let _ = waiting.send(answer);
}

/// Returns who looks up the names that reaching Tor takes, by the name the
/// TypeScript layer gives it.
pub fn lookup_of(name: &str, sink: Option<LookupSink>) -> napi::Result<Lookup> {
    Ok(match (name, sink) {
        ("system", None) => Lookup::system(),
        ("refused", None) => Lookup::refused(),
        ("application", Some(sink)) => {
            let sink = Arc::new(sink);
            Lookup::by(move |name| ask(Arc::clone(&sink), name))
        }
        _ => return Err(invalid(format!("bridgeLookup cannot be {name:?}"))),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // `fetch` is not in the core's `Debug`: test/reach.test.ts shows that a
    // session with no relays and no fetching has no way.
    #[test]
    fn what_an_automatic_session_may_not_show_reaches_the_core() {
        let of =
            |relays, direct| format!("{:?}", automatic(Vec::new(), relays, direct, true, None));
        let core = |reach: underneath::Automatic| format!("{:?}", Reach::from(reach));
        let (all, bridged, hidden) = (of(true, true), of(false, true), of(true, false));
        assert_eq!(all, core(Reach::automatic()));
        assert_eq!(bridged, core(Reach::automatic().without_relays()));
        assert_eq!(hidden, core(Reach::automatic().never_direct()));
        // The three differ in what is printed, or this shows nothing.
        assert!(all != bridged && bridged != hidden && all != hidden);
    }
}
