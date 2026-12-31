//! Reads TOML, such as `Cargo.toml` and `deny.toml`, for the checks that hold what
//! such a file says.
//!
//! It fails on what it does not know. A check that passed over it would take a file
//! for stricter than the program that reads it does. A table in an array, such as
//! `[[bans.deny]]`, and one written in a line are the same here, since they mean the
//! same.

use std::collections::BTreeSet;
use std::fmt;
use std::iter::Peekable;
use std::str::Chars;

/// A value, or the whole file, which is a table.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Value {
    Text(String),
    /// A number, a time, `true` or `false`, as it is written.
    Plain(String),
    List(Vec<Self>),
    Table(Table),
}

/// Keys with their values, in the order of the file.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Table(Vec<(String, Value)>);

impl Table {
    pub(crate) fn get(&self, key: &str) -> Option<&Value> {
        self.iter().find(|(own, _)| *own == key).map(|(_, one)| one)
    }

    /// Returns the value at a path such as `graph.all-features`, whose keys have no
    /// dots of their own.
    pub(crate) fn at(&self, path: &str) -> Option<&Value> {
        match path.split_once('.') {
            Some((first, rest)) => self.get(first)?.table()?.at(rest),
            None => self.get(path),
        }
    }

    pub(crate) fn iter(&self) -> impl Iterator<Item = (&str, &Value)> {
        self.0.iter().map(|(key, value)| (key.as_str(), value))
    }

    /// Returns the table at `path`, made where there is none. The last one of an
    /// array of tables stands for it.
    fn enter(&mut self, path: &[String]) -> Result<&mut Self, String> {
        let Some((first, rest)) = path.split_first() else {
            return Ok(self);
        };
        let at = self.0.iter().position(|(key, _)| key == first);
        let at = at.unwrap_or_else(|| {
            self.0.push((first.clone(), Value::Table(Self::default())));
            self.0.len() - 1
        });
        let inner = match self.0.get_mut(at).map(|(_, value)| value) {
            Some(Value::Table(table)) => Some(table),
            Some(Value::List(all)) => match all.last_mut() {
                Some(Value::Table(table)) => Some(table),
                _ => None,
            },
            _ => None,
        };
        inner
            .ok_or_else(|| format!("{first} is no table"))?
            .enter(rest)
    }

    fn set(&mut self, path: &[String], value: Value) -> Result<(), String> {
        let (key, before) = path.split_last().ok_or("a value without a key")?;
        let table = self.enter(before)?;
        if table.get(key).is_some() {
            return Err(format!("{key} is there twice"));
        }
        table.0.push((key.clone(), value));
        Ok(())
    }
}

impl Value {
    pub(crate) fn table(&self) -> Option<&Table> {
        match self {
            Self::Table(table) => Some(table),
            _ => None,
        }
    }

    pub(crate) fn text(&self) -> Option<&str> {
        match self {
            Self::Text(text) => Some(text),
            _ => None,
        }
    }

    /// Returns the values of a list, and none of anything else.
    pub(crate) fn list(&self) -> &[Self] {
        match self {
            Self::List(all) => all,
            _ => &[],
        }
    }

    /// Returns the texts of a list, or the one that this is.
    pub(crate) fn texts(&self) -> Vec<&str> {
        let own = self.text().into_iter();
        own.chain(self.list().iter().filter_map(Self::text))
            .collect()
    }
}

/// Writes the value in one line, as TOML does.
impl fmt::Display for Value {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let joined = |all: Vec<String>| all.join(", ");
        match self {
            Self::Text(text) => write!(f, "{text:?}"),
            Self::Plain(text) => f.write_str(text),
            Self::List(all) => {
                let all = all.iter().map(Self::to_string).collect();
                write!(f, "[{}]", joined(all))
            }
            Self::Table(table) => {
                let all = table.iter().map(|(key, value)| format!("{key} = {value}"));
                write!(f, "{{ {} }}", joined(all.collect()))
            }
        }
    }
}

/// Reads a whole file.
///
/// # Errors
///
/// Fails, with the line, where the text is no TOML that is known here.
pub(crate) fn read(text: &str) -> Result<Table, String> {
    // A return without a new line ends no line in TOML, and one in a comment would
    // hide what looks like the next line.
    let text = text.replace("\r\n", "\n");
    if let Some((before, _)) = text.split_once('\r') {
        let line = before.matches('\n').count() + 1;
        return Err(format!("line {line}: a return without a new line"));
    }
    let mut reader = Reader {
        rest: text.chars().peekable(),
        line: 1,
        depth: 0,
    };
    reader
        .file()
        .map_err(|what| format!("line {}: {what}", reader.line))
}

