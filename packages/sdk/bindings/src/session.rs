use crate::{
    Host, Message, Output, Placed, Problem, Reading, args,
    host::{Ask, Line, Source, hidden},
    process::{Local, PerProcess, process},
};
use bytes::Bytes;
use futures::{FutureExt, StreamExt, future::BoxFuture};
use kyora::{
    Answer, Body, CallOptions, CancellationToken, Client, ExecOptions, Input, UploadOptions,
    bindings::{
        Cleanups, Command, Destination, Exited, Output as Sink, Seen, Setup, Stdio, Subject,
        Waiting,
    },
};
use reqwest::{Certificate, ClientBuilder, Proxy};
use serde_json::{json, value::RawValue};
use std::{panic::AssertUnwindSafe, sync::Arc};

const JSON: &str = "application/json";

/// the bytes that go with a call
pub enum Given {
    Nothing,
    Bytes(Bytes),
    /// A number of the host's own choice, for which it is asked chunk by chunk. It is asked to close
    /// it in any case, unless `start` itself fails.
    Source(u64),
}

struct Settings {
    config: args::Config,
    roots: Vec<Certificate>,
}

struct Connected {
    client: Client,
    cleanups: Cleanups,
}

/// A client's settings, and its connections in this process. A fork's child makes its own.
pub struct Session {
    settings: Settings,
    connected: PerProcess<Connected>,
}

impl Session {
    /// `config` is JSON, `roots` are certificates in PEM
    pub fn new(config: &[u8], roots: Option<&[u8]>) -> Result<Self, Problem> {
        let config = args::read("config", config)?;
        let roots = roots.map(Certificate::from_pem_bundle).transpose();
        let session = Self {
            settings: Settings {
                config,
                roots: roots
                    .map_err(|_| Problem::internal("invalid certificates"))?
                    .unwrap_or_default(),
            },
            connected: PerProcess::new(),
        };
        session.connected()?;
        Ok(session)
    }

    fn connected(&self) -> Result<&Connected, Problem> {
        let process = process()?;
        self.connected.get_or_try_init(|| {
            let setup = Setup {
                http: self.settings.http()?,
                fetch: None,
                limits: self.settings.config.limits(),
            };
            Ok(Connected {
                client: Client::with_setup(self.settings.config.client(), setup)?,
                cleanups: process.cleanups.under(),
            })
        })
    }

    /// Starts one of the methods in the crate's table. It fails only when the arguments are not what
    /// that method takes. Whatever else goes wrong comes with `Ended`.
    pub fn start(
        &self,
        method: &str,
        args: Bytes,
        given: Given,
        host: Arc<dyn Host>,
    ) -> Result<Call, Problem> {
        let handle = &process()?.handle;
        let connected = self.connected()?;
        let cleanups = connected.cleanups.under();
        let line = Line::new(host, cleanups.clone(), handle.clone());
        let fetch = self.settings.config.fetch.then(|| line.fetch());
        let cancel = CancellationToken::new();
        let options: args::Options = args::read("options", &args)?;
        let work = Work {
            client: connected.client.branch(fetch, cleanups),
            line: line.clone(),
            args,
            call: options.call(cancel.clone()),
        };
        let work = work.start(method, given)?;
        let ending = line.clone();
        handle.spawn(async move {
            // what the panic says could have a token in it
            let ended = AssertUnwindSafe(work).catch_unwind().await;
            let ended = ended.unwrap_or_else(|_| Err(Problem::internal("the native code failed")));
            if !matches!(ended, Ok(Output::Stream { .. })) {
                ending.owe_sources();
            }
            ending.host().post(Message::Ended(ended));
        });
        Ok(Call(Local::new(Started { cancel, line })))
    }

    /// Posts `Settled` once the cleanups that ended calls have left behind by now are through. Each
    /// has a limit of its own.
    pub fn settled(&self, host: Arc<dyn Host>) {
        match (process(), self.connected.get()) {
            (Ok(process), Some(connected)) => {
                let cleanups = connected.cleanups.clone();
                process.handle.spawn(async move {
                    cleanups.settled().await;
                    host.post(Message::Settled);
                });
            }
            _ => host.post(Message::Settled),
        }
    }
}

impl Settings {
    fn http(&self) -> Result<ClientBuilder, Problem> {
        let mut http = ClientBuilder::new()
            .no_proxy()
            .tls_built_in_root_certs(self.config.built_in_roots);
        for root in &self.roots {
            http = http.add_root_certificate(root.clone());
        }
        if let Some(proxy) = &self.config.proxy {
            let proxy = Proxy::all(proxy).map_err(|_| Problem::internal("invalid proxy"))?;
            http = http.proxy(proxy);
        }
        Ok(http)
    }
}

