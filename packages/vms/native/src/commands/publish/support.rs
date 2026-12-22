use super::is_word;
use crate::commands::images::js::trim;
use crate::commands::vms::sandbox::{rows, shown};
use crate::core::args::{Opt, Values, flag, parse, text};
use crate::core::client::{Api, SHORT};
use crate::core::config;
use crate::core::output::{Error, Result, print, print_json, println};
use reqwest::Method;
use serde_json::{Value, json};

const HELP: &str = include_str!("support.txt");
const CATEGORIES: [&str; 5] = ["general", "billing", "spend_limit", "abuse", "bug"];

const OPTIONS: &[Opt] = &[
    text("subject"),
    text("category"),
    text("message"),
    text("before"),
    flag("json"),
    flag("help").short('h'),
];

struct Ask {
    path: String,
    /// what a POST sends; without it, it is a GET
    body: Option<Value>,
}

/// what the words ask for; None when they are not used as the help says
fn ask(words: &[&str], values: &Values) -> Option<Ask> {
    let is_text =
        |text: &str, most: usize| !trim(text).is_empty() && text.encode_utf16().count() <= most;
    let (action, id) = match words {
        [action @ ("new" | "ls")] => (*action, None),
        [action @ ("show" | "reply"), id] if id.strip_prefix("sup_").is_some_and(is_word) => {
            (*action, Some(*id))
        }
        _ => return None,
    };
    let (subject, category) = (values.text("subject"), values.text("category"));
    let titled = if action == "new" {
        subject.is_some_and(|subject| is_text(subject, 200))
            && CATEGORIES.contains(&category.unwrap_or("general"))
    } else {
        subject.is_none() && category.is_none()
    };
    let message = values.text("message");
    let worded = if matches!(action, "new" | "reply") {
        message.is_some_and(|message| is_text(message, 10_000))
    } else {
        message.is_none()
    };
    let before = values.text("before");
    let paged = before.is_none_or(|before| {
        let is_number = !before.is_empty() && before.bytes().all(|byte| byte.is_ascii_digit());
        let number = before.parse().unwrap_or(0.0);
        action == "show" && is_number && (1.0..=2_147_483_647.0).contains(&number)
    });
    if !(titled && worded && paged) {
        return None;
    }

    let mut path = "/v1/support/tickets".to_owned();
    if let Some(id) = id {
        path += &format!("/{id}");
    }
    if action == "reply" {
        path += "/messages";
    }
    if let Some(before) = before {
        path += &format!("?before_message={before}");
    }
    let body = match action {
        "new" => Some(json!({
            "subject": subject,
            "category": category.unwrap_or("general"),
            "message": message,
        })),
        "reply" => Some(json!({ "message": message })),
        _ => None,
    };
    Some(Ask { path, body })
}

fn line(ticket: &Value) -> String {
    ["id", "status", "category", "subject"]
        .map(|name| shown(ticket, name))
        .join("  ")
}

fn show(ticket: &Value) {
    for message in rows(ticket, "messages") {
        let author = match &message["authorId"] {
            Value::Null => "deleted user".to_owned(),
            _ => shown(&message, "authorId"),
        };
        println(format_args!(
            "\n{} ({author}), {}\n{}",
            shown(&message, "authorKind"),
            shown(&message, "createdAt"),
            shown(&message, "body")
        ));
    }
    let has_older = match &ticket["nextMessageBefore"] {
        Value::Null | Value::Bool(false) => false,
        Value::Number(before) => before.as_f64() != Some(0.0),
        Value::String(before) => !before.is_empty(),
        _ => true,
    };
    if has_older {
        println(format_args!(
            "Older messages: kyora support show {} --before {}",
            shown(ticket, "id"),
            shown(ticket, "nextMessageBefore")
        ));
    }
}

pub async fn main(args: &[String]) -> Result<i32> {
    let api = Api::new(&config::load()?);
    let parsed = parse(args, OPTIONS, true).map_err(Error::failed)?;
    if parsed.values.has("help") {
        print(HELP);
        return Ok(0);
    }
    let words: Vec<&str> = parsed.positionals.iter().map(String::as_str).collect();
    let ask = ask(&words, &parsed.values).ok_or_else(|| Error::failed(HELP.trim_end()))?;
    let method = if ask.body.is_some() {
        Method::POST
    } else {
        Method::GET
    };
    let mut request = api.request("support", method, ask.path).timeout(SHORT);
    if let Some(body) = ask.body {
        request = request.body_json(body);
    }
    let answer: Value = request.json().await?;
    if parsed.values.has("json") {
        print_json(&answer);
    } else if let Some(tickets) = answer.get("tickets") {
        let tickets = tickets.as_array();
        let tickets = tickets.ok_or_else(|| Error::failed("support: the answer has no tickets"))?;
        if tickets.is_empty() {
            println("No support tickets.");
        }
        for ticket in tickets {
            println(line(ticket));
        }
    } else {
        let ticket = answer.get("ticket").filter(|ticket| !ticket.is_null());
        let ticket = ticket.ok_or_else(|| Error::failed("support: the answer has no ticket"))?;
        println(line(ticket));
        if words.first() == Some(&"show") {
            show(ticket);
        }
    }
    Ok(0)
}
