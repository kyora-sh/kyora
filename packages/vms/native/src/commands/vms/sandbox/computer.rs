use super::{is, shown, write_file};
use crate::commands::vms::stream::{Stream, write_out};
use crate::commands::vms::transfer::local;
use crate::commands::vms::{Ctx, usage};
use crate::core::client::{LONG, detail, sandbox_path};
use crate::core::names::resolve_target;
use crate::core::output::{Error, Result, note, print_json, println};
use crate::core::units::{
    base64_decoded, format_bytes, js_number, json_number, positive_int, quoted,
};
use kyora_switch::json::{number, stringify};
use reqwest::header::HeaderMap;
use reqwest::{Method, Response};
use serde_json::{Map, Value, json};

const ACTIONS: &str = "screenshot | zoom x0 y0 x1 y1 | left_click|right_click|middle_click|double_click|triple_click [x y]
  | left_click_drag x0 y0 x1 y1 | mouse_move x y | left_mouse_down|left_mouse_up [x y] | cursor_position
  | scroll up|down|left|right amount [x y] | type text… | key combo… | hold_key combo seconds | wait seconds | info";

type Action = Map<String, Value>;

fn is_digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit())
}

/// `--region x,y,w,h` as a zoom's region, x0 y0 x1 y1
fn region(given: &str) -> Result<Value> {
    let parts: Vec<&str> = given.split(',').map(str::trim).collect();
    if parts.len() != 4 || !parts.iter().all(|part| is_digits(part)) {
        return Err(usage(format!(
            "--region takes x,y,width,height, e.g. 0,0,640,400, not {}",
            quoted(given)
        )));
    }
    let at = |index: usize| js_number(parts[index]);
    let (x, y, width, height) = (at(0), at(1), at(2), at(3));
    if width == 0.0 || height == 0.0 {
        return Err(usage("--region needs a width and a height above 0"));
    }
    Ok([x, y, x + width, y + height]
        .map(json_number)
        .to_vec()
        .into())
}

fn scale(given: &str) -> Result<Value> {
    let scale = js_number(given);
    if !(0.1..=1.0).contains(&scale) {
        return Err(usage(format!(
            "--scale takes a factor from 0.1 to 1, not {}",
            quoted(given)
        )));
    }
    Ok(json_number(scale))
}

fn pixel(given: &str, what: &str) -> Result<Value> {
    if !is_digits(given) {
        return Err(usage(format!(
            "{what} must be a whole number of pixels, not {}",
            quoted(given)
        )));
    }
    Ok(json_number(js_number(given)))
}

fn seconds(given: &str, what: &str) -> Result<Value> {
    let seconds = js_number(given);
    if given.trim().is_empty() || !seconds.is_finite() || seconds < 0.0 {
        return Err(usage(format!(
            "{what} takes seconds, e.g. 1.5, not {}",
            quoted(given)
        )));
    }
    Ok(json_number(seconds))
}

fn point(x: &str, y: &str, name: &str) -> Result<Value> {
    Ok(vec![
        pixel(x, &format!("{name} x"))?,
        pixel(y, &format!("{name} y"))?,
    ]
    .into())
}

fn miscounted(action: &str, takes: &str, args: &[&str]) -> Error {
    usage(format!("{action} takes {takes}, got {}", args.len()))
}

/// the action's own arguments, as the API takes them
fn arguments(name: &str, args: &[&str]) -> Result<Action> {
    let mut action = Map::new();
    action.insert("action".into(), name.into());
    let mut set = |field: &str, value: Value| {
        action.insert(field.to_owned(), value);
    };
    match (name, args) {
        ("screenshot" | "cursor_position" | "info", []) => {}
        ("screenshot" | "cursor_position" | "info", _) => {
            return Err(miscounted(name, "0 arguments", args));
        }
        ("zoom", [x0, y0, x1, y1]) => {
            let from = pixel(x0, "x0 y0 x")?;
            let region = vec![
                from,
                pixel(y0, "x0 y0 y")?,
                pixel(x1, "x1 y1 x")?,
                pixel(y1, "x1 y1 y")?,
            ];
            set("region", region.into());
        }
        ("left_click_drag", [x0, y0, x1, y1]) => {
            set("start_coordinate", point(x0, y0, "start")?);
            set("coordinate", point(x1, y1, "end")?);
        }
        ("zoom" | "left_click_drag", _) => return Err(miscounted(name, "4 arguments", args)),
        ("mouse_move", [x, y]) => set("coordinate", point(x, y, "coordinate")?),
        ("mouse_move", _) => return Err(miscounted(name, "2 arguments", args)),
        ("scroll", [direction, amount, at @ ..]) if matches!(at.len(), 0 | 2) => {
            if !matches!(*direction, "up" | "down" | "left" | "right") {
                return Err(usage(format!(
                    "scroll goes up, down, left or right, not {}",
                    quoted(direction)
                )));
            }
            set("scroll_direction", (*direction).into());
            set("scroll_amount", pixel(amount, "scroll amount")?);
            if let [x, y] = at {
                set("coordinate", point(x, y, "coordinate")?);
            }
        }
        ("scroll", _) => return Err(miscounted(name, "2 or 4 arguments", args)),
        ("type", []) => {
            return Err(usage(
                "type needs the text to type, e.g. kyora vms computer <id> type \"hello world\"",
            ));
        }
        ("key", []) => {
            return Err(usage(
                "key needs a key or combination, e.g. ctrl+l or Return",
            ));
        }
        ("type" | "key", words) => set("text", words.join(" ").into()),
        ("hold_key", [combo, held]) => {
            set("text", (*combo).into());
            set("duration", seconds(held, "hold_key")?);
        }
        ("hold_key", _) => return Err(miscounted(name, "2 arguments", args)),
        ("wait", [waited]) => set("duration", seconds(waited, "wait")?),
        ("wait", _) => return Err(miscounted(name, "1 argument", args)),
        (name, args) if is_click(name) || matches!(name, "left_mouse_down" | "left_mouse_up") => {
            match args {
                [] => {}
                [x, y] => set("coordinate", point(x, y, "coordinate")?),
                _ => return Err(miscounted(name, "0 or 2 arguments", args)),
            }
        }
        _ => {
            return Err(usage(format!(
                "unknown action {}; one of\n  {ACTIONS}",
                quoted(name)
            )));
        }
    }
    Ok(action)
}