struct Started {
    cancel: CancellationToken,
    line: Line,
}

/// A call that runs. Dropping it changes nothing.
pub struct Call(Local<Started>);

impl Call {
    /// From any thread and any number of times. The call still ends through `Ended`. It ends a
    /// stream that the call has opened too.
    pub fn cancel(&self) {
        if let Some(started) = self.0.get() {
            started.cancel.cancel();
        }
    }
    /// Posts `Settled` to the call's host once the cleanups of this call are through. Ask when it
    /// has ended and its output is taken or dropped.
    pub fn settled(&self) {
        if let Some(started) = self.0.get() {
            started.line.settled(started.line.host().clone());
        }
    }
}

type Ended = BoxFuture<'static, Result<Output, Problem>>;

struct Work {
    client: Client,
    line: Line,
    args: Bytes,
    call: CallOptions,
}

impl Work {
    /// reads the arguments now and does the rest later
    fn start(self, method: &str, given: Given) -> Result<Ended, Problem> {
        match method {
            "request" => self.request(given),
            "open" => self.open(given),
            "delete" => self.delete(),
            "create" => self.create(false),
            "restore" => self.create(true),
            "snapshot" => self.snapshot(),
            "wait" => self.wait(),
            "exec" => self.exec(),
            "upload" => self.upload(given),
            "download" => self.download(),
            _ => Err(Problem::internal("unknown method")),
        }
    }

    fn read<'a, T: serde::Deserialize<'a>>(&'a self) -> Result<T, Problem> {
        args::read("arguments", &self.args)
    }

    fn json(&self, body: &RawValue) -> Bytes {
        self.args.slice_ref(body.get().as_bytes())
    }

    fn source(&self, id: u64) -> Source {
        Source::new(id, &self.line)
    }

    fn input(&self, given: Given) -> Result<(String, Input), Problem> {
        let request: args::Request<'_> = self.read()?;
        let mut input = Input {
            path: request.path,
            query: request.query,
            content_type: request.content_type,
            ..Default::default()
        };
        input.body = match given {
            Given::Bytes(bytes) => Some(Body::Bytes(bytes)),
            Given::Source(id) => Some(Body::stream(self.source(id).chunks())),
            Given::Nothing => match request.body {
                Some(body) => {
                    input.content_type.get_or_insert_with(|| JSON.into());
                    Some(Body::Bytes(self.json(body)))
                }
                None => None,
            },
        };
        Ok((request.operation, input))
    }

    fn request(self, given: Given) -> Result<Ended, Problem> {
        let (operation, input) = self.input(given)?;
        Ok(Box::pin(async move {
            let Self { client, call, .. } = self;
            let reply = client.bindings().reply(&operation, input, call).await?;
            Ok(Output::Answer {
                status: reply.status,
                headers: reply.headers,
                body: reply.body,
            })
        }))
    }

    fn open(self, given: Given) -> Result<Ended, Problem> {
        let (operation, input) = self.input(given)?;
        Ok(Box::pin(async move {
            let answer = self.client.call(&operation, input, self.call).await?;
            let Answer::Stream {
                status,
                headers,
                body,
            } = answer
            else {
                return Err(Problem::internal("this operation has no stream"));
            };
            let body = body.map(|chunk| chunk.map_err(Problem::from));
            Ok(Output::Stream {
                status,
                headers,
                body: Reading::new(body, &self.line),
            })
        }))
    }

    fn delete(self) -> Result<Ended, Problem> {
        let (operation, input) = self.input(Given::Nothing)?;
        Ok(Box::pin(async move {
            let Self { client, call, .. } = self;
            let deleted = client.bindings().deleted(&operation, input, call).await?;
            Ok(Output::Deleted(deleted))
        }))
    }

