use crate::{
    Host, Message, Output, Placed, Problem, Reading, Returned, args,
    host::{Ask, Batch, Line, Scope, Source, Unread, hidden},
    process::{Local, PerProcess, Route, process},
};
use bytes::Bytes;
use futures::{FutureExt, StreamExt, future::BoxFuture};
use kyora::{
    Answer, Body, CallOptions, CancellationToken, Client, ClientOptions, ExecOptions, Input,
    UploadOptions,
    bindings::{
        Cleanups, Command, Destination, Exited, Limits, Output as Sink, Seen, Setup, Subject,
        Waiting, given_stream,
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
    /// for sessions that share their connections
    route: Option<Route>,
}

struct Connected {
    client: Client,
    scope: Arc<Scope>,
}

/// A client's settings, and its connections in this process. A fork's child makes its own.
pub struct Session {
    settings: Settings,
    connected: PerProcess<Connected>,
}

impl Session {
    /// `config` is JSON, `roots` are certificates in PEM
    pub fn new(config: &[u8], roots: Option<&[u8]>) -> Result<Self, Problem> {
        let config: args::Config = args::read("config", config)?;
        let route = config.shared.then(|| Route {
            proxy: config.proxy.clone(),
            built_in_roots: config.built_in_roots,
            roots: roots.map(Into::into),
            connect: config.connect_ms,
        });
        let roots = roots.map(Certificate::from_pem_bundle).transpose();
        let session = Self {
            settings: Settings {
                config,
                route,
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
            let (config, limits) = (&self.settings.config, self.settings.config.limits());
            let scope = Scope {
                handle: process.handle.clone(),
                cleanups: process.cleanups.under(),
                running: Cleanups::default(),
                closed: Default::default(),
                patience: limits.cleanup,
            };
            let client = match &self.settings.route {
                Some(route) => {
                    let nobody = || ClientOptions {
                        token: None,
                        ..config.client()
                    };
                    let make = || self.settings.client(nobody(), Limits::default());
                    let shared = process.shared(route, make)?;
                    shared.beside(config.client(), limits)?
                }
                None => self.settings.client(config.client(), limits)?,
            };
            let client = match config.fallback {
                true => client.with_fallback(),
                false => client,
            };
            Ok(Connected {
                client,
                scope: Arc::new(scope),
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
        let Connected { client, scope } = self.connected()?;
        // before the look at `closed`: a `close` either waits for this call or keeps it from starting
        let running = scope.running.under();
        let counted = running.count();
        if scope.closed.is_cancelled() {
            return Err(Problem::internal("the session is closed"));
        }
        let line = Line::new(host, scope);
        let fetch = self.settings.config.fetch.then(|| line.fetch());
        let cancel = CancellationToken::new();
        let options: args::Options = args::read("options", &args)?;
        let work = Work {
            client: client.branch(fetch, line.cleanups().clone()),
            line: line.clone(),
            args,
            call: options.call(cancel.clone()),
        };
        let work = work.start(method, given)?;
        let ending = line.clone();
        let released = scope.closed.child_token();
        let release = released.clone();
        scope.handle.spawn(async move {
            let work = async {
                tokio::select! {
                    biased;
                    ended = work => ended,
                    _ = released.cancelled() => Err(ending.scope().cut("released")),
                }
            };
            // what the panic says could have a token in it
            let ended = AssertUnwindSafe(work).catch_unwind().await;
            let ended = ended.unwrap_or_else(|_| Err(Problem::internal("the native code failed")));
            if !matches!(ended, Ok(Output::Stream { .. })) {
                ending.owe_sources();
            }
            ending.host().post(Message::Ended(ended));
            drop(counted);
        });
        Ok(Call(Local::new(Started {
            cancel,
            release,
            running,
            line,
        })))
    }

    /// a text of the host's own client as an error shows it, without the token
    pub fn redacted(&self, text: &str) -> Result<String, Problem> {
        Ok(self.connected()?.client.bindings().redacted(text))
    }

    /// Posts `Settled` once the calls that were cancelled or released by now have ended and the
    /// cleanups that ended calls have left behind are through. Each has a limit of its own.
    pub fn settled(&self, host: Arc<dyn Host>) {
        let Some(Connected { scope, .. }) = self.connected.get() else {
            return host.post(Message::Settled);
        };
        let cleanups = scope.cleanups.clone();
        scope.handle.spawn(async move {
            cleanups.settled().await;
            host.post(Message::Settled);
        });
    }

    /// Ends all calls that run like `release` and cuts the open streams, all with the reason "closed".
    /// No call starts any more. Posts `Settled` once they have ended and their cleanups are through.
    /// Connections that it shares stay open for the others.
    pub fn close(&self, host: Arc<dyn Host>) {
        if let Some(Connected { scope, .. }) = self.connected.get() {
            let ending = scope.cleanups.count();
            scope.closed.cancel();
            let running = scope.running.clone();
            let (cleanups, handle) = (scope.cleanups.clone(), &scope.handle);
            handle.spawn(async move {
                running.idle().await;
                drop(ending);
                cleanups.settled().await;
                host.post(Message::Settled);
            });
        } else {
            host.post(Message::Settled);
        }
    }
}

impl Settings {
    fn client(&self, options: ClientOptions, limits: Limits) -> Result<Client, Problem> {
        let setup = Setup {
            http: self.http()?,
            heads: Some(self.http()?.no_gzip()),
            fetch: None,
            limits,
        };
        Ok(Client::with_setup(options, setup)?)
    }

    fn http(&self) -> Result<ClientBuilder, Problem> {
        let mut http = ClientBuilder::new()
            .no_proxy()
            .tls_built_in_root_certs(self.config.built_in_roots);
        for root in &self.roots {
            http = http.add_root_certificate(root.clone());
        }
        if let Some(limit) = self.config.connect_ms {
            http = http.connect_timeout(limit);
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
    release: tokio_util::sync::CancellationToken,
    /// until the call's `Ended`
    running: Cleanups,
    line: Line,
}

impl Started {
    /// a call that is stopped may take something back before it ends, so it counts as a cleanup
    fn stopped(&self) {
        let (ending, running) = (self.line.cleanups().count(), self.running.clone());
        self.line.scope().handle.spawn(async move {
            running.idle().await;
            drop(ending);
        });
    }
}

/// A handle on a call. Dropping it changes nothing: the call goes on and ends through `Ended`.
pub struct Call(Local<Started>);

impl Call {
    /// From any thread and any number of times. The call still ends through `Ended`. It ends a
    /// stream that the call has opened too.
    pub fn cancel(&self) {
        if let Some(started) = self.0.get() {
            started.stopped();
            started.cancel.cancel();
        }
    }
    /// Ends the call at once if it has not ended, as cancelled with the reason "released". It takes
    /// back what it owns, but only `cancel` stops a command. A stream that it has opened goes on. The
    /// error doesn't name a sandbox or a command.
    pub fn release(&self) {
        if let Some(started) = self.0.get() {
            started.stopped();
            started.release.cancel();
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
            "fetch" => self.fetch(given),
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
            Given::Source(id) => Some(Body::Stream(given_stream(self.source(id).chunks()))),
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

    fn fetch(self, given: Given) -> Result<Ended, Problem> {
        let (operation, input) = self.input(given)?;
        Ok(Box::pin(async move {
            let kyora = self.client.bindings();
            let mut answer = kyora.answer(&operation, input, self.call).await?;
            let unread = answer.extensions_mut().remove::<Unread>();
            let body = unread.and_then(|unread| unread.take());
            let body =
                body.ok_or_else(|| Problem::internal("the host has no client of its own"))?;
            Ok(Output::Fetched {
                status: answer.status().as_u16(),
                headers: std::mem::take(answer.headers_mut()),
                body: Returned::new(body),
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
            let (kyora, handle) = (self.client.bindings(), self.line.scope().handle.clone());
            let owed = match restore {
                true => kyora.restore(body, seconds, waiting).await?,
                false => kyora.create(body, seconds, waiting).await?,
            };
            Ok(Output::Sandbox(Placed::new(owed, handle)))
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
            write: Box::new(move |batch| {
                let line = line.clone();
                async move { line.done(Ask::Output(Batch::new(batch))).await }.boxed()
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
            Given::Source(id) => kyora::Upload::Stream(given_stream(self.source(id).chunks())),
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
