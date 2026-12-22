#![cfg(feature = "cli")]

mod support;

use futures::TryStreamExt;
use kyora::{cli::*, wire::ComputerRequest, *};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use support::{Fake, Reply};

/// a server that gives these answers in turn, and what it was asked
struct Script {
    fake: Fake,
    asked: Arc<Mutex<Vec<String>>>,
}

impl Script {
    async fn new(replies: impl IntoIterator<Item = Reply>) -> Self {
        let replies = Mutex::new(replies.into_iter().collect::<Vec<_>>().into_iter());
        let asked = Arc::new(Mutex::new(Vec::new()));
        let log = asked.clone();
        let fake = Fake::start(Arc::new(move |request| {
            let mut line = format!("{} {}", request.method, request.path);
            if !request.query.is_empty() {
                line += &format!("?{}", request.query);
            }
            if !request.body.is_empty() {
                assert_eq!(request.headers["content-type"], "application/json");
                line += &format!(" {}", String::from_utf8(request.body).unwrap());
            }
            for (name, value) in [("authorization", ""), ("accept", "image/png")] {
                match request.headers.get(name) {
                    None if value.is_empty() => line += " (no token)",
                    Some(sent) if sent == value => line += &format!(" ({value})"),
                    _ => {}
                }
            }
            log.lock().unwrap().push(line);
            let reply = replies.lock().unwrap().next().expect("one more request");
            Box::pin(async move { reply })
        }))
        .await;
        Self { fake, asked }
    }

    async fn json(replies: impl IntoIterator<Item = Value>) -> Self {
        Self::new(replies.into_iter().map(|body| Reply::json(200, body))).await
    }

    fn asked(&self) -> Vec<String> {
        std::mem::take(&mut self.asked.lock().unwrap())
    }
}

fn call() -> CallOptions {
    CallOptions::default()
}

#[tokio::test]
async fn a_device_login_starts_without_a_token() {
    let server = Script::json([
        json!({"deviceCode": "dev", "userCode": "ABCD", "verifyUrl": "https://example.test/device"}),
        json!({"deviceCode": "dev", "userCode": "ABCD", "verifyUrl": "u", "interval": 2, "expiresIn": 60}),
        json!({"deviceCode": "dev"}),
    ])
    .await;
    let login = server.fake.client().device_login();
    let request = DeviceLoginRequest {
        client: "a-client".into(),
        hostname: "laptop".into(),
        org: None,
    };
    let start = login.start(request.clone(), call()).await.unwrap();
    assert_eq!((start.interval, start.expires_in), (5.0, 600.0));
    assert!(!format!("{start:?}").contains("ABCD"));
    let request = DeviceLoginRequest {
        org: Some("acme".into()),
        ..request
    };
    let start = login.start(request.clone(), call()).await.unwrap();
    assert_eq!((start.interval, start.expires_in), (2.0, 60.0));
    let error = login.start(request, call()).await.unwrap_err();
    assert_eq!(error.code, "bad_response");
    let asked = server.asked();
    assert_eq!(
        asked[..2],
        [
            r#"POST /v1/auth/device {"client":"a-client","hostname":"laptop"} (no token)"#,
            r#"POST /v1/auth/device {"client":"a-client","hostname":"laptop","org":"acme"} (no token)"#,
        ]
    );
}

