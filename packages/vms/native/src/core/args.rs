use std::collections::VecDeque;

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Flag,
    Text,
}

/// one option of a command, as `node:util` parseArgs takes them
#[derive(Clone, Copy)]
pub struct Opt {
    pub name: &'static str,
    kind: Kind,
    short: Option<char>,
    multiple: bool,
}

pub const fn flag(name: &'static str) -> Opt {
    Opt {
        name,
        kind: Kind::Flag,
        short: None,
        multiple: false,
    }
}

pub const fn text(name: &'static str) -> Opt {
    Opt {
        name,
        kind: Kind::Text,
        short: None,
        multiple: false,
    }
}

impl Opt {
    pub const fn short(mut self, short: char) -> Self {
        self.short = Some(short);
        self
    }

    /// may be given several times; [`Values::list`] has every value
    pub const fn multiple(mut self) -> Self {
        self.multiple = true;
        self
    }
}

/// the options given, in the order they first appeared
#[derive(Debug, Default)]
pub struct Values(Vec<(&'static str, Vec<String>)>);

#[cfg_attr(
    not(test),
    expect(dead_code, reason = "used by the commands that are not native yet")
)]
impl Values {
    pub fn has(&self, name: &str) -> bool {
        self.0.iter().any(|(given, _)| *given == name)
    }

    pub fn text(&self, name: &str) -> Option<&str> {
        self.list(name)?.last().map(String::as_str)
    }

    pub fn list(&self, name: &str) -> Option<&[String]> {
        self.0
            .iter()
            .find(|(given, _)| *given == name)
            .map(|(_, values)| values.as_slice())
    }

    pub fn names(&self) -> impl Iterator<Item = &'static str> + '_ {
        self.0.iter().map(|(name, _)| *name)
    }

    fn store(&mut self, option: &Opt, value: Option<String>) {
        let index = self
            .0
            .iter()
            .position(|(name, _)| *name == option.name)
            .unwrap_or_else(|| {
                self.0.push((option.name, Vec::new()));
                self.0.len() - 1
            });
        let values = &mut self.0[index].1;
        if !option.multiple {
            values.clear();
        }
        values.extend(value);
    }
}

#[derive(Debug)]
pub struct Parsed {
    pub values: Values,
    pub positionals: Vec<String>,
}

fn unknown(raw: &str, allow_positionals: bool) -> String {
    let quoted = serde_json::Value::from(raw);
    let hint = format!(
        ". To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- {quoted}"
    );
    format!(
        "Unknown option '{raw}'{}",
        if allow_positionals { hint.as_str() } else { "" }
    )
}

