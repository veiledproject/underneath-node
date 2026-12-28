//! Failures, carried to JavaScript as errors whose `code` the TypeScript
//! layer turns into the error Node.js code expects.

use underneath::ErrorKind;
use underneath::gate::Exposure;

use crate::reach::{not_fetched_name, stage_name};

/// Separates a failure's code from its message.
///
/// napi-rs gives every error from an async call the same `code`, so the
/// code travels at the start of the message, before this character, and
/// the TypeScript layer splits it off. A refusal by the gate carries the
/// exposure after a colon, as in `ERR_UNDERNEATH_REFUSED:loopback`, a
/// bridge that failed its stage, and a request for bridges its reason.
const SEPARATOR: char = '\u{1f}';

/// A failure of a native call.
pub type Failure = napi::Error;

/// Returns a failure with `code` and `message`.
pub fn coded(code: &str, message: impl std::fmt::Display) -> Failure {
    napi::Error::new(
        napi::Status::GenericFailure,
        format!("{code}{SEPARATOR}{message}"),
    )
}

/// What the core's messages tell a Rust program to call, and what a program
/// for Node.js does instead.
const REMEDIES: [(&str, &str); 2] = [
    ("with Bridge::with_addr", "with bridgeAt()"),
    ("with Request::at", "as the request's address"),
];

/// Returns the failure for an error of the core or the system.
pub fn failure(error: &std::io::Error) -> Failure {
    let mut message = error.to_string();
    for (rust, node) in REMEDIES {
        message = message.replace(rust, node);
    }
    coded(&code_of(error), message)
}

/// Returns the failure of a stream that was open. One that ended because
/// the session changed its way to Tor is a connection that was reset, as
/// one whose circuit is lost: what was sent on it may have arrived, so
/// nothing may say that the call can be made again.
pub fn stream_failure(error: &std::io::Error) -> Failure {
    match underneath::Error::of(error).map(underneath::Error::kind) {
        Some(ErrorKind::WayChanged) => coded("ECONNRESET", error),
        _ => failure(error),
    }
}

/// Returns the failure for an argument the TypeScript layer passed on
/// without catching what is wrong with it.
pub fn invalid(message: impl Into<String>) -> Failure {
    coded("ERR_INVALID_ARG_VALUE", message.into())
}

/// Returns the failure for a call on a session that has been closed.
pub fn closed() -> Failure {
    coded("ERR_UNDERNEATH_CLOSED", "the session is closed")
}

