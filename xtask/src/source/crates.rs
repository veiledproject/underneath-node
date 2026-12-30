//! Holds the list of crates that no build may contain, and the settings of
//! `cargo deny` that enforce it.
//!
//! A crate that opens connections or resolves names by itself goes around the
//! checks of the project's own source. `cargo deny check` refuses it by the list
//! in `deny.toml`, which could lose an entry without a test noticing. So the list
//! is held here a second time. A project may ban more, and what it does not ban,
//! or allows below some crates, stands in its rules with the reason.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;

use super::files::without_reason;
use super::toml::{self, Table, Value};

/// Where a project differs from the shared list. Empty is the strictest.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Rules {
    /// The file that holds these rules, for the messages.
    pub(crate) list: &'static str,
    /// Crates of the list that it does not ban.
    pub(crate) besides: &'static [Besides],
    /// Crates that it allows below others.
    pub(crate) below: &'static [Below],
    /// Settings that it loosens or adds, as `table.key`.
    pub(crate) loosened: &'static [Loosened],
    /// Crates that it bans besides the list.
    pub(crate) also: &'static [Besides],
    /// Features that it bans besides the list, by crate.
    pub(crate) features: &'static [(&'static str, &'static [&'static str])],
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Besides {
    pub(crate) name: &'static str,
    pub(crate) why: &'static str,
}

/// A crate that only `by` may take, which `deny.toml` calls its `wrappers`.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Below {
    pub(crate) name: &'static str,
    pub(crate) by: &'static [&'static str],
    pub(crate) why: &'static str,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Loosened {
    pub(crate) setting: &'static str,
    /// What it is set to: a word such as `warn`, or for a list each entry, by its
    /// crate, address or advisory and whatever says how far it goes, such as
    /// `a, depth = 1`. Of `sources.allow-org` the host and the name, such as
    /// `github/a`. Nothing for `true`, `false` and a setting that is missing.
    pub(crate) what: &'static [&'static str],
    pub(crate) why: &'static str,
}

/// The crates, by what is wrong with them.
const BANNED: &[(&str, &[&str])] = &[
    (
        "connects and resolves by itself",
        &[
            "reqwest",
            "ureq",
            "isahc",
            "curl",
            "curl-sys",
            "attohttpc",
            "surf",
            "minreq",
            "hyper",
            "hyper-util",
            "hyper-rustls",
            "hyper-tls",
            "tower-http",
            "tonic",
            "quinn",
            "tungstenite",
            "tokio-tungstenite",
            "tokio-socks",
            "socks",
        ],
    ),
    (
        "resolves names",
        &[
            "hickory-resolver",
            "hickory-proto",
            "hickory-client",
            "trust-dns-resolver",
            "trust-dns-proto",
            "trust-dns-client",
            "c-ares",
            "c-ares-sys",
            "dns-lookup",
        ],
    ),
    (
        "has sockets or programs of its own, outside the ban on direct calls",
        &[
            "async-std",
            "smol",
            "async-io",
            "async-net",
            "async-process",
            "nix",
        ],
    ),
    (
        "is or uses a system's TLS, which can fetch certificates and revocation data",
        &[
            "native-tls",
            "tokio-native-tls",
            "async-native-tls",
            "openssl",
            "openssl-sys",
            "schannel",
            "security-framework",
            "rustls-platform-verifier",
            "rustls-native-certs",
        ],
    ),
    (
        "reads who the user is, or what the machine and its networks are",
        &[
            "whoami",
            "hostname",
            "gethostname",
            "os_info",
            "sys-info",
            "if-addrs",
            "local-ip-address",
            "network-interface",
            "netdev",
            "igd",
            "igd-next",
            "mdns",
        ],
    ),
    (
        "reports to a server, or writes down details of the machine",
        &["sentry", "opentelemetry", "human-panic", "color-backtrace"],
    ),
];