#[tokio::test]
async fn a_device_poll_tells_every_answer_apart() {
    let cases = [
        (428, json!({"error": "authorization_pending"}), "Pending"),
        (429, json!({"error": "slow_down"}), "SlowDown"),
        (429, json!({"error": "rate_limited"}), "SlowDown"),
        (410, json!({"error": "slow_down"}), "SlowDown"),
        (200, json!({"error": "slow_down"}), "SlowDown"),
        (
            410,
            json!({"status": "denied", "message": "no"}),
            r#"Denied { message: "no" }"#,
        ),
        (
            410,
            json!({"error": "denied", "message": "no"}),
            r#"Denied { message: "no" }"#,
        ),
        (
            410,
            json!({}),
            r#"Expired { message: "the login was not approved" }"#,
        ),
        (
            410,
            json!({"status": "expired", "message": "late", "retryable": false}),
            r#"Expired { message: "late" }"#,
        ),
    ];
    let replies = cases
        .iter()
        .map(|(status, body, _)| Reply::json(*status, body.clone()));
    let server = Script::new(replies).await;
    let login = server.fake.client().device_login();
    for (status, body, expected) in &cases {
        let poll = login.poll("dev", call()).await.unwrap();
        assert_eq!(&format!("{poll:?}"), expected, "{status} {body}");
    }
    assert_eq!(
        server.asked()[0],
        r#"POST /v1/auth/device/token {"deviceCode":"dev"} (no token)"#
    );

    // a server that means it ends the login
    for (status, error) in [
        (200, "slow_down"),
        (428, "authorization_pending"),
        (429, "slow_down"),
        (410, "slow_down"),
        (500, "internal"),
    ] {
        let refusal = json!({"error": error, "message": "stop", "retryable": false});
        let server = Script::new([Reply::json(status, refusal)]).await;
        let login = server.fake.client().device_login();
        let refused = login.poll("dev", call()).await.unwrap_err();
        assert_eq!((refused.status, refused.code.as_str()), (status, error));
    }
}

#[tokio::test]
async fn an_approved_login_carries_its_token() {
    let server = Script::json([
        json!({"token": "kyora_x", "login": "me", "expiresAt": null, "org": {"id": "o1", "login": "acme"}, "actor": "me"}),
        json!({"token": ""}),
        json!({"login": "me"}),
    ])
    .await;
    let login = server.fake.client().device_login();
    let DevicePoll::Approved(grant) = login.poll("dev", call()).await.unwrap() else {
        panic!("not approved");
    };
    assert_eq!(grant.token, "kyora_x");
    assert_eq!(grant.org.as_ref().unwrap().login, "acme");
    assert!(!format!("{grant:?}").contains("kyora_x"));
    for _ in 0..2 {
        let error = login.poll("dev", call()).await.unwrap_err();
        assert_eq!(error.code, "bad_response");
    }
}

#[tokio::test]
async fn a_login_needs_only_the_token_of_its_answer() {
    let page = Reply {
        status: 200,
        body: b"<html>".to_vec(),
        ..Default::default()
    };
    let odd = json!({"token": "kyora_x", "login": 7, "org": {"id": "o1"}});
    let server = Script::new([page, Reply::json(200, odd)]).await;
    let login = server.fake.client().device_login();
    let error = login.poll("dev", call()).await.unwrap_err();
    assert_eq!((error.status, error.code.as_str()), (200, "bad_response"));
    let DevicePoll::Approved(grant) = login.poll("dev", call()).await.unwrap() else {
        panic!("not approved");
    };
    assert_eq!(grant.token, "kyora_x");
    assert_eq!((grant.login, grant.org), (None, None));
}

#[tokio::test]
async fn orgs_nodes_and_images() {
    let server = Script::json([
        json!({"orgs": [{"id": "o1", "login": "acme", "name": null, "role": "admin", "vmsAccess": true}]}),
        json!({"token": "kyora_y", "org": {"id": "o1", "login": "acme"}, "actor": "me", "expiresAt": null}),
        json!({"nodes": [
            {"name": "a", "connected": true, "free": {"vcpus": 1.5, "memoryMb": 2048, "diskGb": null}},
            {"name": "b", "connected": false, "region": "eu", "draining": true, "running": 3, "version": null},
        ]}),
        json!({"builds": [{"machine": "a", "accepted": false, "error": {"code": "busy"}}]}),
        json!({"builds": []}),
    ])
    .await;
    let client = server.fake.client();
    let orgs = client.orgs().list(call()).await.unwrap();
    assert!(orgs[0].vms_access && orgs[0].name.is_none());
    let token = client
        .orgs()
        .token("ac/me", "laptop", call())
        .await
        .unwrap();
    assert_eq!(
        (token.token.as_str(), token.actor.as_str()),
        ("kyora_y", "me")
    );
    let nodes = client.nodes(call()).await.unwrap();
    assert_eq!(nodes[0].free.as_ref().unwrap().vcpus, Some(1.5));
    assert!(nodes[1].draining && nodes[1].running == Some(3));
    let builds = client
        .build_fleet_image("base", None, call())
        .await
        .unwrap();
    assert!(!builds[0].accepted && builds[0].error.is_some());
    let one = client.build_fleet_image("base", Some("a"), call()).await;
    assert!(one.unwrap().is_empty());
    assert_eq!(
        server.asked(),
        [
            "GET /v1/orgs",
            r#"POST /v1/orgs/ac%2Fme/tokens {"name":"laptop"}"#,
            "GET /v1/nodes",
            r#"POST /v1/images/build {"all":true,"profile":"base"}"#,
            r#"POST /v1/images/build {"node":"a","profile":"base"}"#,
        ]
    );
}

