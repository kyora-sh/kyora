use crate::data_collection::{DataCollection, data_collection};
use crate::env::{self, note, pad, println};
use crate::error::Result;
use crate::json::{self, Value};
use crate::providers::{PROVIDERS, Provider, Sessions, running_sessions};
use crate::store::{READ_TIMEOUT, Slot, list_slots, root};
use crate::sync::{LiveState, sync_live, sync_now, take_back, warn_owned};
use crate::types::{Identity, scrub};

const COLUMN: usize = 8;

struct Login {
    identity: Option<Identity>,
    slot: Option<Slot>,
    notes: Vec<String>,
}

struct Row {
    provider: &'static dyn Provider,
    login: Result<Login>,
    data: DataCollection,
}

fn read_row(provider: &'static dyn Provider) -> Row {
    let state = sync_live(provider, READ_TIMEOUT);
    if let Ok(state) = &state {
        warn_owned(provider, state);
    }
    let active = state.as_ref().ok().and_then(|state| state.active.as_ref());
    Row {
        provider,
        data: data_collection(provider.id(), active),
        login: state.map(|state| Login {
            notes: provider.notes(state.active.as_ref()),
            identity: state.active.map(|active| active.identity),
            slot: state.live,
        }),
    }
}

fn row_json(row: &Row) -> Value {
    let provider = Some(row.provider.id().name().into());
    let data = Some(row.data.json());
    Value::Object(match &row.login {
        Err(error) => json::object([
            ("provider", provider),
            ("error", Some(scrub(&error.message).into())),
            ("dataCollection", data),
        ]),
        Ok(login) => {
            let identity = login
                .identity
                .as_ref()
                .map(|identity| Value::Object(identity.shown().0));
            let slot = login.slot.as_ref();
            let owned = slot.is_some_and(Slot::is_cloud_owned);
            json::object([
                ("provider", provider),
                ("identity", Some(identity.into())),
                ("slot", Some(slot.map(|slot| slot.name.as_str()).into())),
                ("cloudOwned", owned.then_some(Value::Bool(true))),
                ("dataCollection", data),
            ])
        }
    })
}

fn print_row(row: &Row) {
    let name = pad(row.provider.id().name(), COLUMN);
    let login = match &row.login {
        Err(error) => {
            println(format!("{name} unreadable: {}", scrub(&error.message)));
            None
        }
        Ok(login) => {
            match &login.identity {
                None => println(format!(
                    "{name} not logged in: {}",
                    row.provider.login_hint()
                )),
                Some(identity) => {
                    let slot = login.slot.as_ref().map_or_else(
                        || "no slot".into(),
                        |slot| {
                            let owned = if slot.is_cloud_owned() {
                                ", kyora cloud's"
                            } else {
                                ""
                            };
                            format!("slot \"{}\"{owned}", slot.name)
                        },
                    );
                    println(format!("{name} {}  ({slot})", identity.describe()));
                }
            }
            Some(login)
        }
    };
    println(format!(
        "{} data collection: {}",
        pad("", COLUMN),
        scrub(&row.data.line)
    ));
    for message in login.iter().flat_map(|login| &login.notes) {
        note(message);
    }
}

pub fn status(json: bool) -> Result<()> {
    let rows: Vec<Row> = PROVIDERS.into_iter().map(read_row).collect();
    if rows.iter().any(|row| row.login.is_err()) {
        env::fail();
    }
    if json {
        env::print_json(&rows.iter().map(row_json).collect::<Vec<_>>());
    } else {
        rows.iter().for_each(print_row);
    }
    Ok(())
}

pub fn sync(providers: &[&dyn Provider]) -> Result<()> {
    for provider in providers {
        let name = pad(provider.id().name(), COLUMN);
        match sync_now(*provider) {
            Ok(state) => {
                println(format!("{name} {}", sync_line(*provider, &state)));
                if state.skipped.is_some() {
                    note(format!(
                        "{} uses the same login locally and may be signed out",
                        provider.label()
                    ));
                }
            }
            Err(error) if providers.len() == 1 => return Err(error),
            Err(error) => {
                env::fail();
                println(format!("{name} unreadable: {}", scrub(&error.message)));
            }
        }
    }
    Ok(())
}

fn sync_line(provider: &dyn Provider, state: &LiveState) -> String {
    let (program, id) = (env::program(), provider.id().name());
    let Some(active) = &state.active else {
        return "not logged in: nothing to sync".into();
    };
    let account = active.identity.describe();
    if !state.ambiguous.is_empty() {
        let names: Vec<String> = state
            .ambiguous
            .iter()
            .map(|name| format!("\"{name}\""))
            .collect();
        let names = names.join(", ");
        return format!(
            "{account} has the email of {names} and the token of none: not synced; `{program} {id} save <slot>` picks one"
        );
    }
    if let Some(name) = &state.skipped {
        return format!(
            "skipped \"{name}\": in use by kyora cloud; {}",
            take_back(name)
        );
    }
    if let Some(name) = &state.synced {
        return format!("synced \"{name}\": {account}");
    }
    let Some(live) = state.live.as_ref().map(|slot| slot.name.as_str()) else {
        return format!("{account} is in no slot; save it first");
    };
    if state.spent {
        format!(
            "kept \"{live}\": it holds a renewal of the live login's spent token; `{program} {id} load {live}` puts it live"
        )
    } else if state.busy {
        format!(
            "skipped \"{live}\": the slot is busy, another kyora-switch is changing it; the next sync copies it"
        )
    } else {
        format!("already current: {account}")
    }
}

pub fn doctor() -> Result<()> {
    println(format!("slots: {}", root().display()));
    for provider in PROVIDERS {
        println(format!("\n{}: {}", provider.id().name(), provider.label()));
        for location in provider.locations() {
            println(format!("  {location}"));
        }
        println(match provider.capture() {
            Err(error) => format!("  status:  unreadable: {error}"),
            Ok(None) => format!("  status:  not logged in: {}", provider.login_hint()),
            Ok(Some(live)) => format!("  status:  {}", live.identity.describe()),
        });
        println(match running_sessions(provider) {
            Sessions::Unknown(why) => format!("  running: unknown ({why})"),
            Sessions::Running(0) => "  running: no".into(),
            Sessions::Running(1) => "  running: yes (1 process)".into(),
            Sessions::Running(count) => format!("  running: yes ({count} processes)"),
        });
        println(format!("  slots:   {}", list_slots(provider.id())?.len()));
    }
    Ok(())
}