/// Which tables and lists may not be written further, by their paths. TOML makes
/// each in one place, and a reader that let another add to it would find in a file
/// what no other reader does.
#[derive(Default)]
struct Made {
    /// Those written as a value, `{ … }` or `[ … ]`, with all that is within.
    values: Vec<Vec<String>>,
    /// Those that a header or the dots of a key made.
    tables: BTreeSet<Vec<String>>,
    /// Those that dots made below the header that is read now, whose other keys may
    /// add to them.
    dotted: BTreeSet<Vec<String>>,
}

impl Made {
    fn may_add(&self, path: &[String]) -> Result<(), String> {
        if self.values.iter().any(|value| path.starts_with(value)) {
            return Err(format!("{} is written whole elsewhere", path.join(".")));
        }
        Ok(())
    }

    /// Notes a header, of an array of tables with `many`.
    fn header(&mut self, path: &[String], many: bool) -> Result<(), String> {
        self.may_add(path)?;
        self.tables.append(&mut self.dotted);
        if many {
            // What was within the table before may come again in this one.
            self.tables.retain(|table| !table.starts_with(path));
            self.values.retain(|value| !value.starts_with(path));
        } else if self.tables.contains(path) {
            return Err(format!("{} is there twice", path.join(".")));
        }
        self.tables.insert(path.to_vec());
        Ok(())
    }

    /// Notes a key below the table `inside`, and its value.
    fn key(&mut self, inside: &[String], key: &[String], value: &Value) -> Result<(), String> {
        let path = [inside, key].concat();
        for end in inside.len() + 1..path.len() {
            let table = &path[..end];
            self.may_add(table)?;
            if self.tables.contains(table) {
                return Err(format!("{} is there twice", table.join(".")));
            }
            self.dotted.insert(table.to_vec());
        }
        if matches!(value, Value::List(_) | Value::Table(_)) {
            self.values.push(path);
        }
        Ok(())
    }
}

/// Whether a bare word is a value: `true`, `false`, a number or a time.
fn is_value(word: &str) -> bool {
    let number = word.strip_prefix(['+', '-']).unwrap_or(word);
    let digits = |text: &str, of: u32| {
        text.split('_')
            .all(|part| !part.is_empty() && part.chars().all(|c| c.is_digit(of)))
    };
    let whole = |text: &str| digits(text, 10) && (text == "0" || !text.starts_with('0'));
    let float = |text: &str| {
        let (text, power) = match text.split_once(['e', 'E']) {
            Some((text, power)) => (text, power.strip_prefix(['+', '-']).unwrap_or(power)),
            None => (text, "0"),
        };
        let (text, part) = text.split_once('.').unwrap_or((text, "0"));
        whole(text) && digits(part, 10) && digits(power, 10)
    };
    let in_base = ["0x", "0o", "0b"].iter().zip([16, 8, 2]);
    matches!(word, "true" | "false")
        || matches!(number, "inf" | "nan")
        || float(number)
        || in_base
            .into_iter()
            .any(|(sign, of)| word.strip_prefix(sign).is_some_and(|text| digits(text, of)))
        || is_time(word)
}

/// Whether a word is a date, a time of day or both, by its shape.
fn is_time(word: &str) -> bool {
    // Its digits, each written as 0.
    let shape: String = word
        .chars()
        .map(|c| if c.is_ascii_digit() { '0' } else { c })
        .collect();
    let of_day = |text: &str| {
        let (text, part) = text.split_once('.').unwrap_or((text, "0"));
        matches!(text, "00:00" | "00:00:00") && !part.is_empty() && part.chars().all(|c| c == '0')
    };
    let Some((date, time)) = shape.split_once(['T', 't']) else {
        return shape == "0000-00-00" || of_day(&shape);
    };
    let zone = time.find(['+', '-']);
    let (time, zone) = match time.strip_suffix(['Z', 'z']) {
        Some(time) => (time, "00:00"),
        None => zone.map_or((time, "00:00"), |at| (&time[..at], &time[at + 1..])),
    };
    date == "0000-00-00" && of_day(time) && zone == "00:00"
}

/// How many tables and lists may lie within each other, and how many parts a key may
/// have: far more than a manifest needs, and few enough for the stack.
const DEEPEST: usize = 128;

struct Reader<'a> {
    rest: Peekable<Chars<'a>>,
    line: usize,
    /// How many tables and lists are around the value that is read.
    depth: usize,
}