#[tokio::test]
async fn support_tickets() {
    let ticket = json!({
        "id": "sup_1", "subject": "s", "category": "bug", "status": "open", "createdAt": "now",
        "messages": [{"authorId": null, "authorKind": "user", "body": "hi", "createdAt": "now"}],
        "nextMessageBefore": 7,
    });
    let bare = json!({"id": "sup_1", "subject": "s", "category": "bug", "status": "open", "createdAt": "now"});
    let server = Script::json([
        json!({"tickets": [bare]}),
        json!({"ticket": bare}),
        json!({"ticket": ticket}),
        json!({"ticket": ticket}),
        json!({"ticket": bare}),
    ])
    .await;
    let client = server.fake.client();
    let support = client.support();
    assert_eq!(support.list(call()).await.unwrap()[0].id, "sup_1");
    let request = CreateTicketRequest {
        subject: "s".into(),
        category: "bug".into(),
        message: "hi".into(),
    };
    support.create(request, call()).await.unwrap();
    let ticket = support.get("sup_1", None, call()).await.unwrap();
    assert_eq!(ticket.next_message_before, Some(7));
    assert_eq!(ticket.messages[0].author_id, None);
    support.get("sup_1", Some(7), call()).await.unwrap();
    support.reply("sup_1", "more", call()).await.unwrap();
    assert_eq!(
        server.asked(),
        [
            "GET /v1/support/tickets",
            r#"POST /v1/support/tickets {"category":"bug","message":"hi","subject":"s"}"#,
            "GET /v1/support/tickets/sup_1",
            "GET /v1/support/tickets/sup_1?before_message=7",
            r#"POST /v1/support/tickets/sup_1/messages {"message":"more"}"#,
        ]
    );
}

#[tokio::test]
async fn desktops_and_screenshots() {
    let png = Reply {
        status: 200,
        headers: vec![
            ("content-type", "image/png".into()),
            ("x-kyora-image-width", "640".into()),
            ("x-kyora-image-height", "400".into()),
            ("x-kyora-screen-width", "1280".into()),
        ],
        body: b"\x89PNG".to_vec(),
        cut: None,
    };
    let server = Script::new([
        Reply::json(200, json!({"url": "https://example.test/d"})),
        Reply::json(
            200,
            json!({"url": "u", "loginUrl": "l", "share": {"id": "s1", "url": "su", "control": true, "expiresAt": "later"}}),
        ),
        Reply {
            status: 204,
            ..Default::default()
        },
        Reply::json(200, json!({"action": "left_click", "content": []})),
        png,
    ])
    .await;
    let client = server.fake.client();
    let desktops = client.desktops();
    let plain = desktops.open("sb", Default::default(), call()).await;
    assert!(plain.unwrap().share.is_none());
    let options = DesktopOptions {
        share: Some(true),
        ttl_seconds: Some(60),
    };
    let shared = desktops.open("sb", options, call()).await.unwrap();
    assert_eq!(shared.share.unwrap().id, "s1");
    desktops.end("sb", call()).await.unwrap();
    let click = ComputerRequest {
        action: "left_click".into(),
        coordinate: Some(vec![1, 2]),
        ..Default::default()
    };
    let result = client.computer("sb", click, call()).await.unwrap();
    assert_eq!(result["action"], "left_click");
    let action = ComputerRequest {
        action: "screenshot".into(),
        ..Default::default()
    };
    let shot = client.screenshot("sb", action, call()).await.unwrap();
    assert_eq!(&shot.png[..], b"\x89PNG");
    assert_eq!((shot.width, shot.height), (640, 400));
    assert_eq!((shot.screen_width, shot.screen_height), (1280, 0));
    assert_eq!(
        server.asked(),
        [
            "POST /v1/sandboxes/sb/desktop {}",
            r#"POST /v1/sandboxes/sb/desktop {"share":true,"ttlSeconds":60}"#,
            "DELETE /v1/sandboxes/sb/desktop",
            r#"POST /v1/sandboxes/sb/computer {"action":"left_click","coordinate":[1,2]}"#,
            r#"POST /v1/sandboxes/sb/computer {"action":"screenshot"} (image/png)"#,
        ]
    );
}