/// Features that no build turns on: calls that open sockets or run programs, and
/// `io_uring`, whose operations no trace of system calls shows.
const FEATURES: &[(&str, &[&str])] = &[
    ("tokio", &["full", "io-uring"]),
    ("rustix", &["net", "all-apis", "io_uring", "runtime"]),
];

/// The settings, each with its value as TOML writes it.
const SETTINGS: &[(&str, &str)] = &[
    ("graph.all-features", "true"),
    ("advisories.yanked", "\"deny\""),
    ("advisories.unmaintained", "\"all\""),
    ("advisories.unsound", "\"all\""),
    ("bans.wildcards", "\"deny\""),
    ("sources.unknown-registry", "\"deny\""),
    ("sources.unknown-git", "\"deny\""),
];

/// Further settings that leave something out of the checks.
const LOOSENS: &[&str] = &[
    "graph.exclude",
    "graph.exclude-dev",
    "graph.exclude-unpublished",
    "graph.targets",
    "graph.features",
    "graph.no-default-features",
    "bans.allow-wildcard-paths",
    "bans.skip",
    "bans.skip-tree",
    "bans.allow",
    "bans.allow-workspace",
    "bans.external-default-features",
    "advisories.ignore",
    "advisories.db-urls",
    "advisories.db-path",
    "advisories.disable-yank-checking",
    "advisories.maximum-db-staleness",
    "sources.allow-git",
    "sources.allow-org",
    "sources.private",
    "sources.allow-registry",
];

/// What else those tables may have, which leaves nothing out. A key that is on no
/// list here may, so it is said.
const KNOWN: &[&str] = &[
    "advisories.version",
    "advisories.git-fetch-with-cli",
    "advisories.unused-ignored-advisory",
    "bans.multiple-versions",
    "bans.multiple-versions-include-dev",
    "bans.highlight",
    "bans.workspace-default-features",
    "bans.workspace-dependencies",
    "bans.deny",
    "bans.features",
    "bans.build",
    "sources.required-git-spec",
    "sources.unused-allowed-source",
];

/// The tables of the file whose keys are held, and those that are left alone.
const HELD: &[&str] = &["graph", "advisories", "bans", "sources"];
const BESIDES: &[&str] = &["licenses", "output"];

/// The addresses of crates.io, which every project may name.
const CRATES_IO: &[&str] = &[
    "https://github.com/rust-lang/crates.io-index",
    "sparse+https://index.crates.io/",
];

/// Returns the name of the crate that an entry is about, where it has no key but
/// `keys` and what says why. Another, such as `version`, makes it one of a part.
fn whole<'a>(entry: &'a Value, keys: &[&str]) -> Option<&'a str> {
    let Some(table) = entry.table() else {
        return entry.text();
    };
    let known = |key: &str| ["crate", "name", "reason", "use-instead"].contains(&key);
    let all = table
        .iter()
        .all(|(key, _)| known(key) || keys.contains(&key));
    let name = table.get("crate").or_else(|| table.get("name"));
    name.filter(|_| all)?.text()
}

/// Returns each banned crate with its wrappers.
fn banned(deny: &Table) -> BTreeMap<&str, BTreeSet<&str>> {
    let mut found: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    for entry in deny.at("bans.deny").map_or(&[][..], Value::list) {
        if let Some(name) = whole(entry, &["wrappers"]) {
            let wrappers = entry.table().and_then(|table| table.get("wrappers"));
            let wrappers = wrappers.map_or_else(Vec::new, Value::texts);
            found.entry(name).or_default().extend(wrappers);
        }
    }
    found
}

/// Returns the features of `name` that are banned in every version of it.
fn denied<'a>(deny: &'a Table, name: &str) -> BTreeSet<&'a str> {
    let all = deny.at("bans.features").map_or(&[][..], Value::list);
    let its = all
        .iter()
        .filter(|entry| whole(entry, &["deny", "allow", "exact"]) == Some(name))
        .filter_map(|entry| entry.table()?.get("deny"));
    its.flat_map(Value::texts).collect()
}

/// Reads `deny.toml`.
fn file(deny: &str) -> Result<Table, String> {
    toml::read(deny).map_err(|error| format!("deny.toml, {error}"))
}

