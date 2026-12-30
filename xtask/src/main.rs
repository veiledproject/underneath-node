//! What looks at the package and its addon from outside.
//!
//! ```text
//! cargo run --manifest-path xtask/Cargo.toml -- crates [--print]
//! cargo run --manifest-path xtask/Cargo.toml -- proof [--known FILE] [NAME]
//! ```
//!
//! Both run from the repository's root. `crates` holds `native/deny.toml` to
//! the crates that the addon may never have. `proof` runs the scenarios of
//! `proof/scenarios.json` under `strace`, in the proof's container.

#[path = "source/json.rs"]
#[expect(dead_code, reason = "not all of it is used here")]
mod json;
#[expect(dead_code, reason = "not all of it is used here")]
mod source {
    pub(crate) mod crates;
    pub(crate) mod files;
    pub(crate) mod toml;
}
#[expect(dead_code, reason = "not all of it is used here")]
mod traces {
    pub(crate) mod record;
    pub(crate) mod relays;
    pub(crate) mod rules;
    pub(crate) mod run;
    pub(crate) mod scenarios;
}

use source::crates;

/// Where the addon differs from the shared list of crates.
const CRATES: crates::Rules = crates::Rules {
    list: "xtask/src/main.rs",
    besides: &[],
    below: &[],
    loosened: &[crates::Loosened {
        setting: "graph.exclude",
        what: &["underneath"],
        why: "Underneath answers for the crates it brings in, in its own checks",
    }],
    also: &[],
    features: &[],
};

fn main() -> Result<(), String> {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let given: Vec<&str> = arguments.iter().map(String::as_str).collect();
    match given.as_slice() {
        ["crates"] => {
            let wrong = crates::check(&CRATES, &read("native/deny.toml")?);
            if wrong.is_empty() {
                println!("native/deny.toml bans every crate of the list");
                return Ok(());
            }
            Err(wrong.join("\n"))
        }
        ["crates", "--print"] => {
            print!("{}", crates::print(&CRATES, &read("native/deny.toml")?));
            Ok(())
        }
        ["proof", ..] => {
            let rules = json::parse(read("proof/scenarios.json")?.as_bytes())
                .map_err(|error| format!("proof/scenarios.json: {error}"))?;
            traces::scenarios::command(&rules, &arguments[1..])
        }
        _ => Err(format!(
            "usage: crates [--print], or proof {}",
            traces::scenarios::USAGE
        )),
    }
}

fn read(file: &str) -> Result<String, String> {
    std::fs::read_to_string(file).map_err(|error| format!("{file}: {error}"))
}