#[tokio::test]
async fn projects_and_deployments() {
    let project = json!({
        "id": "prj_1", "accountId": "a", "name": "web", "installationId": 1, "repoId": 2,
        "repoFullName": "o/web", "productionBranch": "main", "region": null,
        "createdAt": 1766361600000_i64, "deletedAt": null, "url": "u", "liveDeployment": null,
    });
    let deployment = json!({
        "id": "dpl_1", "environment": "production", "sha": "abc", "ref": "main", "trigger": "cli",
        "state": "failed", "sequence": 4, "releaseId": null, "buildSandbox": null,
        "runtimeSandbox": null, "error": {"code": "build_failed", "message": "exit 1"},
        "createdAt": 1, "updatedAt": 2, "finishedAt": null, "expiresAt": null,
    });
    let mut detail = deployment.clone();
    detail["events"] = json!([{"at": 1, "kind": "queued", "detail": null}]);
    detail["logTail"] = json!("tail");
    let text = |body: &str| Reply {
        status: 200,
        body: body.into(),
        ..Default::default()
    };
    let refusal = json!({"error": "not_installed", "message": "install it", "installUrl": "https://example.test/install"});
    let server = Script::new([
        Reply::json(200, json!({"projects": [project]})),
        Reply::json(200, project.clone()),
        Reply::json(200, project.clone()),
        Reply::json(200, json!({"deleted": true})),
        Reply::json(200, deployment.clone()),
        Reply::json(200, json!({"deployments": [deployment]})),
        Reply::json(200, detail),
        text("a log"),
        text("{\"type\":\"exit\"}\n"),
        Reply::json(409, refusal),
    ])
    .await;
    let client = server.fake.client();
    let projects = client.projects();
    assert_eq!(projects.list(call()).await.unwrap()[0].name, "web");
    let request = CreateProjectRequest {
        repo: "o/web".into(),
        production_branch: Some("main".into()),
        ..Default::default()
    };
    projects.create(request.clone(), call()).await.unwrap();
    projects.get("prj_1", call()).await.unwrap();
    let deleted = projects.delete("prj_1", call()).await.unwrap();
    assert_eq!(deleted, json!({"deleted": true}));
    let deploy = CreateDeploymentRequest {
        git_ref: Some("main".into()),
        ..Default::default()
    };
    projects.deploy("prj_1", deploy, call()).await.unwrap();
    let list = projects.deployments("prj_1", call()).await.unwrap();
    assert_eq!(list[0].error.as_ref().unwrap().code, "build_failed");
    let one = projects.deployment("prj_1", "dpl_1", call()).await.unwrap();
    assert_eq!(
        (one.events.len(), one.log_tail.as_deref()),
        (1, Some("tail"))
    );
    for (follow, expected) in [(false, "a log"), (true, "{\"type\":\"exit\"}\n")] {
        let log = projects.logs("prj_1", "dpl_1", follow, call()).await;
        let chunks: Vec<_> = log.unwrap().try_collect().await.unwrap();
        assert_eq!(chunks.concat(), expected.as_bytes());
    }
    let refused = projects.create(request, call()).await.unwrap_err();
    assert_eq!(refused.code, "not_installed");
    assert_eq!(
        refused.body().unwrap()["installUrl"],
        "https://example.test/install"
    );
    let create = r#"POST /v1/projects {"productionBranch":"main","repo":"o/web"}"#;
    assert_eq!(
        server.asked(),
        [
            "GET /v1/projects",
            create,
            "GET /v1/projects/prj_1",
            "DELETE /v1/projects/prj_1",
            r#"POST /v1/projects/prj_1/deployments {"ref":"main"}"#,
            "GET /v1/projects/prj_1/deployments",
            "GET /v1/projects/prj_1/deployments/dpl_1",
            "GET /v1/projects/prj_1/deployments/dpl_1/logs",
            "GET /v1/projects/prj_1/deployments/dpl_1/logs?follow=1",
            create,
        ]
    );
}

