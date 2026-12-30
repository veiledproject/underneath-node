//! The addresses of the Tor network's relays, as the Tor Project's Onionoo
//! service lists them, for a proof through the live network.

use std::collections::HashSet;
use std::net::SocketAddr;
use std::process::Command;

/// The list of the relays seen in the last week, with the addresses of
/// their onion router ports.
const RELAYS: &str = "https://onionoo.torproject.org/details?type=relay&fields=or_addresses";

/// Fewer relays than this are not the whole list.
const FEWEST: usize = 1000;

/// The most of an answer that is read, in bytes.
const LONGEST_ANSWER: &str = "268435456";

/// Fetches the list with `curl`, outside what is proved, and adds `known`:
/// the relays that a client may reach before it has a list, some of which
/// may have left the network.
///
/// # Errors
///
/// Fails where the list cannot be fetched or is too short, and where
/// `known` is empty, since the client then has relays that are not known
/// here.
pub(crate) fn fetched(
    known: impl IntoIterator<Item = SocketAddr>,
) -> Result<HashSet<SocketAddr>, String> {
    let output = Command::new("curl")
        .args(["-sSf", "--max-time", "120", "--max-filesize"])
        .args([LONGEST_ANSWER, RELAYS])
        .output()
        .map_err(|error| format!("could not run curl, to fetch the Tor relays: {error}"))?;
    if !output.status.success() {
        return Err(format!(
            "fetching the Tor relays failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    let mut relays = listed(&String::from_utf8_lossy(&output.stdout));
    if relays.len() <= FEWEST {
        return Err(format!("only {} Tor relays are listed", relays.len()));
    }
    let known: Vec<_> = known.into_iter().collect();
    if known.is_empty() {
        return Err("no relay is known that a client reaches first".to_owned());
    }
    relays.extend(known);
    Ok(relays)
}

/// Returns the addresses in Onionoo's answer: every string in the lists
/// named `or_addresses`, such as `"192.0.2.1:9001"` or
/// `"[2001:db8::1]:443"`. Nothing else in it is taken for a relay's.
pub(crate) fn listed(answer: &str) -> HashSet<SocketAddr> {
    let mut found = HashSet::new();
    for after in answer.split("\"or_addresses\"").skip(1) {
        let after = after.trim_start().strip_prefix(':').map(str::trim_start);
        let Some(mut rest) = after.and_then(|after| after.strip_prefix('[')) else {
            continue;
        };
        // An IPv6 address has brackets within its quotes, so the list is
        // read by its strings.
        while let Some(item) = rest
            .trim_start_matches(|c: char| c == ',' || c.is_whitespace())
            .strip_prefix('"')
        {
            let Some((address, after)) = item.split_once('"') else {
                break;
            };
            found.extend(address.parse::<SocketAddr>());
            rest = after;
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_addresses_of_relays_are_read() {
        let found = listed(
            r#"{"version":"8.0","relays":[
{"or_addresses":["192.0.2.1:9001","[2001:db8::1]:443"]},
{"dir_address":"203.0.113.9:80","or_addresses" : [ "198.51.100.7:443",
 "a name:1" ],"contact":"203.0.113.8:80"},{"or_addresses":[]}
],"bridges":["203.0.113.7:80"]}"#,
        );
        let expected = ["192.0.2.1:9001", "[2001:db8::1]:443", "198.51.100.7:443"];
        let expected = expected.map(|address| address.parse().expect("an address"));
        assert_eq!(found, HashSet::from(expected));
        assert_eq!(listed(""), HashSet::new());
        assert_eq!(listed(r#""or_addresses":["192.0.2.1:9001"#), HashSet::new());
    }
}
