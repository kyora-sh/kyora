/// `--` can escape a sandbox name as well as mark a remote command
pub fn sandbox_args(
    verb: &str,
    mut positionals: Vec<String>,
    tail: Option<Vec<String>>,
) -> (Vec<String>, Option<Vec<String>>) {
    let Some(mut tail) = tail else {
        return (positionals, None);
    };
    match verb {
        "create" | "attach" | "ls" | "rm" | "rename" | "ttl" | "network" | "push" | "pull"
        | "screenshot" | "share" | "desktop" | "snapshot" | "snapshots" | "restore" => {
            positionals.append(&mut tail);
            (positionals, None)
        }
        "exec" | "shell" | "computer" if positionals.is_empty() => {
            let mut args = tail.split_off(tail.len().min(if verb == "computer" { 2 } else { 1 }));
            if args.first().is_some_and(|arg| arg == "--") {
                args.remove(0);
            }
            let args = (verb != "shell" || !args.is_empty()).then_some(args);
            (tail, args)
        }
        _ => (positionals, Some(tail)),
    }
}

#[cfg(test)]
mod tests {
    use super::sandbox_args;

    #[test]
    fn a_double_dash_escapes_a_name_or_starts_a_command() {
        let list = |text: &str| {
            text.split_whitespace()
                .map(str::to_owned)
                .collect::<Vec<_>>()
        };
        for (verb, positionals, tail, expected) in [
            ("rm", "a", Some("-b c"), ("a -b c", None)),
            ("run", "", Some("make all"), ("", Some("make all"))),
            ("exec", "a", Some("ls"), ("a", Some("ls"))),
            ("exec", "", Some("-a -- ls -l"), ("-a", Some("ls -l"))),
            ("exec", "", Some("-a"), ("-a", Some(""))),
            ("shell", "", Some("-a"), ("-a", None)),
            (
                "computer",
                "",
                Some("-a type -- -n"),
                ("-a type", Some("-n")),
            ),
            ("exec", "a ls", None, ("a ls", None)),
        ] {
            let (names, command) = sandbox_args(verb, list(positionals), tail.map(list));
            assert_eq!(
                (names, command),
                (list(expected.0), expected.1.map(list)),
                "{verb} {positionals} -- {tail:?}"
            );
        }
    }
}