#[tokio::test]
async fn sessions_and_their_checkpoints() {
    let session = json!({
        "id": "ks_1", "name": "fix", "agent": "claude", "agentSession": "uuid", "repo": "r",
        "branch": "b", "base": "c", "sandboxId": null, "execId": null, "driver": "cloud",
        "state": "starting", "slot": null, "lastCheckpoint": {"commit": null, "at": "now", "stored": true},
        "children": ["ks_2"], "maxChildren": 2, "ttlSeconds": 60, "createdAt": "now", "endedAt": null,
    });
    let server = Script::new([
        Reply::json(
            200,
            json!({
                "session": session, "token": "kys_secret", "broker": {"anthropic": "https://example.test/b"},
                "api": "https://example.test/s", "limits": {"maxTtlSeconds": 9, "maxChildren": 3},
            }),
        ),
        Reply::json(200, json!({"sessions": [session]})),
        Reply::json(200, session.clone()),
        Reply::json(200, session.clone()),
        Reply::json(200, json!({"session": session, "destroyed": ["sb_1"]})),
        Reply {
            status: 200,
            body: b"tar".to_vec(),
            ..Default::default()
        },
        Reply::json(404, json!({"error": "no_checkpoint"})),
    ])
    .await;
    let client = server.fake.client();
    let sessions = client.sessions();
    let request = CreateSessionRequest {
        name: "fix".into(),
        agent: "claude".into(),
        agent_session: "uuid".into(),
        repo: "r".into(),
        branch: "b".into(),
        base: "c".into(),
        ttl_seconds: 60,
        max_children: None,
    };
    let created = sessions.create(request, call()).await.unwrap();
    assert_eq!(
        (created.token.as_str(), created.limits.max_children),
        ("kys_secret", 3)
    );
    assert!(!format!("{created:?}").contains("kys_secret"));
    assert_eq!(sessions.list(call()).await.unwrap()[0].children, ["ks_2"]);
    let one = sessions.get("ks_1", call()).await.unwrap();
    assert!(one.last_checkpoint.unwrap().stored);
    let change = UpdateSessionRequest {
        sandbox_id: Some("sb_1".into()),
        ..Default::default()
    };
    sessions.update("ks_1", change, call()).await.unwrap();
    let ended = sessions.end("ks_1", true, "done", call()).await.unwrap();
    assert_eq!(ended.destroyed, ["sb_1"]);
    let archive = sessions.checkpoint("ks_1", call()).await.unwrap();
    let chunks: Vec<_> = archive.try_collect().await.unwrap();
    assert_eq!(chunks.concat(), b"tar");
    let missing = sessions.checkpoint("ks_1", call()).await.err().unwrap();
    assert_eq!(missing.status, 404);
    assert_eq!(
        server.asked()[..6],
        [
            r#"POST /v1/sessions {"agent":"claude","agentSession":"uuid","base":"c","branch":"b","name":"fix","repo":"r","ttlSeconds":60}"#,
            "GET /v1/sessions",
            "GET /v1/sessions/ks_1",
            r#"PATCH /v1/sessions/ks_1 {"sandboxId":"sb_1"}"#,
            r#"POST /v1/sessions/ks_1/end {"destroy":true,"reason":"done"}"#,
            "GET /v1/sessions/ks_1/checkpoint",
        ]
    );
}

#[tokio::test]
async fn credentials_go_up_and_come_back() {
    let credential = json!({
        "provider": "claude", "name": "main", "kind": "oauth", "fingerprint": "f",
        "identity": {"plan": "max"}, "version": 2, "cloudOwned": true, "state": "ok",
        "cooldownUntil": null, "lastError": null, "uploadedAt": "now", "updatedAt": "now",
    });
    let server = Script::new([
        Reply::json(200, json!({"credentials": [credential]})),
        Reply::json(200, credential.clone()),
        Reply {
            status: 204,
            ..Default::default()
        },
        Reply::json(200, json!({"credential": credential, "value": "the-login"})),
    ])
    .await;
    let client = server.fake.client();
    let credentials = client.credentials();
    let list = credentials.list(call()).await.unwrap();
    assert_eq!(list[0].identity.plan.as_deref(), Some("max"));
    let request = PutCredentialRequest {
        kind: "oauth".into(),
        credential: "the-login".into(),
        fingerprint: "f".into(),
        expect_version: Some(2),
        ..Default::default()
    };
    assert!(!format!("{request:?}").contains("the-login"));
    let put = credentials.put("claude", "main", request, call()).await;
    assert_eq!(put.unwrap().version, 2);
    credentials.delete("claude", "main", call()).await.unwrap();
    let back = credentials
        .take_back("claude", "main", call())
        .await
        .unwrap();
    assert_eq!(back.value, "the-login");
    assert!(!format!("{back:?}").contains("the-login"));
    assert_eq!(
        server.asked(),
        [
            "GET /v1/credentials",
            r#"PUT /v1/credentials/claude/main {"credential":"the-login","expectVersion":2,"fingerprint":"f","identity":{},"kind":"oauth"}"#,
            "DELETE /v1/credentials/claude/main",
            "POST /v1/credentials/claude/main/return",
        ]
    );
}