/// Returns where `deny`, the text of `deny.toml`, is weaker than the list and
/// the rules, and what the rules hold without need.
pub(crate) fn check(rules: &Rules, deny: &str) -> Vec<String> {
    let deny = &match file(deny) {
        Ok(deny) => deny,
        Err(error) => return vec![format!("{}: {error}", rules.list)],
    };
    let banned = banned(deny);
    let mut problems = Vec::new();
    let mut used = BTreeSet::new();

    let reasons = rules.besides.iter().chain(rules.also);
    let reasons = reasons.map(|one| (one.name, one.why));
    let reasons = reasons.chain(rules.below.iter().map(|one| (one.name, one.why)));
    let reasons = reasons.chain(rules.loosened.iter().map(|one| (one.setting, one.why)));
    let unreasoned = without_reason(rules.list, reasons);
    for one in rules.also {
        if !banned.contains_key(one.name) {
            problems.push(format!("deny.toml does not ban {}: {}", one.name, one.why));
        }
    }
    for (what, names) in BANNED {
        for name in *names {
            let besides = rules.besides.iter().any(|besides| besides.name == *name);
            match (banned.contains_key(*name), besides) {
                (true, true) => problems.push(format!("{name} is banned, and need not be listed")),
                (false, false) => {
                    problems.push(format!("deny.toml does not ban {name}: it {what}"));
                }
                _ => {}
            }
            used.insert(*name);
        }
    }
    for (name, by) in &banned {
        let below = rules.below.iter().find(|below| below.name == *name);
        let may: BTreeSet<&str> = below
            .into_iter()
            .flat_map(|below| below.by)
            .copied()
            .collect();
        if *by != may {
            problems.push(format!(
                "deny.toml allows {name} below {by:?}, and the rules below {may:?}"
            ));
        }
    }
    for below in rules.below {
        if !banned.contains_key(below.name) {
            problems.push(format!(
                "{} is not banned, and need not be listed",
                below.name
            ));
        }
    }

    for (name, wanted) in FEATURES.iter().chain(rules.features) {
        used.insert(name);
        let denied = denied(deny, name);
        let missing: Vec<&str> = wanted
            .iter()
            .copied()
            .filter(|feature| !denied.contains(feature))
            .collect();
        let shared = FEATURES
            .iter()
            .any(|(known, of)| known == name && of == wanted);
        let besides = shared && rules.besides.iter().any(|besides| besides.name == *name);
        if besides == missing.is_empty() {
            problems.push(if besides {
                format!("the features of {name} are banned, and need not be listed")
            } else {
                format!(
                    "deny.toml does not ban these features of {name}: {}",
                    missing.join(", ")
                )
            });
        }
    }
    for besides in rules.besides {
        if !used.contains(besides.name) {
            problems.push(format!("{} is not on the shared list", besides.name));
        }
    }

    settings(rules, deny, &mut problems);
    let problems = problems
        .iter()
        .map(|problem| format!("{}: {problem}", rules.list));
    problems.chain(unreasoned).collect()
}

/// Returns what a setting leaves out: the crate, address or advisory of each entry
/// with how far it goes, or the entry itself.
fn left_out(deny: &Table, setting: &str) -> Vec<String> {
    let one = |value: &Value| {
        if let Some(text) = value.text() {
            return text.to_owned();
        }
        let named = ["crate", "name", "id", "spec"];
        let name = value.table().and_then(|table| {
            let key = named.into_iter().find(|key| table.get(key).is_some())?;
            Some((table, key, table.get(key)?.text()?))
        });
        // A table without a name is written out whole.
        let Some((table, key, name)) = name else {
            return value.to_string();
        };
        let mut whole = name.to_owned();
        let scope = |other: &str| other != key && !["reason", "use-instead"].contains(&other);
        for (other, value) in table.iter().filter(|(other, _)| scope(other)) {
            let _ = write!(whole, ", {other} = {value}");
        }
        whole
    };
    match deny.at(setting) {
        Some(Value::List(all)) => all.iter().map(one).collect(),
        Some(Value::Table(hosts)) => hosts
            .iter()
            .flat_map(|(host, all)| {
                let all = all.texts().into_iter();
                all.map(move |name| format!("{host}/{name}"))
            })
            .collect(),
        Some(Value::Text(text)) => vec![text.clone()],
        _ => Vec::new(),
    }
}