fn is_click(name: &str) -> bool {
    matches!(
        name,
        "left_click" | "right_click" | "middle_click" | "double_click" | "triple_click"
    )
}

#[derive(Default)]
struct Options<'a> {
    /// keys held for a click, a drag or a scroll
    modifiers: Option<&'a str>,
    repeat: Option<u64>,
    /// a screenshot after the action
    screenshot: bool,
    scale: Option<Value>,
}

/// `computer <id> <action> [args…]` as the action the API takes
fn action(name: &str, args: &[&str], options: Options) -> Result<Action> {
    let mut action = arguments(name, args)?;
    if let Some(repeat) = options.repeat.filter(|_| name == "key") {
        action.insert("repeat".into(), repeat.into());
    }
    if let Some(modifiers) = options.modifiers {
        if !is_click(name) && !matches!(name, "left_click_drag" | "scroll") {
            return Err(usage("--modifiers goes with a click, a drag or a scroll"));
        }
        action.insert("text".into(), modifiers.into());
    }
    if options.repeat.is_some() && name != "key" {
        return Err(usage("--repeat goes with key"));
    }
    let captures = matches!(name, "screenshot" | "zoom");
    let shoots = options.screenshot && !captures && name != "info";
    if shoots {
        action.insert("screenshot".into(), true.into());
    }
    if let Some(scale) = options.scale {
        if !captures && !shoots {
            return Err(usage(
                "--scale goes with a screenshot (screenshot, zoom or --screenshot)",
            ));
        }
        action.insert("scale".into(), scale);
    }
    Ok(action)
}

/// the one `-o` given, if any
fn out<'a>(ctx: &'a Ctx, verb: &str) -> Result<Option<&'a str>> {
    match ctx.values.list("out").unwrap_or_default() {
        [] => Ok(None),
        [out] => Ok(Some(out)),
        _ => Err(usage(format!("{verb} takes one -o"))),
    }
}

/// writes the PNG where `-o` says, `-` being stdout, or else here, named after the sandbox and the time; the path it went to
async fn save(png: &[u8], out: Option<&str>, id: &str) -> Result<String> {
    if out == Some("-") {
        write_out(Stream::Stdout, png);
        return Ok("-".into());
    }
    let named = || {
        format!(
            "{id}-{}.png",
            jiff::Timestamp::now().strftime("%Y%m%d-%H%M%S")
        )
    };
    let path = local(
        &out.filter(|out| !out.is_empty())
            .map_or_else(named, str::to_owned),
    )?;
    write_file(&path, png).await?;
    Ok(path.display().to_string())
}

/// `1280x800 PNG (of a 2560x1600 screen), 1.2 MB → /here/shot.png`
fn described(image: &Value, screen: &Value, bytes: usize, path: &str) -> String {
    let size = |value: &Value| {
        let side = |name: &str| value[name].as_f64().unwrap_or(0.0);
        (side("width"), side("height"))
    };
    let (width, height) = size(image);
    let scaled = if screen.is_object() && size(screen) != (width, height) {
        format!(
            " (of a {}x{} screen)",
            shown(screen, "width"),
            shown(screen, "height")
        )
    } else {
        String::new()
    };
    let place = if path == "-" {
        String::new()
    } else {
        format!(" → {path}")
    };
    format!(
        "{}x{} PNG{scaled}, {}{place}",
        number(width),
        number(height),
        format_bytes(bytes as u64)
    )
}

async fn act(ctx: &Ctx, label: String, id: &str, action: Action, png: bool) -> Result<Response> {
    let request = ctx
        .api
        .request(
            label,
            Method::POST,
            format!("{}/computer", sandbox_path(id)),
        )
        .body_json(action.into())
        .timeout(LONG);
    let request = if png {
        request.header("accept", "image/png")
    } else {
        request
    };
    request.send().await
}