#[tokio::test]
async fn a_credential_goes_up_once_though_its_answer_broke_off() {
    let lost = Reply {
        cut: Some(1),
        ..Reply::json(200, json!({"version": 3}))
    };
    let server = Script::new([lost]).await;
    let client = server.fake.client();
    let request = PutCredentialRequest {
        expect_version: Some(2),
        ..Default::default()
    };
    let credentials = client.credentials();
    let put = credentials.put("claude", "main", request, call()).await;
    assert_eq!(put.unwrap_err().code, "network_error");
    assert_eq!(server.asked().len(), 1);
}

#[tokio::test]
async fn what_an_answer_leaves_out_or_changes_is_empty() {
    let server = Script::json([
        json!({"id": "d1", "sequence": null, "error": 7, "events": "none", "createdAt": "now"}),
        json!({"token": "t"}),
        json!({"destroyed": ["sb"], "session": {"ttlSeconds": 3600.0}}),
        json!({"value": "v", "credential": {"provider": "claude", "identity": null}}),
        json!({"orgs": [{"login": "acme"}]}),
        json!({}),
        json!({"projects": [{}]}),
        json!({}),
        json!({"deviceCode": "d", "userCode": "u", "verifyUrl": "v", "interval": "soon"}),
        json!({"deviceCode": "d", "userCode": "u"}),
    ])
    .await;
    let client = server.fake.client();

    let projects = client.projects();
    let deployment = projects.deployment("p", "d1", call()).await.unwrap();
    assert_eq!((deployment.id.as_str(), deployment.sequence), ("d1", 0));
    assert!(deployment.error.is_none() && deployment.events.is_empty());

    let sessions = client.sessions();
    let created = sessions.create(Default::default(), call()).await.unwrap();
    assert_eq!(
        (created.token.as_str(), created.session.id.as_str()),
        ("t", "")
    );
    let ended = sessions.end("s", true, "done", call()).await.unwrap();
    assert_eq!(ended.destroyed, ["sb"]);
    assert_eq!(ended.session.ttl_seconds, 3600);

    let credentials = client.credentials();
    let returned = credentials.take_back("claude", "main", call());
    let returned = returned.await.unwrap();
    assert_eq!(
        (returned.value.as_str(), returned.credential.version),
        ("v", 0)
    );
    assert_eq!(returned.credential.provider, "claude");

    assert_eq!(client.orgs().list(call()).await.unwrap()[0].login, "acme");
    assert!(client.nodes(call()).await.unwrap().is_empty());
    assert_eq!(projects.list(call()).await.unwrap().len(), 1);

    // no list at all is not the same as an empty one
    let error = projects.list(call()).await.unwrap_err();
    assert_eq!(error.code, "bad_response");

    let login = client.device_login();
    let start = login.start(Default::default(), call()).await.unwrap();
    assert_eq!((start.interval, start.expires_in), (5.0, 600.0));
    let error = login.start(Default::default(), call()).await;
    assert_eq!(error.unwrap_err().code, "bad_response");
}

#[tokio::test]
async fn any_operation_answers_as_it_came() {
    let server = Script::json([json!({"projects": [], "later": 1})]).await;
    let client = server.fake.client();
    let answer = client.call("listProjects", Input::default(), call()).await;
    let Answer::Json(body) = answer.unwrap() else {
        panic!("not json");
    };
    assert_eq!(body["later"], 1);
}