/// Returns what a project adds to take the check: the lines that `deny.toml` lacks,
/// and the entries of the rules for what it loosens. Give each a reason, or take
/// the setting back.
pub(crate) fn print(rules: &Rules, deny: &str) -> String {
    let deny = &match file(deny) {
        Ok(deny) => deny,
        Err(error) => return format!("{error}\n"),
    };
    let banned = banned(deny);
    let mut out = String::new();
    for (what, names) in BANNED {
        for name in *names {
            let besides = rules.besides.iter().any(|besides| besides.name == *name);
            if !banned.contains_key(*name) && !besides {
                let _ = writeln!(out, "    {{ crate = {name:?}, reason = \"it {what}\" }},");
            }
        }
    }
    for (name, by) in &banned {
        let listed = rules.below.iter().any(|below| below.name == *name);
        if !by.is_empty() && !listed {
            let by: Vec<&str> = by.iter().copied().collect();
            let _ = writeln!(out, "Below {{ name: {name:?}, by: &{by:?}, why: \"\" }},");
        }
    }
    for setting in loose(deny) {
        if !rules.loosened.iter().any(|one| one.setting == setting) {
            let what = left_out(deny, setting);
            let _ = writeln!(
                out,
                "Loosened {{ setting: {setting:?}, what: &{what:?}, why: \"\" }},"
            );
        }
    }
    out
}

/// Returns the settings that are weaker than the shared ones, or leave something
/// out.
fn loose(deny: &Table) -> BTreeSet<&'static str> {
    let weaker = SETTINGS.iter().filter(|(setting, wanted)| {
        deny.at(setting).map(Value::to_string).as_deref() != Some(wanted)
    });
    let sets = |setting: &str| {
        // crates.io leaves nothing out.
        if setting == "sources.allow-registry" {
            let named = left_out(deny, setting);
            return named.iter().any(|one| !CRATES_IO.contains(&one.as_str()));
        }
        // Nor do an empty list, one of empty lists, and `false`.
        let is_empty = |value: &Value| match value {
            Value::List(all) => all.is_empty(),
            Value::Plain(word) => word == "false",
            Value::Table(_) | Value::Text(_) => false,
        };
        deny.at(setting).is_some_and(|value| match value {
            Value::Table(all) => !all.iter().all(|(_, value)| is_empty(value)),
            value => !is_empty(value),
        })
    };
    let leaves = LOOSENS.iter().copied().filter(|setting| sets(setting));
    weaker.map(|(setting, _)| *setting).chain(leaves).collect()
}

/// Returns the keys that no list here has, with the dot after their table.
fn unknown(deny: &Table) -> Vec<String> {
    let mut found = Vec::new();
    for (name, value) in deny.iter().filter(|(name, _)| !BESIDES.contains(name)) {
        let Some(table) = value.table().filter(|_| HELD.contains(&name)) else {
            found.push(name.to_owned());
            continue;
        };
        let keys = table.iter().map(|(key, _)| format!("{name}.{key}"));
        found.extend(keys.filter(|key| {
            let known = SETTINGS.iter().map(|(setting, _)| setting);
            !known.chain(LOOSENS).chain(KNOWN).any(|one| one == key)
        }));
    }
    found
}