    fn waiting(&self) -> Result<Waiting<'static>, Problem> {
        let waiting: args::Waiting = self.read()?;
        let line = self.line.clone();
        Ok(Waiting {
            call: self.call.clone(),
            interval: waiting.interval_ms,
            idempotency_key: waiting.idempotency_key,
            wait: waiting.wait,
            report: waiting.report.then(|| {
                Box::new(move |event| {
                    let line = line.clone();
                    async move { line.done(Ask::Report(event)).await }.boxed()
                }) as _
            }),
        })
    }

    fn create(self, restore: bool) -> Result<Ended, Problem> {
        let create: args::Create<'_> = self.read()?;
        let (body, seconds) = (self.json(create.body), create.seconds);
        let waiting = self.waiting()?;
        Ok(Box::pin(async move {
            let kyora = self.client.bindings();
            let owed = match restore {
                true => kyora.restore(body, seconds, waiting).await?,
                false => kyora.create(body, seconds, waiting).await?,
            };
            Ok(Output::Sandbox(Placed::new(owed)))
        }))
    }

    fn snapshot(self) -> Result<Ended, Problem> {
        let snapshot: args::Snapshot<'_> = self.read()?;
        let (sandbox, body) = (snapshot.sandbox, self.json(snapshot.body));
        let waiting = self.waiting()?;
        Ok(Box::pin(async move {
            let taken = self.client.bindings().snapshot(&sandbox, body, waiting);
            Ok(Output::Json(taken.await?.body))
        }))
    }

    fn wait(self) -> Result<Ended, Problem> {
        let wait: args::Wait<'_> = self.read()?;
        let subject = match (wait.id, wait.seen) {
            (Some(id), None) => Subject::Id(id),
            (None, Some(seen)) => Subject::Seen(Seen {
                body: self.json(seen.body),
                id: seen.id,
                status: seen.status,
            }),
            _ => return Err(Problem::internal("a wait takes an id or a sandbox")),
        };
        let waiting = self.waiting()?;
        Ok(Box::pin(async move {
            let running = self.client.bindings().wait(subject, waiting).await?;
            Ok(Output::Json(running.body))
        }))
    }

    fn exec(self) -> Result<Ended, Problem> {
        let exec: args::Exec<'_> = self.read()?;
        let command = match (exec.run, exec.attach) {
            (Some(run), None) => Command::Run {
                body: self.json(run.body),
                key: run.key,
                stdin: run.stdin,
            },
            (None, Some(id)) => Command::Attach(id),
            _ => {
                return Err(Problem::internal(
                    "an exec runs a command or attaches to one",
                ));
            }
        };
        let sandbox = exec.sandbox;
        let options = ExecOptions {
            call: self.call.clone(),
            max_output_bytes: exec.max_output_bytes,
            reattach_window: exec.reattach_window_ms,
            idle: exec.idle_ms,
            cancel_on_abort: exec.cancel_on_abort,
            from: exec.from,
        };
        let line = self.line.clone();
        let output = exec.output.map(|counts| Sink {
            queued: counts == args::Counts::Taken,
            write: Box::new(move |stdio: Stdio, data| {
                let line = line.clone();
                async move { line.done(Ask::Output(stdio, data.into())).await }.boxed()
            }),
        });
        Ok(Box::pin(async move {
            let kyora = self.client.bindings();
            let Exited {
                exit,
                stdout,
                stderr,
                truncated,
                exec_id,
                key,
            } = kyora.exec(&sandbox, command, options, output).await?;
            Ok(Output::Exited {
                data: json!({"exit": exit, "truncated": truncated, "execId": exec_id, "key": key}),
                stdout,
                stderr,
            })
        }))
    }

    fn upload(self, given: Given) -> Result<Ended, Problem> {
        let upload: args::Upload = self.read()?;
        let options = UploadOptions {
            call: self.call.clone(),
            content_type: upload.content_type,
            dest: upload.dest,
        };
        let place = (upload.sandbox, upload.bucket, upload.key);
        if !matches!(&place, (Some(_), None, None) | (None, Some(_), Some(_))) {
            return Err(Problem::internal("an upload goes to a sandbox or to a key"));
        }
        let data = match given {
            Given::Nothing => Bytes::new().into(),
            Given::Bytes(bytes) => bytes.into(),
            Given::Source(id) => kyora::Upload::stream(self.source(id).chunks()),
        };
        Ok(Box::pin(async move {
            let to = match &place {
                (Some(sandbox), ..) => Destination::Files(sandbox),
                (_, bucket, key) => Destination::Object(
                    bucket.as_deref().unwrap_or_default(),
                    key.as_deref().unwrap_or_default(),
                ),
            };
            let answer = self.client.bindings().upload(to, data, options);
            Ok(Output::Json(answer.await?))
        }))
    }

    fn download(self) -> Result<Ended, Problem> {
        let download: args::Download = self.read()?;
        Ok(Box::pin(async move {
            let files = self.client.files();
            let entries = files.download(&download.sandbox, &download.paths, self.call);
            Ok(Output::Entries(entries.await?))
        }))
    }
}

hidden!(Given, Session, Call);