impl Reader<'_> {
    fn next(&mut self) -> Option<char> {
        let next = self.rest.next();
        self.line += usize::from(next == Some('\n'));
        next
    }

    fn take(&mut self, wanted: char) -> bool {
        let is_it = self.rest.peek() == Some(&wanted);
        if is_it {
            self.next();
        }
        is_it
    }

    fn need(&mut self, wanted: char) -> Result<(), String> {
        if self.take(wanted) {
            return Ok(());
        }
        Err(match self.rest.peek() {
            Some(other) => format!("{other:?}, and not {wanted:?}"),
            None => format!("the end, and not {wanted:?}"),
        })
    }

    /// Passes over spaces, and with `lines` over the ends of lines and comments.
    fn blank(&mut self, lines: bool) {
        while let Some(&next) = self.rest.peek() {
            match next {
                ' ' | '\t' => {}
                '\n' if lines => {}
                '#' if lines => {
                    while self.rest.peek().is_some_and(|c| *c != '\n') {
                        self.next();
                    }
                    continue;
                }
                _ => break,
            }
            self.next();
        }
    }

    fn file(&mut self) -> Result<Table, String> {
        let mut root = Table::default();
        let mut inside: Vec<String> = Vec::new();
        let mut made = Made::default();
        loop {
            self.blank(true);
            if self.rest.peek().is_none() {
                return Ok(root);
            }
            if self.take('[') {
                let many = self.take('[');
                inside = self.key()?;
                self.need(']')?;
                if many {
                    self.need(']')?;
                    made.header(&inside, true)?;
                    let (last, before) = inside.split_last().ok_or("a table without a name")?;
                    let table = root.enter(before)?;
                    if table.get(last).is_none() {
                        table.0.push((last.clone(), Value::List(Vec::new())));
                    }
                    let own = table.0.iter_mut().find(|(key, _)| key == last);
                    let Some((_, Value::List(all))) = own else {
                        return Err(format!("{last} is no array of tables"));
                    };
                    all.push(Value::Table(Table::default()));
                } else {
                    made.header(&inside, false)?;
                    root.enter(&inside)?;
                }
            } else {
                let key = self.key()?;
                self.need('=')?;
                let value = self.value(0)?;
                made.key(&inside, &key, &value)?;
                root.enter(&inside)?.set(&key, value)?;
            }
            self.blank(false);
            if !matches!(self.rest.peek(), None | Some('\n' | '#')) {
                return Err("more on a line than belongs there".to_owned());
            }
        }
    }

    /// Reads a key with its dots, and the spaces around it.
    fn key(&mut self) -> Result<Vec<String>, String> {
        let mut path = Vec::new();
        loop {
            self.blank(false);
            path.push(match self.rest.peek() {
                Some('"') => self.escaped()?,
                Some('\'') => self.literal()?,
                _ => self.word(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))?,
            });
            self.blank(false);
            if !self.take('.') {
                return Ok(path);
            }
            if path.len() == DEEPEST {
                return Err(format!("a key of more than {DEEPEST} parts"));
            }
        }
    }

    fn word(&mut self, of: impl Fn(char) -> bool) -> Result<String, String> {
        let mut word = String::new();
        while let Some(&next) = self.rest.peek().filter(|next| of(**next)) {
            word.push(next);
            self.next();
        }
        if word.is_empty() {
            return Err(format!("{:?} is not known here", self.rest.peek()));
        }
        Ok(word)
    }

    /// Reads a value that lies `below` so many tables and lists more.
    fn value(&mut self, below: usize) -> Result<Value, String> {
        self.depth += below;
        if self.depth > DEEPEST {
            return Err(format!(
                "more than {DEEPEST} tables and lists in each other"
            ));
        }
        let value = self.one();
        self.depth -= below;
        value
    }

    fn one(&mut self) -> Result<Value, String> {
        self.blank(false);
        match self.rest.peek() {
            Some('"') => self.escaped().map(Value::Text),
            Some('\'') => self.literal().map(Value::Text),
            Some('[') => {
                self.next();
                let mut all = Vec::new();
                loop {
                    self.blank(true);
                    if self.take(']') {
                        return Ok(Value::List(all));
                    }
                    all.push(self.value(1)?);
                    self.blank(true);
                    if !self.take(',') {
                        self.need(']')?;
                        return Ok(Value::List(all));
                    }
                }
            }
            Some('{') => {
                self.next();
                let (mut table, mut made) = (Table::default(), Made::default());
                loop {
                    self.blank(true);
                    if self.take('}') {
                        return Ok(Value::Table(table));
                    }
                    let key = self.key()?;
                    self.need('=')?;
                    let value = self.value(key.len())?;
                    made.key(&[], &key, &value)?;
                    table.set(&key, value)?;
                    self.blank(true);
                    if !self.take(',') {
                        self.need('}')?;
                        return Ok(Value::Table(table));
                    }
                }
            }
            _ => {
                let of =
                    |c: char| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '_' | '.' | ':');
                let word = self.word(of)?;
                if !is_value(&word) {
                    return Err(format!("`{word}` is no value"));
                }
                Ok(Value::Plain(word))
            }
        }
    }

    /// Takes the marks that open a string. Returns whether they are three, for one
    /// of several lines, or nothing for a string that ends at once.
    fn open(&mut self, mark: char) -> Option<bool> {
        self.next();
        if !self.take(mark) {
            return Some(false);
        }
        if !self.take(mark) {
            return None;
        }
        self.take('\n');
        Some(true)
    }

    /// Whether the string ends here, with its marks taken. Up to two more marks
    /// before the last three are its own.
    fn ends(&mut self, mark: char, long: bool, text: &mut String) -> bool {
        if !self.take(mark) {
            return false;
        }
        if !long {
            return true;
        }
        let mut marks = 1;
        while marks < 5 && self.take(mark) {
            marks += 1;
        }
        let own = if marks < 3 { marks } else { marks - 3 };
        text.extend(std::iter::repeat_n(mark, own));
        marks >= 3
    }

    fn literal(&mut self) -> Result<String, String> {
        let mut text = String::new();
        let Some(long) = self.open('\'') else {
            return Ok(text);
        };
        while !self.ends('\'', long, &mut text) {
            match self.rest.peek() {
                None => return Err("a string that does not end".to_owned()),
                Some('\n') if !long => return Err("a string that does not end".to_owned()),
                // The marks that `ends` took may be followed by another.
                Some('\'') => {}
                Some(_) => text.extend(self.next()),
            }
        }
        Ok(text)
    }

    fn escaped(&mut self) -> Result<String, String> {
        let mut text = String::new();
        let Some(long) = self.open('"') else {
            return Ok(text);
        };
        while !self.ends('"', long, &mut text) {
            if self.rest.peek() == Some(&'"') {
                continue;
            }
            match self.next() {
                None => return Err("a string that does not end".to_owned()),
                Some('\n') if !long => return Err("a string that does not end".to_owned()),
                Some('\\') => text.extend(self.escape(long)?),
                Some(other) => text.push(other),
            }
        }
        Ok(text)
    }

    /// Reads what follows a `\`, which at the end of a line is nothing.
    fn escape(&mut self, long: bool) -> Result<Option<char>, String> {
        let next = self.next().ok_or("a string that does not end")?;
        let digits = match next {
            'b' => return Ok(Some('\u{8}')),
            't' => return Ok(Some('\t')),
            'n' => return Ok(Some('\n')),
            'f' => return Ok(Some('\u{c}')),
            'r' => return Ok(Some('\r')),
            'e' => return Ok(Some('\u{1b}')),
            '"' | '\\' => return Ok(Some(next)),
            'x' => 2,
            'u' => 4,
            'U' => 8,
            ' ' | '\t' | '\n' if long => {
                // Another blank, such as one that does not break, is part of the text.
                let mut ends = next == '\n';
                while let Some(&blank) = self.rest.peek().filter(|c| matches!(c, ' ' | '\t' | '\n'))
                {
                    ends |= blank == '\n';
                    self.next();
                }
                if !ends {
                    return Err("a `\\` before a space is not known here".to_owned());
                }
                return Ok(None);
            }
            other => return Err(format!("`\\{other}` is not known here")),
        };
        let mut number = 0;
        for _ in 0..digits {
            let digit = self.next().and_then(|digit| digit.to_digit(16));
            number = number * 16 + digit.ok_or("an escape without its digits")?;
        }
        let one = char::from_u32(number).ok_or("an escape of no character")?;
        Ok(Some(one))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_way_to_write_a_thing_is_the_same() {
        let inline = r#"
            a.b = { c = [ 'x\y', "z\u0041\"", ], 'd e' = 1 } # why "
            deny = [{ "name" = "q", "v.w" = true }, { name = "r" }]
        "#;
        let tables = "a.b.c = ['''\nx\\y''', \"\"\"\\\n   zA\"\"\"\"]\na.b.\"d e\" = 1\n[[deny]]\r\nname = 'q'\r\n\
                      'v.w' = true\n[[deny]] # another\nname = \"r\"\n";
        let (inline, tables) = (read(inline).expect("TOML"), read(tables).expect("TOML"));
        assert_eq!(inline.at("a.b.c"), tables.at("a.b.c"));
        assert_eq!(inline.get("deny"), tables.get("deny"));
        assert_eq!(
            inline.at("a.b.c").map(Value::texts),
            Some(vec!["x\\y", "zA\""])
        );
        let whole = Value::Table(inline);
        assert_eq!(
            whole.to_string(),
            r#"{ a = { b = { c = ["x\\y", "zA\""], d e = 1 } }, deny = [{ name = "q", v.w = true }, { name = "r" }] }"#
        );
        let again = "[[a]]\n[a.b]\nc = 2026-12-30T10:00:00Z\n[[a]]\n[a.b]\nc = -1.5\n";
        let again = read(again).expect("TOML");
        assert_eq!(again.get("a").map(|all| all.list().len()), Some(2));
    }

    #[test]
    fn a_table_may_be_written_in_parts_and_each_value_is_known() {
        for text in [
            "[a.b]\n[a]\nc = 1\n[a.d]",
            "[a]\nb.c = 1\nb.d = 2\n[a.b.e]",
            "[[a]]\nb = {}\n[[a]]\nb = {}\n[a.c]\n[[a]]\n[a.b]\n[a.c]",
            "a = [1, +1_000, -0, 0xDEAD_beef, 0o17, 0b1, 1.5, -1e10, 6.5E-3, inf, -nan, true]",
            "a = [2026-12-30, 10:00, 10:00:00.5, 2026-12-30t10:00:00+02:00, 2026-12-30T10:00:00.25Z]",
        ] {
            assert_eq!(read(text).err(), None, "{text}");
        }
        // A blank that is no space of TOML's stays in the text.
        let text = read("a = \"\"\"req\\ \n \u{a0}west\"\"\"").expect("TOML");
        assert_eq!(text.get("a").and_then(Value::text), Some("req\u{a0}west"));
    }

    #[test]
    fn what_is_nested_without_end_fails() {
        let lists = |depth: usize| format!("a = {}{}", "[".repeat(depth), "]".repeat(depth));
        let keys = |parts: usize| format!("{}a = 1", "a.".repeat(parts - 1));
        for good in [lists(DEEPEST), keys(DEEPEST)] {
            assert_eq!(read(&good).err(), None, "{good}");
        }
        let tables = format!("a = {}", "{ a.b.c = ".repeat(DEEPEST));
        let header = format!("[{}a]", "a.".repeat(200_000));
        for bad in [
            lists(DEEPEST + 2),
            keys(DEEPEST + 1),
            format!("a = {}", "[".repeat(200_000)),
            tables,
            header,
        ] {
            let error = read(&bad).expect_err("too deep");
            assert!(error.contains("more than 128"), "{error}");
        }
    }

    #[test]
    fn what_is_not_known_fails_with_its_line() {
        for text in [
            "a",
            "a = ",
            "a = 1 b = 2",
            "a = 'x",
            "a = 'x\n'",
            "a = \"\\q\"",
            "a = \"\\ud800\"",
            "a = \"\"\"x\"\"",
            "a = [1 2]",
            "a = { b = 1",
            "a = 1\na = 2",
            "a = 1\n[a]",
            "a = 1\n[a.b]\n",
            "[a]\n[a]",
            "a = [1]\n[[a.b]]",
            "[a\nb = 1",
            "a = @",
            "[]",
            "a = {}\na.b = 1\na.b = 2",
            // What is written whole is not added to.
            "a = {}\na.b = 1",
            "a = {}\n[a.b]",
            "a = { b = {}, b.c = 1 }",
            "a = { b.c = {} }\n[a.b.d]",
            "a = []\n[[a]]",
            "a = [{}]\n[a.b]",
            "[[a]]\n[a]",
            "[[a]]\nb = []\n[[a.b]]",
            "a.b = 1\n[a]",
            "[a.b]\n[a]\nb.c = 1",
            "[a]\nb.c = 1\n[a.b]",
            // A word that is no value, or nearly one.
            "a = nope",
            "a = True",
            "a = tru",
            "a = 01",
            "a = 1__0",
            "a = 1.",
            "a = .5",
            "a = 0xg",
            "a = 1.2.3",
            "a = 2026-12-3",
            "a = 2026-12-30T10",
            // Only a line's end is passed over behind a `\`.
            "a = \"\"\"x\\ y\"\"\"",
            "a = 1 # \rb = 2",
            "a = 1\rb = 2",
        ] {
            let error = read(text).expect_err(text);
            assert!(error.starts_with("line "), "{error}");
        }
        assert!(
            read("a = 1\n\nb = @")
                .expect_err("no value")
                .starts_with("line 3")
        );
    }
}