/// saves the sandbox's screen, or a region of it, and prints where it went
pub async fn screenshot(ctx: &Ctx) -> Result<i32> {
    let [id, extra] = ctx.positionals().map(super::filled);
    let id = id.filter(|_| extra.is_none()).ok_or_else(|| {
        usage("usage: kyora vms screenshot <id> [-o file.png] [--region x,y,w,h] [--scale F]")
    })?;
    let out = out(ctx, "screenshot")?;
    let id = resolve_target(&ctx.api, id).await?;
    let mut action = Map::new();
    match ctx
        .values
        .text("region")
        .filter(|region| !region.is_empty())
    {
        Some(given) => {
            action.insert("action".into(), "zoom".into());
            action.insert("region".into(), region(given)?);
        }
        None => {
            action.insert("action".into(), "screenshot".into());
        }
    }
    if let Some(given) = ctx.values.text("scale") {
        action.insert("scale".into(), scale(given)?);
    }
    let label = format!("screenshot of {id}");
    let response = act(ctx, label.clone(), &id, action, true).await?;
    let size = |headers: &HeaderMap, of: &str| {
        let side = |name: &str| {
            let given = headers
                .get(format!("x-kyora-{of}-{name}"))
                .and_then(|value| value.to_str().ok())
                .map_or(0.0, js_number);
            json_number(if given.is_nan() { 0.0 } else { given })
        };
        json!({ "width": side("width"), "height": side("height") })
    };
    let (image, screen) = (
        size(response.headers(), "image"),
        size(response.headers(), "screen"),
    );
    let png = response.bytes().await.map_err(|error| {
        Error::failed(format!(
            "{label}: the answer could not be read ({})",
            detail(&error)
        ))
    })?;
    let path = save(&png, out, &id).await?;
    if !ctx.json {
        if path != "-" {
            println(&path);
        }
        note(described(&image, &screen, png.len(), &path));
    } else if path != "-" {
        print_json(&json!({
            "path": path,
            "width": image["width"],
            "height": image["height"],
            "bytes": png.len(),
            "screen": screen,
        }));
    }
    Ok(0)
}

/// one action on the sandbox's desktop; prints what it says, such as the cursor or an image's path
pub async fn computer(ctx: &Ctx) -> Result<i32> {
    let words: Vec<&str> = ctx
        .positionals
        .iter()
        .skip(2)
        .chain(ctx.tail.iter().flatten())
        .map(String::as_str)
        .collect();
    let [Some(id), Some(name)] = ctx.positionals().map(super::filled) else {
        return Err(usage(
            "usage: kyora vms computer <id> <action> [args…], e.g. computer <id> left_click 640 400",
        ));
    };
    let out = out(ctx, "computer")?;
    let given = |name: &str| ctx.values.text(name);
    let options = Options {
        modifiers: given("modifiers"),
        repeat: given("repeat")
            .map(|repeat| positive_int(repeat, "--repeat"))
            .transpose()?,
        screenshot: ctx.values.has("screenshot"),
        scale: given("scale").map(scale).transpose()?,
    };
    let action = action(name, &words, options)?;
    let id = resolve_target(&ctx.api, id).await?;
    let label = format!("computer {name} in {id}");
    let response = act(ctx, label.clone(), &id, action, false).await?;
    let mut result: Value = crate::core::client::read_json(&label, response, None).await?;

    let blocks = super::rows(&result, "content");
    let is_image = |block: &Value| block["type"] == "image";
    let mut path = None;
    if let Some(image) = blocks.iter().find(|block| is_image(block)) {
        let png = image["source"]["data"]
            .as_str()
            .map(base64_decoded)
            .ok_or_else(|| Error::failed(format!("{label}: the screenshot could not be read")))?;
        let saved = save(&png, out, &id).await?;
        if !ctx.json {
            note(described(
                &result["image"],
                &result["screen"],
                png.len(),
                &saved,
            ));
        }
        path = Some(saved);
    } else if out.is_some_and(|out| !out.is_empty()) {
        note("-o: this action made no screenshot (add --screenshot)");
    }
    if ctx.json {
        // the answer as the API gave it, a saved image's data swapped for where it went
        for block in result["content"].as_array_mut().into_iter().flatten() {
            if let Some(path) = path.as_ref().filter(|_| is_image(block)) {
                *block = json!({ "type": "image", "path": path });
            }
        }
        print_json(&result);
        return Ok(0);
    }
    if result["cursor"].is_object() {
        println(format_args!(
            "{} {}",
            shown(&result["cursor"], "x"),
            shown(&result["cursor"], "y")
        ));
    } else if result["desktop"].is_object() || is(&result, "desktop") {
        let said = blocks.iter().find(|block| block["type"] == "text");
        println(
            said.and_then(|block| block["text"].as_str())
                .map_or_else(|| stringify(&result["desktop"], 0), str::to_owned),
        );
    }
    if let Some(path) = path.filter(|path| path != "-") {
        println(path);
    }
    Ok(0)
}