fn settings(rules: &Rules, deny: &Table, problems: &mut Vec<String>) {
    for key in unknown(deny) {
        problems.push(format!(
            "deny.toml sets {key}, which is not known here and may leave something out"
        ));
    }
    let loose = loose(deny);
    for setting in &loose {
        let listed = rules.loosened.iter().find(|one| one.setting == *setting);
        if let Some(listed) = listed {
            let what = left_out(deny, setting);
            let what: BTreeSet<&str> = what.iter().map(String::as_str).collect();
            let may: BTreeSet<&str> = listed.what.iter().copied().collect();
            if what != may {
                problems.push(format!(
                    "deny.toml sets {setting} for {what:?}, and the rules for {may:?}"
                ));
            }
        } else {
            let wanted = SETTINGS.iter().find(|(name, _)| name == setting);
            problems.push(match wanted {
                Some((_, wanted)) => match deny.at(setting) {
                    Some(is) => format!("deny.toml sets {setting} to {is}, and not to {wanted}"),
                    None => format!("deny.toml does not set {setting} to {wanted}"),
                },
                None => format!("deny.toml sets {setting}, which leaves something out"),
            });
        }
    }
    for one in rules.loosened {
        if !loose.contains(one.setting) {
            problems.push(format!("{} is not loosened ({})", one.setting, one.why));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RULES: Rules = Rules {
        list: "rules",
        besides: &[],
        below: &[],
        loosened: &[],
        also: &[],
        features: &[],
    };

    /// The lists once more, so that an entry that is lost fails here.
    const CRATES: &str = "
        reqwest ureq isahc curl curl-sys attohttpc surf minreq hyper hyper-util hyper-rustls
        hyper-tls tower-http tonic quinn tungstenite tokio-tungstenite tokio-socks socks
        hickory-resolver hickory-proto hickory-client trust-dns-resolver trust-dns-proto
        trust-dns-client c-ares c-ares-sys dns-lookup
        async-std smol async-io async-net async-process nix
        native-tls tokio-native-tls async-native-tls openssl openssl-sys schannel
        security-framework rustls-platform-verifier rustls-native-certs
        whoami hostname gethostname os_info sys-info if-addrs local-ip-address
        network-interface netdev igd igd-next mdns
        sentry opentelemetry human-panic color-backtrace";
    const THEIR_FEATURES: &str = r#"
[[bans.features]]
crate = "tokio"
deny = ["full", "io-uring"]
[[bans.features]]
crate = "rustix"
deny = ["net", "all-apis", "io_uring", "runtime"]
"#;

    const HEAD: &str = r#"[graph] # all
all-features = true
[advisories]
yanked = "deny"
unmaintained = "all"
unsound = "all"
[sources]
unknown-registry = "deny"
unknown-git = "deny"
[bans]
wildcards = "deny"
"#;

    /// A file that bans the whole list.
    fn whole() -> String {
        let mut text = format!("{HEAD}deny = [\n");
        for name in CRATES.split_whitespace() {
            text += &format!("  {{ crate = \"{name}\", reason = \"it's # 1\" }}, # why\n");
        }
        text + "]" + THEIR_FEATURES
    }

    #[test]
    fn no_entry_of_the_lists_is_lost() {
        let all: BTreeSet<&str> = BANNED
            .iter()
            .flat_map(|(_, names)| *names)
            .copied()
            .collect();
        assert_eq!(all, CRATES.split_whitespace().collect());
        for name in CRATES.split_whitespace() {
            let entry = format!("  {{ crate = \"{name}\", reason = \"it's # 1\" }}, # why\n");
            one(
                &RULES,
                &whole().replace(&entry, ""),
                &format!("ban {name}: it "),
            );
        }
        for (crate_, features) in [
            ("tokio", &["full", "io-uring"][..]),
            ("rustix", &["net", "all-apis", "io_uring", "runtime"]),
        ] {
            for feature in features {
                let less = whole().replace(&format!("\"{feature}\""), "'other'");
                one(&RULES, &less, &format!("features of {crate_}: {feature}"));
            }
        }
        for line in HEAD.lines().filter(|line| line.contains(" = ")) {
            one(
                &RULES,
                &whole().replace(line, ""),
                "deny.toml does not set ",
            );
        }
    }

    /// Puts a line such as `bans.skip = []` into its table.
    fn set(line: &str, text: &str) -> String {
        let (table, key) = line.split_once('.').expect("a table and a key");
        let head = format!("[{table}]");
        let (before, after) = text.split_once(&head).expect("the table");
        let (rest, after) = after.split_once('\n').expect("a line");
        format!("{before}{head}{rest}\n{key}\n{after}")
    }

    fn one(rules: &Rules, deny: &str, what: &str) {
        let found = check(rules, deny);
        assert_eq!(found.len(), 1, "{found:?}");
        assert!(found[0].contains(what), "{found:?}");
    }

    #[test]
    fn the_whole_list_passes_and_each_gap_is_found() {
        let whole = whole();
        assert_eq!(check(&RULES, &whole), [""; 0]);
        let without = |line: &str| {
            assert_eq!(whole.matches(line).count(), 1, "{line}");
            whole.replace(line, "")
        };
        one(
            &RULES,
            &without("  { crate = \"quinn\", reason = \"it's # 1\" }, # why\n"),
            "ban quinn",
        );
        one(
            &RULES,
            &whole.replace("  { crate = \"nix\"", "  # { crate = \"nix\""),
            "ban nix",
        );
        one(&RULES, &whole.replace("\"nix\"", "\"nix@0.20\""), "ban nix");
        one(
            &RULES,
            &without("unsound = \"all\"\n"),
            "advisories.unsound",
        );
        one(
            &RULES,
            &whole.replace("yanked = \"deny\"", "yanked = \"warn\""),
            "advisories.yanked",
        );
        one(
            &RULES,
            &whole.replace("\"io-uring\"", ""),
            "tokio: io-uring",
        );
        one(
            &RULES,
            &whole.replace("[advisories]", "exclude = [\"a\"]\n[advisories]"),
            "graph.exclude",
        );
        one(
            &RULES,
            &whole
                .replace("[advisories]", "exclude = []\n[advisories]")
                .replace("[graph]", "[graph]\nexclude-dev = true"),
            "graph.exclude-dev",
        );
        let below = whole.replace("\"smol\",", "\"smol\", wrappers = [\"a\", \"b\"],");
        one(&RULES, &below, "smol below");
        // The other form of the same table, which can't add to the first.
        let mut tables = HEAD.to_owned();
        for name in CRATES.split_whitespace() {
            tables += &format!("[[bans.deny]]\ncrate = \"{name}\"\n");
        }
        tables += THEIR_FEATURES;
        assert_eq!(check(&RULES, &tables), [""; 0]);
        let less = tables.replace("[[bans.deny]]\ncrate = \"quinn\"\n", "");
        one(&RULES, &less, "ban quinn");
        let both = format!("{whole}[[bans.deny]]\ncrate = \"quinn\"\n");
        one(&RULES, &both, "deny.toml, line ");
        // A name that only looks the same.
        let other = whole.replace("\"quinn\"", "\"\"\"qui\\\n\u{a0}nn\"\"\"");
        assert!(
            check(&RULES, &other)
                .iter()
                .any(|one| one.contains("ban quinn"))
        );
    }

    #[test]
    fn what_is_written_in_another_way_or_not_known_is_seen() {
        let whole = whole();
        let of_quinn = |what: &str| whole.replace("\"quinn\",", &format!("\"quinn\", {what},"));
        let of_tokio = |what: &str| {
            let head = "[[bans.features]]\ncrate = \"tokio\"\n";
            assert!(whole.contains(head));
            whole.replace(head, &format!("{head}{what}\n"))
        };
        for (text, what) in [
            (of_quinn("wrappers = ['other']"), "quinn below"),
            (of_quinn("\"wrappers\" = [\"other\"]"), "quinn below"),
            (of_quinn("\"version\" = \"=9.0.0\""), "ban quinn"),
            (of_quinn("only-on = \"x\""), "ban quinn"),
            (of_tokio("version = \"=0.1.0\""), "features of tokio"),
            (
                format!("exclude = [\"quinn\"]\n{whole}"),
                "sets exclude, which is not known",
            ),
            (
                set("advisories.db-urls = ['https://a']", &whole),
                "sets advisories.db-urls,",
            ),
            (
                set("advisories.db-path = 'a'", &whole),
                "sets advisories.db-path,",
            ),
            (
                set("bans.not-known = 1", &whole),
                "sets bans.not-known, which is not known",
            ),
            (format!("{whole}["), "deny.toml, line "),
        ] {
            one(&RULES, &text, what);
        }
        // A second entry for a crate can't hide the wrappers of the first.
        let twice = of_quinn("wrappers = ['other']").replace("deny = [\n", "deny = [\n'quinn',\n");
        one(&RULES, &twice, "quinn below");
        let as_text = whole.replace(
            "  { crate = \"quinn\", reason = \"it's # 1\" },",
            "'quinn',",
        );
        assert_ne!(as_text, whole);
        assert_eq!(check(&RULES, &as_text), [""; 0]);
        let excluded: &[Loosened] = &[Loosened {
            setting: "graph.exclude",
            what: &["a"],
            why: "a test",
        }];
        let rules = Rules {
            loosened: excluded,
            ..RULES
        };
        one(
            &rules,
            &set("graph.exclude = [\"a\", 'quinn']", &whole),
            "quinn",
        );
    }

    #[test]
    fn a_setting_is_found_however_it_is_written() {
        let whole = whole();
        let first = |line: &str| set(line, &whole);
        for (text, what) in [
            (first("graph.exclude = [\"a\"]"), "sets graph.exclude,"),
            (
                format!("{whole}[[bans.skip]]\ncrate = \"a\"\n"),
                "sets bans.skip,",
            ),
            (
                first("bans.skip-tree = [{ crate = \"a\" }]"),
                "sets bans.skip-tree,",
            ),
            (
                first("advisories.ignore = [\"RUSTSEC-1\"]"),
                "sets advisories.ignore,",
            ),
            (
                first("sources.allow-git = [\"https://a\"]"),
                "sets sources.allow-git,",
            ),
            (
                format!("{whole}[sources.allow-org]\ngithub = [\"a\"]\n"),
                "sets sources.allow-org,",
            ),
            (
                first("sources.allow-registry = [\"https://a\"]"),
                "sets sources.allow-registry,",
            ),
            (
                whole.replace("\"nix\",", "\"nix\", version = \"<0.20\","),
                "ban nix",
            ),
            (
                whole.replace("\"nix\",", "\"nix\", deny-multiple-versions = true,"),
                "ban nix",
            ),
        ] {
            one(&RULES, &text, what);
        }
        let registry = set(
            &format!("sources.allow-registry = [{:?}]", CRATES_IO[0]),
            &whole,
        );
        assert_eq!(check(&RULES, &registry), [""; 0]);
    }

    #[test]
    fn what_is_left_out_is_held_one_by_one_and_printed_for_the_rules() {
        let loosened: &[Loosened] = &[Loosened {
            setting: "advisories.ignore",
            what: &["RUSTSEC-1"],
            why: "a test",
        }];
        let rules = Rules { loosened, ..RULES };
        let ignoring = |ids: &str| set(&format!("advisories.ignore = [{ids}]"), &whole());
        let listed = ignoring("{ id = \"RUSTSEC-1\", reason = \"x\" }");
        assert_eq!(check(&rules, &listed), [""; 0]);
        one(
            &rules,
            &ignoring("\"RUSTSEC-1\", \"RUSTSEC-2\""),
            "RUSTSEC-2",
        );
        let said = print(&RULES, &listed.replace("  { crate = \"nix\"", "  # {"));
        assert!(
            said.contains("setting: \"advisories.ignore\", what: &[\"RUSTSEC-1\"]"),
            "{said}"
        );
        assert!(
            said.contains("{ crate = \"nix\", reason = \"it has sockets"),
            "{said}"
        );
        assert_eq!(said.lines().count(), 2, "{said}");
    }

    #[test]
    fn an_exception_holds_as_far_as_it_was_reviewed() {
        let whole = whole();
        let weak = |is: &str| whole.replace("yanked = \"deny\"", is);
        let skip = |entry: &str| set(&format!("bans.skip-tree = [{entry}]"), &whole);
        let version = |entry: &str| set(&format!("bans.skip = [{entry}]"), &whole);
        let off = |is: &str| whole.replace("all-features = true", is);
        let far = "{ crate = 'a', depth = 4 }";
        for (setting, what, good, bad) in [
            (
                "advisories.yanked",
                &["warn"][..],
                weak("yanked = 'warn'"),
                weak("yanked = 'allow'"),
            ),
            (
                "advisories.yanked",
                &["warn"],
                weak("yanked = 'warn'"),
                weak(""),
            ),
            (
                "bans.skip-tree",
                &["a, depth = 1"],
                skip("{ depth = 1, name = 'a' }"),
                skip(far),
            ),
            ("bans.skip-tree", &["a, depth = 4"], skip(far), skip("'a'")),
            (
                "bans.skip-tree",
                &["a"],
                skip("{ crate = 'a', reason = 'x' }"),
                skip(far),
            ),
            (
                "bans.skip",
                &["a, version = \"=1.0.0\""],
                version("{ name = 'a', version = '=1.0.0' }"),
                version("{ name = 'a' }"),
            ),
            (
                "graph.all-features",
                &[],
                off("all-features = false"),
                off("all-features = 'no'"),
            ),
        ] {
            let loosened = Box::leak(Box::new([Loosened {
                setting,
                what,
                why: "a test",
            }]));
            let rules = Rules { loosened, ..RULES };
            assert_eq!(check(&rules, &good), [""; 0], "{good}");
            one(&rules, &bad, setting);
            // What is printed for the rules is what they need.
            assert!(
                print(&RULES, &good).contains(&format!("what: &{what:?},")),
                "{good}"
            );
        }
        one(
            &RULES,
            &off("all-features = false"),
            "sets graph.all-features to false, and not to true",
        );
        one(&RULES, &off(""), "does not set graph.all-features to true");
    }

    #[test]
    fn a_project_bans_more_and_gives_its_reasons() {
        let also: &[Besides] = &[Besides {
            name: "gix",
            why: "a test",
        }];
        let features: &[(&str, &[&str])] = &[("tokio", &["signal"])];
        let rules = Rules {
            also,
            features,
            ..RULES
        };
        let said = check(&rules, &whole());
        assert_eq!(said.len(), 2, "{said:?}");
        let text = whole()
            .replace("deny = [\n", "deny = [\n  { crate = \"gix\" },\n")
            .replace("\"io-uring\"", "\"io-uring\", \"signal\"");
        assert_eq!(check(&rules, &text), [""; 0]);
        let empty: &[Besides] = &[Besides {
            name: "gix",
            why: "",
        }];
        one(
            &Rules {
                also: empty,
                ..rules
            },
            &text,
            "gix has no reason",
        );
    }

    #[test]
    fn what_a_project_differs_in_is_listed_and_needed() {
        let rules = Rules {
            besides: &[Besides {
                name: "nix",
                why: "a test",
            }],
            below: &[Below {
                name: "smol",
                by: &["b", "a"],
                why: "a test",
            }],
            loosened: &[Loosened {
                setting: "graph.exclude",
                what: &["a"],
                why: "a test",
            }],
            ..RULES
        };
        let text = whole()
            .replace("  { crate = \"nix\"", "  # { crate = \"nix\"")
            .replace("\"smol\",", "\"smol\", wrappers = [\"a\", \"b\"],")
            .replace("[advisories]", "exclude = [\"a\"]\n[advisories]");
        assert_eq!(check(&rules, &text), [""; 0]);
        assert_eq!(check(&rules, &whole()).len(), 3);
        let unknown = Rules {
            besides: &[Besides {
                name: "gone",
                why: "a test",
            }],
            ..RULES
        };
        one(&unknown, &whole(), "gone is not on");
    }
}
