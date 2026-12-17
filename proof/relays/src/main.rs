//! Prints the bootstrap relays of Underneath's Tor client, one address a
//! line, for the proof's list of relays.

fn main() {
    for relay in underneath::gate::bootstrap_relays() {
        println!("{relay}");
    }
}