/// `node:util` parseArgs in strict mode, with the messages Node words
pub fn parse(args: &[String], options: &[Opt], allow_positionals: bool) -> Result<Parsed, String> {
    let by_short = |short: char| options.iter().find(|option| option.short == Some(short));
    let mut rest: VecDeque<String> = args.iter().cloned().collect();
    let mut parsed = Parsed {
        values: Values::default(),
        positionals: Vec::new(),
    };

    let positional = |parsed: &mut Parsed, value: String| {
        if !allow_positionals {
            return Err(format!(
                "Unexpected argument '{value}'. This command does not take positional arguments"
            ));
        }
        parsed.positionals.push(value);
        Ok(())
    };

    while let Some(arg) = rest.pop_front() {
        if arg == "--" {
            for value in rest {
                positional(&mut parsed, value)?;
            }
            break;
        }

        let (option, raw, inline) = if let Some(long) = arg.strip_prefix("--") {
            // `--=x` names an option "=x" and `--=x=y` one without a name, as in Node
            let has_value = long.chars().skip(1).any(|c| c == '=');
            let equals = long.find('=').filter(|_| has_value);
            let (name, inline) = match equals {
                Some(at) => (&long[..at], Some(long[at + 1..].to_owned())),
                None => (long, None),
            };
            (
                options.iter().find(|option| option.name == name),
                format!("--{name}"),
                inline,
            )
        } else if let Some(shorts) = arg.strip_prefix('-').filter(|shorts| !shorts.is_empty()) {
            let first = shorts.chars().next().unwrap_or_default();
            let after = &shorts[first.len_utf8()..];
            let takes_value =
                |short| by_short(short).is_some_and(|option| option.kind == Kind::Text);
            if !after.is_empty() && !takes_value(first) {
                // -hvofile is -h -v -ofile
                let mut expanded = Vec::new();
                for (at, short) in shorts.char_indices() {
                    if takes_value(short) {
                        expanded.push(format!("-{}", &shorts[at..]));
                        break;
                    }
                    expanded.push(format!("-{short}"));
                }
                for arg in expanded.into_iter().rev() {
                    rest.push_front(arg);
                }
                continue;
            }
            (
                by_short(first),
                format!("-{first}"),
                (!after.is_empty()).then(|| after.to_owned()),
            )
        } else {
            positional(&mut parsed, arg)?;
            continue;
        };

        let Some(option) = option else {
            return Err(unknown(&raw, allow_positionals));
        };
        let label = match option.short {
            Some(short) => format!("-{short}, --{}", option.name),
            None => format!("--{}", option.name),
        };
        if option.kind == Kind::Flag {
            if inline.is_some() {
                return Err(format!("Option '{label}' does not take an argument"));
            }
            parsed.values.store(option, None);
            continue;
        }
        let value = match inline {
            Some(value) => value,
            None => {
                let value = rest
                    .pop_front()
                    .ok_or_else(|| format!("Option '{label} <value>' argument missing"))?;
                if value.len() > 1 && value.starts_with('-') {
                    let example = if raw.starts_with("--") {
                        format!("'{raw}=-XYZ'")
                    } else {
                        format!("'--{}=-XYZ' or '{raw}-XYZ'", option.name)
                    };
                    return Err(format!(
                        "Option '{raw}' argument is ambiguous.\nDid you forget to specify the option argument for '{raw}'?\nTo specify an option argument starting with a dash use {example}."
                    ));
                }
                value
            }
        };
        parsed.values.store(option, Some(value));
    }
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;

    const OPTIONS: &[Opt] = &[
        text("out").short('o').multiple(),
        text("env").short('e').multiple(),
        text("name"),
        flag("json"),
        flag("help").short('h'),
        flag("version").short('v'),
    ];

    fn run(args: &[&str]) -> Result<Parsed, String> {
        parse(
            &args.iter().map(|arg| arg.to_string()).collect::<Vec<_>>(),
            OPTIONS,
            true,
        )
    }

    fn given(args: &[&str]) -> (Vec<(&'static str, Vec<String>)>, Vec<String>) {
        let parsed = run(args).unwrap();
        (parsed.values.0, parsed.positionals)
    }

    const PLACE: &str = "To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- ";

    // the expected values and messages are what Node 22's parseArgs answers
    #[test]
    fn refuses_with_nodes_messages() {
        for (args, raw) in [
            (&["--nope"][..], "--nope"),
            (&["-x"], "-x"),
            (&["-hx"], "-x"),
            (&["--=x"], "--=x"),
            (&["--=x=y"], "--"),
            (&["---"], "---"),
            (&["--nope=3"], "--nope"),
            (&["-h=1"], "-="),
            (&["--no-json"], "--no-json"),
            (&["-é"], "-é"),
        ] {
            assert_eq!(
                run(args).unwrap_err(),
                format!("Unknown option '{raw}'. {PLACE}\"{raw}\""),
                "{args:?}"
            );
        }
        assert_eq!(
            run(&["--name"]).unwrap_err(),
            "Option '--name <value>' argument missing"
        );
        assert_eq!(
            run(&["-e"]).unwrap_err(),
            "Option '-e, --env <value>' argument missing"
        );
        assert_eq!(
            run(&["--json=1"]).unwrap_err(),
            "Option '--json' does not take an argument"
        );
        assert_eq!(
            run(&["--name", "--json"]).unwrap_err(),
            "Option '--name' argument is ambiguous.\nDid you forget to specify the option argument for '--name'?\nTo specify an option argument starting with a dash use '--name=-XYZ'."
        );
        assert_eq!(
            run(&["-o", "-h"]).unwrap_err(),
            "Option '-o' argument is ambiguous.\nDid you forget to specify the option argument for '-o'?\nTo specify an option argument starting with a dash use '--out=-XYZ' or '-o-XYZ'."
        );
        let args = ["x".to_owned()];
        assert_eq!(
            parse(&args, OPTIONS, false).unwrap_err(),
            "Unexpected argument 'x'. This command does not take positional arguments"
        );
        assert_eq!(
            parse(&["--nope".to_owned()], OPTIONS, false).unwrap_err(),
            "Unknown option '--nope'"
        );
    }

    #[test]
    fn reads_values_as_node_does() {
        let values = |list: &[&str]| {
            list.iter()
                .map(|value| value.to_string())
                .collect::<Vec<_>>()
        };
        assert_eq!(
            given(&["-ofile", "-hv"]),
            (
                vec![
                    ("out", values(&["file"])),
                    ("help", vec![]),
                    ("version", vec![])
                ],
                vec![]
            )
        );
        assert_eq!(
            given(&["-hofile"]),
            (vec![("help", vec![]), ("out", values(&["file"]))], vec![])
        );
        assert_eq!(
            given(&["-he", "K=V", "x"]),
            (
                vec![("help", vec![]), ("env", values(&["K=V"]))],
                values(&["x"])
            )
        );
        assert_eq!(given(&["--name="]), (vec![("name", values(&[""]))], vec![]));
        assert_eq!(
            given(&["--name", ""]),
            (vec![("name", values(&[""]))], vec![])
        );
        assert_eq!(
            given(&["--name", "-"]),
            (vec![("name", values(&["-"]))], vec![])
        );
        assert_eq!(
            given(&["--name", "a", "--name", "b"]),
            (vec![("name", values(&["b"]))], vec![])
        );
        assert_eq!(
            given(&["-e", "A=1", "--env=B=2"]),
            (vec![("env", values(&["A=1", "B=2"]))], vec![])
        );
        assert_eq!(given(&["-"]), (vec![], values(&["-"])));
        assert_eq!(
            given(&["a", "--", "-b", "--json"]),
            (vec![], values(&["a", "-b", "--json"]))
        );
        let parsed = run(&["-e", "A=1", "-e", "B=2"]).unwrap().values;
        assert_eq!(
            (parsed.text("env"), parsed.list("env").map(<[String]>::len)),
            (Some("B=2"), Some(2))
        );
        assert_eq!(given(&["-h-x"]), (vec![("help", vec![])], values(&["-x"])));
    }
}