/// Returns the code for an error: Node's own where the failure is one
/// Node.js knows, the package's own otherwise.
fn code_of(error: &std::io::Error) -> String {
    if let Some(error) = underneath::Error::of(error) {
        let code = match error.kind() {
            ErrorKind::Refused(exposure) => {
                return format!("ERR_UNDERNEATH_REFUSED:{}", exposure_name(exposure));
            }
            ErrorKind::Bridge(stage) => {
                return format!("ERR_UNDERNEATH_BRIDGE_FAILED:{}", stage_name(stage));
            }
            ErrorKind::NoBridges(why) => {
                return format!("ERR_UNDERNEATH_NO_BRIDGES:{}", not_fetched_name(why));
            }
            ErrorKind::WayChanged => "ERR_UNDERNEATH_WAY_CHANGED",
            ErrorKind::ConnectionRefused | ErrorKind::ExitRefused => "ECONNREFUSED",
            ErrorKind::TimedOut => "ETIMEDOUT",
            ErrorKind::NameNotFound => "ENOTFOUND",
            ErrorKind::LookupFailed => "EAI_AGAIN",
            ErrorKind::Reset | ErrorKind::Closed => "ECONNRESET",
            ErrorKind::NoPath => "EHOSTUNREACH",
            ErrorKind::LocalName => "ERR_UNDERNEATH_LOCAL_NAME",
            ErrorKind::InvalidAddress => "ERR_UNDERNEATH_INVALID_ADDRESS",
            ErrorKind::InvalidConfig => "ERR_UNDERNEATH_INVALID_CONFIG",
            ErrorKind::WorkingDir => "ERR_UNDERNEATH_WORKING_DIR",
            ErrorKind::TorUnreachable => "ERR_UNDERNEATH_TOR_UNREACHABLE",
            ErrorKind::Stopped => "ERR_UNDERNEATH_CLOSED",
            ErrorKind::Obsolete => "ERR_UNDERNEATH_OBSOLETE",
            ErrorKind::InvalidOnion => "ERR_UNDERNEATH_INVALID_ONION",
            ErrorKind::OnionNotFound => "ERR_UNDERNEATH_ONION_NOT_FOUND",
            ErrorKind::OnionNoAnswer => "ERR_UNDERNEATH_ONION_NO_ANSWER",
            ErrorKind::OnionNeedsKey => "ERR_UNDERNEATH_ONION_NEEDS_KEY",
            ErrorKind::OnionWrongKey => "ERR_UNDERNEATH_ONION_WRONG_KEY",
            ErrorKind::OnionKeyInUse => "ERR_UNDERNEATH_ONION_KEY_IN_USE",
            ErrorKind::NotPublished => "ERR_UNDERNEATH_NOT_PUBLISHED",
            ErrorKind::InvalidClients => "ERR_UNDERNEATH_INVALID_CLIENTS",
            _ => "ERR_UNDERNEATH_FAILED",
        };
        return code.to_owned();
    }
    use std::io::ErrorKind as Io;
    match error.kind() {
        Io::ConnectionRefused => "ECONNREFUSED",
        Io::ConnectionReset => "ECONNRESET",
        Io::ConnectionAborted => "ECONNABORTED",
        Io::NotFound => "ENOENT",
        Io::PermissionDenied => "EACCES",
        Io::AddrInUse => "EADDRINUSE",
        Io::AddrNotAvailable => "EADDRNOTAVAIL",
        Io::TimedOut => "ETIMEDOUT",
        Io::BrokenPipe => "EPIPE",
        Io::NotConnected => "ENOTCONN",
        Io::InvalidInput => "EINVAL",
        Io::Unsupported => "ERR_UNDERNEATH_UNSUPPORTED",
        Io::HostUnreachable => "EHOSTUNREACH",
        Io::NetworkUnreachable => "ENETUNREACH",
        Io::NetworkDown => "ENETDOWN",
        Io::AlreadyExists => "EEXIST",
        Io::NotADirectory => "ENOTDIR",
        Io::IsADirectory => "EISDIR",
        Io::DirectoryNotEmpty => "ENOTEMPTY",
        Io::ReadOnlyFilesystem => "EROFS",
        Io::StorageFull => "ENOSPC",
        Io::FileTooLarge => "EFBIG",
        Io::ResourceBusy => "EBUSY",
        Io::ExecutableFileBusy => "ETXTBSY",
        Io::CrossesDevices => "EXDEV",
        Io::TooManyLinks => "EMLINK",
        Io::Deadlock => "EDEADLK",
        Io::WouldBlock => "EAGAIN",
        Io::Interrupted => "EINTR",
        Io::QuotaExceeded => "EDQUOT",
        Io::OutOfMemory => "ENOMEM",
        _ => raw_code(error).unwrap_or("EIO"),
    }
    .to_owned()
}

/// Returns Node's code for a system error that Rust gives no kind of its
/// own, such as running out of file descriptors while accepting.
#[cfg(unix)]
fn raw_code(error: &std::io::Error) -> Option<&'static str> {
    // The same numbers on Linux and macOS.
    match error.raw_os_error()? {
        23 => Some("ENFILE"),
        24 => Some("EMFILE"),
        _ => None,
    }
}

#[cfg(not(unix))]
fn raw_code(_: &std::io::Error) -> Option<&'static str> {
    None
}

/// Returns the name an exposure has in JavaScript.
pub fn exposure_name(exposure: Exposure) -> &'static str {
    match exposure {
        Exposure::Loopback => "loopback",
        Exposure::LocalNetwork => "localNetwork",
        Exposure::UnixSocket => "unixSocket",
        Exposure::NamedPipe => "namedPipe",
        Exposure::Transport => "pluggableTransport",
        Exposure::Multipath => "multipath",
        _ => "other",
    }
}

/// Returns the exposure a JavaScript name stands for.
pub fn exposure_named(name: &str) -> Option<Exposure> {
    Exposure::ALL
        .iter()
        .copied()
        .find(|exposure| exposure_name(*exposure) == name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_exposure_has_a_name_of_its_own_that_leads_back_to_it() {
        for exposure in Exposure::ALL {
            let name = exposure_name(*exposure);
            assert_ne!(name, "other", "{exposure:?} has no name");
            assert_eq!(exposure_named(name), Some(*exposure));
        }
    }

    #[test]
    fn a_system_error_keeps_the_code_node_gives_it() {
        let refused = std::io::Error::from(std::io::ErrorKind::ConnectionRefused);
        assert_eq!(code_of(&refused), "ECONNREFUSED");
        let in_use = std::io::Error::from(std::io::ErrorKind::AddrInUse);
        assert_eq!(code_of(&in_use), "EADDRINUSE");
    }

    #[cfg(unix)]
    #[test]
    fn running_out_of_file_descriptors_keeps_its_code() {
        assert_eq!(code_of(&std::io::Error::from_raw_os_error(24)), "EMFILE");
        assert_eq!(code_of(&std::io::Error::from_raw_os_error(23)), "ENFILE");
    }
}
