use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::OpenOptions;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use iroh::endpoint::{Connection, RecvStream, SendStream};
use polyth_link_core::http_io::{
    copy_exact, pump_remote_http_to_client, read_http_head, request_headers_from_parsed,
    resolve_static_path, validate_http_response_head, PrefixedIo,
};
use polyth_link_core::identity;
use polyth_link_core::limits::Limits;
use polyth_link_core::local_proxy::{
    bootstrap_claim_response, bootstrap_redirect_target, bootstrap_response, host_allowed, origin_allowed,
    proxy_session_from_cookie_header, requires_proxy_session, OwnedLoopback, ProxyBootstrap,
    BOOTSTRAP_PATH_PREFIX,
};
use polyth_link_core::net::{bind_link_endpoint, endpoint_addr_from_ticket, path_transport};
use polyth_link_core::pairing::client_proof;
use polyth_link_core::protocol::{
    decode_head, encode_head, mutation_method, ControlMessage, HttpRequestHeadV1, WebSocketOpenV1,
    PRI_API, PRI_CONTROL, STREAM_HTTP, STREAM_WEBSOCKET,
};
use polyth_link_core::ticket::{
    decode_invite_secret, parse_pairing_ticket, PairingTicket, POLYTH_LINK_ALPN,
};
use polyth_link_core::transport::TransportPolicy;
use polyth_link_core::wire::{
    open_control, read_bounded_line, read_control, write_all, write_control, write_stream_kind,
    ControlReader,
};
use polyth_link_core::ws_local::{
    accept_browser_ws, proxy_tungstenite_to_link, validate_browser_websocket,
};
use polyth_link_core::{LinkError, PROTOCOL_VERSION};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
#[cfg(unix)]
use tokio::net::UnixListener;
use tokio::sync::{broadcast, watch, Mutex, Notify};
use tokio::time::Duration;
use zeroize::Zeroize;

struct PairingAttempt {
    ticket: PairingTicket,
    send: SendStream,
    recv: RecvStream,
    connection: Connection,
    endpoint: iroh::Endpoint,
    started: Instant,
}

struct LiveSession {
    generation: u64,
    connection_id: String,
    host_endpoint_id: String,
    host_label: String,
    /// The endpoint the link runs on. `None` while a lost link is redialed: the
    /// dials own their endpoints then.
    endpoint: Option<iroh::Endpoint>,
    /// The current transport. `None` while a lost connection is being
    /// re-established; the proxy keeps its origin and waits for the next one.
    link: watch::Sender<Option<Connection>>,
    /// Asks the control loop to prove the current link answers (a foreground
    /// return); a link that stays silent is replaced instead of waited out.
    /// Also tells a loop that is dialing that its session is over.
    probe: Arc<Notify>,
    proxy: ProxyHandle,
}

/// How long a proxied request waits for a lost link to come back before it
/// fails like any other unreachable request.
const LINK_WAIT: Duration = Duration::from_secs(15);
/// Bounds one reconnect handshake (QUIC connect + hello + accept).
const RECONNECT_ATTEMPT_TIMEOUT: Duration = Duration::from_secs(10);
/// Backoff between failed reconnect attempts; the last value repeats.
const RECONNECT_BACKOFF_MS: [u64; 6] = [0, 250, 1_000, 2_000, 5_000, 10_000];
/// How long a liveness probe waits for the host's pong. After a suspension
/// the old connection still looks open: QUIC only notices a dead path after
/// its idle timeout, measured in awake time, so without a probe every request
/// and the page's WebSocket hang on it for tens of seconds.
const LIVENESS_TIMEOUT: Duration = Duration::from_secs(5);
/// How long stream data still arriving may stand in for a late Pong. A relay
/// path queues the Pong behind everything already on its way to this device,
/// which reaches seconds during a photo download; the bound keeps a wedged
/// control stream from passing as healthy forever.
const LIVENESS_BUSY_LIMIT: Duration = Duration::from_secs(30);
/// How long a probed link may stay completely silent (no Pong, no stream
/// data) before a spare connection is dialed next to it. A link that died
/// while the app was suspended then comes back after this plus one handshake
/// instead of `LIVENESS_TIMEOUT` plus one handshake. A host keeps two
/// connections per device, so the spare never displaces the old link, and a
/// late Pong or arriving data drops the spare instead. A Pong takes one round
/// trip, a few hundred milliseconds even over a relay, so a link silent for
/// this long is far more often dead than slow.
const LIVENESS_HEDGE_AFTER: Duration = Duration::from_millis(700);
/// How long a `connect` waits for the first link of a session the launch
/// connect opened ahead of it. Shorter than the native bound on the whole
/// operation, so the caller gets "unreachable" and not a bare timeout.
const FIRST_LINK_WAIT: Duration = Duration::from_secs(12);
/// How long a dial goes through the relay alone before the direct addresses
/// saved at pairing join it. A healthy relay answers in a fraction of this
/// (0.16-0.27 s on a phone), and the link then moves to a direct path by
/// itself, over addresses the two ends exchange live.
const DIRECT_DIAL_AFTER: Duration = Duration::from_millis(600);
/// How old a reconnect handshake must be before a return to the foreground
/// starts it over. One begun before the phone slept still waits on paths that
/// are gone, up to `RECONNECT_ATTEMPT_TIMEOUT`; a younger one is left to finish.
const STALE_DIAL_AFTER: Duration = Duration::from_secs(2);
/// How long this process may have stood still before its link counts as lost
/// without waiting for proof. Both ends close a QUIC connection that stays
/// idle this long, and the host's clock kept running while the phone was
/// suspended, so after a longer freeze the host has already dropped the
/// connection: waiting `LIVENESS_HEDGE_AFTER` for a Pong that cannot come only
/// adds that wait to every return. The Ping is still sent; a link that does
/// answer keeps its place and the spare is dropped.
const FROZEN_LINK_STALE: Duration = Duration::from_secs(30);
/// How often the control loop notes that it is running. A gap between two
/// notes is a freeze (the app was suspended), which no monotonic clock shows:
/// it keeps counting while another app is on screen.
const AWAKE_TICK: Duration = Duration::from_secs(1);

struct ProxyHandle {
    origin: String,
    bootstrap: String,
    boot: Arc<Mutex<ProxyBootstrap>>,
    listener: OwnedLoopback,
    control: Arc<LoopbackControl>,
    /// The session's phases, served by the client-context answer.
    launch: LaunchPhases,
}

impl ProxyHandle {
    fn probe(&self) -> LoopbackProbe {
        LoopbackProbe {
            listener: self.listener.clone(),
            control: self.control.clone(),
        }
    }
}

/// Lets `status`/`connect` prove the loopback origin still serves the page.
///
/// iOS may reclaim (defunct) a suspended app's listening socket without the
/// accept loop ever seeing an error: `is_closed` stays false while every
/// connection to the port is refused or never accepted. The page then bounces
/// to the Connection Hub, which showed the server as "Connected", and tapping
/// it navigated the WebView to that dead origin again — WKWebView drops a
/// failed provisional navigation silently, so the tap did nothing until the
/// app was killed. Only an accepted connection counts as alive.
#[derive(Default)]
struct LoopbackControl {
    /// Peer ports of recently accepted loopback connections.
    accepted: std::sync::Mutex<VecDeque<u16>>,
    accepted_changed: Notify,
    /// Asks the accept loop to drop its socket and reclaim the same port.
    rebind: Notify,
    #[cfg(test)]
    defunct: Notify,
}

#[derive(Clone)]
struct LoopbackProbe {
    listener: OwnedLoopback,
    control: Arc<LoopbackControl>,
}

/// Peer ports remembered for liveness probes.
const ACCEPTED_PORT_HISTORY: usize = 32;
/// How long one probe waits for the accept loop to take its connection.
const LOOPBACK_PROBE_TIMEOUT: Duration = Duration::from_millis(750);
/// How long a failed probe waits for the accept loop to reclaim its port.
const LOOPBACK_RECOVERY_WAIT: Duration = Duration::from_millis(2_500);

const CLIENT_CONTEXT_PATH: &str = "/__polyth/client-context";
const CLIENT_CONTEXT_STORAGE_PREFIX: &str = "/__polyth/client-context/storage/";
// Composer drafts are small compared with file payloads but routinely exceed
// 16 KiB. Keep them app-owned and bounded without truncating ordinary pasted
// prompts; file bytes remain in native staging, never this store.
const CLIENT_STORAGE_VALUE_BYTES: usize = 256 * 1024;
const CLIENT_STORAGE_MAX_RECORDS: usize = 512;
const CLIENT_STORAGE_MAX_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Clone, Copy, PartialEq, Eq)]
enum ExistingConnectionMode {
    Active,
    RecoverPrepared,
}

#[derive(Deserialize)]
struct RpcRequest {
    id: u64,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Serialize)]
#[cfg_attr(not(unix), allow(dead_code))]
struct RpcResponse {
    id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<Value>,
}

struct ClientState {
    data_dir: PathBuf,
    metadata_lock: Arc<Mutex<()>>,
    web_dist: Option<PathBuf>,
    pairing: HashMap<String, PairingAttempt>,
    sessions: HashMap<String, LiveSession>,
    revoked_hosts: HashSet<String>,
    next_generation: u64,
    /// Unix milliseconds at which this runtime built its state: the first
    /// phase of the launch timeline the client-context answer reports.
    started_at_ms: u64,
    #[cfg_attr(not(unix), allow(dead_code))]
    events: broadcast::Sender<Value>,
}

/// Phase timestamps (unix ms) of the launch connect, served as `launch` by the
/// client-context answer. Only the launch connect writes the connect phases,
/// so a reconnect never rewrites them. The `resume*` keys are the exception:
/// each return to the foreground rewrites them (`mark_resume`), so the page can
/// report what its last return cost. It holds no identifiers, addresses, ports
/// or secrets.
type LaunchPhases = Arc<std::sync::Mutex<serde_json::Map<String, Value>>>;

/// What the last probe of the link came to; cleared when the next one starts.
const RESUME_OUTCOME_KEYS: [&str; 3] = ["resumeHedgedAt", "resumeAnsweredAt", "resumeReplacedAt"];

/// Probes this close together belong to one return to the foreground.
const RESUME_SAME_RETURN_MS: u64 = 10_000;

/// A probe of the link starts: its instant, and since when the process had
/// stood still (`None` for a probe that followed no freeze).
fn mark_resume_probe(trace: &LaunchPhases, frozen_from: Option<u64>) {
    let now = now_ms();
    let mut phases = trace.lock().unwrap_or_else(|error| error.into_inner());
    // The status read of a return whose freeze the loop already saw asks for
    // one more probe: it belongs to that return and must not erase its record.
    let follows = frozen_from.is_none()
        && phases
            .get("resumeProbeAt")
            .and_then(Value::as_u64)
            .is_some_and(|at| now.saturating_sub(at) < RESUME_SAME_RETURN_MS);
    if follows {
        return;
    }
    for key in RESUME_OUTCOME_KEYS {
        phases.remove(key);
    }
    match frozen_from {
        Some(at) => phases.insert("resumeFrozenFrom".into(), json!(at)),
        None => phases.remove("resumeFrozenFrom"),
    };
    phases.insert("resumeProbeAt".into(), json!(now));
}

/// The wall clock the control loop measures a freeze with.
fn awake_ms(trace: &LaunchPhases) -> u64 {
    // A test cannot suspend its own process: it leaves a freeze for this
    // session's loop to find, once, on its next pass.
    #[cfg(test)]
    let frozen = trace
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .remove(TEST_FREEZE_MS)
        .and_then(|value| value.as_u64())
        .unwrap_or(0);
    #[cfg(not(test))]
    let frozen = {
        let _ = trace;
        0
    };
    now_ms() + frozen
}

#[cfg(test)]
const TEST_FREEZE_MS: &str = "testFreezeMs";

fn new_launch(started_at_ms: u64) -> LaunchPhases {
    let mut map = serde_json::Map::new();
    map.insert("runtimeStartedAt".into(), json!(started_at_ms));
    Arc::new(std::sync::Mutex::new(map))
}

fn mark_launch(launch: &LaunchPhases, phase: &str) {
    mark_launch_value(launch, phase, json!(now_ms()));
}

fn mark_launch_value(launch: &LaunchPhases, phase: &str, value: Value) {
    launch
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .insert(phase.into(), value);
}

#[tokio::main]
async fn main() {
    let mut args = std::env::args().skip(1);
    let cmd = args.next().unwrap_or_else(|| "serve".into());
    match cmd.as_str() {
        #[cfg(unix)]
        "serve" => {
            let data_dir = args.next().unwrap_or_else(|| ".".into());
            let socket = args
                .next()
                .unwrap_or_else(|| "/tmp/polyth-link-client.sock".into());
            let web_dist = std::env::var("POLYTH_WEB_DIST").ok().map(PathBuf::from);
            if let Err(error) =
                serve(PathBuf::from(data_dir), PathBuf::from(socket), web_dist).await
            {
                eprintln!("polyth-link-client: {error}");
                std::process::exit(1);
            }
        }
        // The desktop app's transport on every platform: one owner, no socket
        // on disk, and the owner's death closes stdin, which ends this process.
        "stdio" => {
            let data_dir = args.next().unwrap_or_else(|| ".".into());
            let web_dist = std::env::var("POLYTH_WEB_DIST").ok().map(PathBuf::from);
            run_stdio(PathBuf::from(data_dir), web_dist).await;
        }
        other => {
            eprintln!("unknown command {other}");
            std::process::exit(2);
        }
    }
}

fn new_state(data_dir: PathBuf, web_dist: Option<PathBuf>) -> ClientState {
    let (events, _) = broadcast::channel(128);
    ClientState {
        data_dir,
        metadata_lock: Arc::new(Mutex::new(())),
        web_dist,
        pairing: HashMap::new(),
        sessions: HashMap::new(),
        revoked_hosts: HashSet::new(),
        next_generation: 0,
        started_at_ms: now_ms(),
        events,
    }
}

#[cfg(unix)]
async fn serve(
    data_dir: PathBuf,
    socket: PathBuf,
    web_dist: Option<PathBuf>,
) -> Result<(), String> {
    let _ = std::fs::remove_file(&socket);
    if let Some(parent) = socket.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let listener = UnixListener::bind(&socket).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600));
    }
    let state = Arc::new(Mutex::new(new_state(data_dir, web_dist)));
    loop {
        let (stream, _) = listener.accept().await.map_err(|e| e.to_string())?;
        let state = state.clone();
        tokio::spawn(async move {
            let (reader, mut writer) = stream.into_split();
            let mut reader = BufReader::new(reader);
            let mut control_buf = Vec::new();
            let mut events = state.lock().await.events.subscribe();
            loop {
                tokio::select! {
                    line = read_bounded_line(&mut reader, &mut control_buf, Limits::v1().control_message_bytes) => {
                        match line {
                            Ok(Some(line)) => {
                                let response = handle_line(state.clone(), &line).await;
                                if writer.write_all(response.as_bytes()).await.is_err() { break; }
                                if writer.write_all(b"\n").await.is_err() { break; }
                            }
                            _ => break,
                        }
                    }
                    event = events.recv() => {
                        if let Ok(params) = event {
                            let payload = json!({"method":"event","params": params});
                            if writer.write_all(payload.to_string().as_bytes()).await.is_err() { break; }
                            if writer.write_all(b"\n").await.is_err() { break; }
                        }
                    }
                }
            }
        });
    }
}

#[cfg_attr(not(unix), allow(dead_code))]
async fn handle_line(state: Arc<Mutex<ClientState>>, line: &str) -> String {
    let request: RpcRequest = match serde_json::from_str(line) {
        Ok(request) => request,
        Err(_) => {
            return serde_json::to_string(&RpcResponse {
                id: 0,
                result: None,
                error: Some(json!({"code": LinkError::PairingInvalid.code()})),
            })
            .unwrap();
        }
    };
    let result = dispatch(state, &request.method, request.params).await;
    let response = match result {
        Ok(value) => RpcResponse {
            id: request.id,
            result: Some(value),
            error: None,
        },
        Err(code) => RpcResponse {
            id: request.id,
            result: None,
            error: Some(json!({"code": code})),
        },
    };
    serde_json::to_string(&response).unwrap()
}

async fn dispatch(
    state: Arc<Mutex<ClientState>>,
    method: &str,
    params: Value,
) -> Result<Value, &'static str> {
    match method {
        "pairing.parse" => {
            let raw = params
                .get("ticket")
                .and_then(Value::as_str)
                .ok_or(LinkError::PairingInvalid.code())?;
            let ticket = parse_pairing_ticket(raw).map_err(|error| error.code())?;
            Ok(json!({
                "hostLabel": ticket.host.label,
                "hostFingerprint": fingerprint(&ticket.host.endpoint_id),
                "expiresAt": ticket.expires_at,
                "invitation": ticket.invitation,
            }))
        }
        "pairing.begin" => begin_pairing(state, params).await,
        "pairing.confirm" => confirm_pairing(state, params).await,
        "pairing.cancel" => {
            let id = params
                .get("attemptId")
                .and_then(Value::as_str)
                .ok_or(LinkError::PairingInvalid.code())?;
            let attempt = state.lock().await.pairing.remove(id);
            if let Some(mut attempt) = attempt {
                let _ = write_control(
                    &mut attempt.send,
                    &ControlMessage::Shutdown {
                        reason: "cancel".into(),
                    },
                )
                .await;
                attempt.connection.close(0u32.into(), b"cancel");
                attempt.endpoint.close().await;
            }
            Ok(json!({ "ok": true }))
        }
        "connections.list" => {
            let (data_dir, metadata_lock) = {
                let guard = state.lock().await;
                (guard.data_dir.clone(), guard.metadata_lock.clone())
            };
            let _metadata = metadata_lock.lock().await;
            list_metadata(&data_dir).map_err(|error| error.code())
        }
        "connections.rename" => {
            let id = params
                .get("connectionId")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or(LinkError::DeviceUnknown.code())?;
            let label = params.get("label").and_then(Value::as_str).unwrap_or("");
            let (data_dir, metadata_lock) = {
                let guard = state.lock().await;
                (guard.data_dir.clone(), guard.metadata_lock.clone())
            };
            let shown = {
                let _metadata = metadata_lock.lock().await;
                rename_metadata(&data_dir, id, label).map_err(|error| error.code())?
            };
            if let Some(session) = state.lock().await.sessions.get_mut(id) {
                session.host_label = shown.clone();
            }
            Ok(json!({ "ok": true, "hostLabel": shown }))
        }
        // Server zones (zones.rs): files only, no connection is touched.
        method if method.starts_with("zones.") => {
            let (data_dir, metadata_lock) = {
                let guard = state.lock().await;
                (guard.data_dir.clone(), guard.metadata_lock.clone())
            };
            let _metadata = metadata_lock.lock().await;
            zones::handle(&data_dir, method, &params, now_ms()).map_err(|error| error.code())
        }
        "connect" => connect_existing(state, params, ExistingConnectionMode::Active).await,
        "disconnect" => {
            let id = params
                .get("connectionId")
                .and_then(Value::as_str)
                .ok_or(LinkError::DeviceUnknown.code())?;
            let session = state.lock().await.sessions.remove(id);
            if let Some(session) = session {
                close_session(session, b"disconnect").await;
            }
            Ok(json!({ "ok": true }))
        }
        "forget" => {
            let id = params
                .get("connectionId")
                .and_then(Value::as_str)
                .ok_or(LinkError::DeviceUnknown.code())?;
            let (session, data_dir, metadata_lock) = {
                let mut guard = state.lock().await;
                let session = guard.sessions.remove(id);
                guard.revoked_hosts.remove(id);
                (session, guard.data_dir.clone(), guard.metadata_lock.clone())
            };
            if let Some(session) = session {
                close_session(session, b"forget").await;
            }
            {
                let _metadata = metadata_lock.lock().await;
                forget_metadata(&data_dir, id).map_err(|error| error.code())?;
                zones::forget(&data_dir, id);
            }
            let _ = std::fs::remove_dir_all(data_dir.join("hosts").join(id));
            Ok(json!({ "ok": true }))
        }
        "http" => native_http(state, params).await,
        "launch" => open_prestarted(state, params).await,
        "status" => {
            let id = params
                .get("connectionId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let probe = {
                let guard = state.lock().await;
                if guard.revoked_hosts.contains(id) {
                    return Ok(json!({ "state": "revoked", "error": LinkError::DeviceRevoked.code() }));
                }
                guard
                    .sessions
                    .get(id)
                    .map(|session| (session.proxy.probe(), session.proxy.launch.clone()))
            };
            // "connected" promises the page's origin is served. A listener the
            // OS reclaimed is rebound on its port or closed here, so the shell
            // reconnects instead of reloading a dead origin.
            if let Some((probe, trace)) = probe {
                mark_launch(&trace, "resumeStatusAt");
                let loopback = ensure_loopback_outcome(&probe).await;
                mark_launch_value(&trace, "resumeLoopback", json!(loopback.label()));
                mark_launch(&trace, "resumeLoopbackAt");
            }
            let guard = state.lock().await;
            if guard.revoked_hosts.contains(id) {
                return Ok(json!({ "state": "revoked", "error": LinkError::DeviceRevoked.code() }));
            }
            if let Some(session) = guard
                .sessions
                .get(id)
                .filter(|session| !session.proxy.listener.is_closed())
            {
                // A status read is how the native shells react to returning to
                // the foreground: let iroh re-probe paths that went stale while
                // the app was suspended instead of waiting for an idle timeout.
                if let Some(endpoint) = session.endpoint.clone() {
                    tokio::spawn(async move { endpoint.network_change().await });
                }
                // The connection may have died while suspended without either
                // side noticing yet: ask the host to answer now.
                session.probe.notify_one();
                // While a lost link is re-established behind the unchanged
                // origin there is no transport to report.
                let transport = session.link.borrow().as_ref().map(path_transport);
                let mut status = json!({
                    "state": "connected",
                    "reconnecting": transport.is_none(),
                    "origin": session.proxy.origin,
                    "connectionId": session.connection_id,
                    "hostEndpointId": session.host_endpoint_id,
                    "hostLabel": session.host_label,
                });
                if let Some(transport) = transport {
                    status["transport"] = Value::String(transport.into());
                }
                Ok(status)
            } else {
                Ok(json!({ "state": "disconnected" }))
            }
        }
        _ => Err(LinkError::PairingInvalid.code()),
    }
}

async fn begin_pairing(
    state: Arc<Mutex<ClientState>>,
    params: Value,
) -> Result<Value, &'static str> {
    let raw = params
        .get("ticket")
        .and_then(Value::as_str)
        .ok_or(LinkError::PairingInvalid.code())?;
    let label = params
        .get("label")
        .and_then(Value::as_str)
        .unwrap_or("Mobile device");
    let ticket = parse_pairing_ticket(raw).map_err(|error| error.code())?;
    let mut invite_secret = decode_invite_secret(&ticket).map_err(|error| error.code())?;
    let host_addr = endpoint_addr_from_ticket(&ticket).map_err(|error| error.code())?;
    let policy = ticket_policy(&ticket)?;
    let identity_path = {
        let guard = state.lock().await;
        guard
            .data_dir
            .join("hosts")
            .join(&ticket.host.endpoint_id)
            .join("identity")
    };
    let identity = identity::load_or_create(&identity_path).map_err(identity_error_code)?;
    let device_endpoint = identity.endpoint_id();
    let endpoint = bind_link_endpoint(identity.secret_key(), policy)
        .await
        .map_err(|_| LinkError::TransportUnavailable.code())?;
    let connection = tokio::time::timeout(
        Duration::from_secs(20),
        dial_host(&endpoint, host_addr),
    )
    .await
    .map_err(|_| LinkError::TransportUnavailable.code())?
    .map_err(|_| LinkError::TransportUnavailable.code())?;
    if connection.remote_id().to_string() != ticket.host.endpoint_id {
        connection.close(0u32.into(), b"identity-mismatch");
        endpoint.close().await;
        return Err(LinkError::HostIdentityMismatch.code());
    }
    let (mut send, mut recv) = connection
        .open_bi()
        .await
        .map_err(|_| LinkError::TransportProtocolError.code())?;
    let _ = send.set_priority(PRI_CONTROL);
    open_control(&mut send).await.map_err(|error| error.code())?;
    let mut client_nonce = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut client_nonce);
    write_control(
        &mut send,
        &ControlMessage::PairingHello {
            pairing_id: ticket.pairing_id.clone(),
            client_nonce,
            profile: ticket.profile.clone(),
            device_label: label.chars().take(80).collect(),
            platform: std::env::consts::OS.into(),
            app_version: env!("CARGO_PKG_VERSION").into(),
        },
    )
    .await
    .map_err(|error| error.code())?;
    let server_nonce = match read_control(&mut recv).await.map_err(|error| error.code())? {
        ControlMessage::PairingChallenge { server_nonce } => server_nonce,
        ControlMessage::ConnectionRejected { code } => return Err(leak_code(code)),
        _ => return Err(LinkError::PairingInvalid.code()),
    };
    let proof = client_proof(
        &invite_secret,
        &ticket.pairing_id,
        &ticket.host.endpoint_id,
        &device_endpoint,
        &client_nonce,
        &server_nonce,
        &ticket.profile,
    );
    invite_secret.zeroize();
    write_control(&mut send, &ControlMessage::PairingProof { proof })
        .await
        .map_err(|error| error.code())?;
    let phrase = match read_control(&mut recv).await.map_err(|error| error.code())? {
        ControlMessage::PairingSafety { phrase } => phrase,
        ControlMessage::ConnectionRejected { code } => return Err(leak_code(code)),
        _ => return Err(LinkError::PairingInvalid.code()),
    };
    let mut id = [0u8; 8];
    rand::thread_rng().fill_bytes(&mut id);
    let attempt_id = hex::encode(id);
    state.lock().await.pairing.insert(
        attempt_id.clone(),
        PairingAttempt {
            ticket,
            send,
            recv,
            connection,
            endpoint,
            started: Instant::now(),
        },
    );
    Ok(json!({
        "attemptId": attempt_id,
        "safetyPhrase": phrase,
        "state": "safety-ready",
    }))
}

/// The longest the owner's approval is awaited once the device began.
const CONFIRMATION_WINDOW: Duration = Duration::from_secs(120);
/// Room for a commit the host started just before the link expired.
const EXPIRY_GRACE: Duration = Duration::from_secs(5);

/// When waiting for the owner's approval ends: the window from the start, or
/// shortly after the link itself expires, whichever comes first.
fn confirmation_deadline(expires_at: &str, started: Instant) -> Instant {
    let window = started + CONFIRMATION_WINDOW;
    let Ok(expires) = polyth_link_core::timefmt::parse_rfc3339_to_unix_ms(expires_at) else {
        return window;
    };
    let left = expires.saturating_sub(polyth_link_core::timefmt::now_unix_ms());
    window.min(Instant::now() + Duration::from_millis(left) + EXPIRY_GRACE)
}

async fn confirm_pairing(
    state: Arc<Mutex<ClientState>>,
    params: Value,
) -> Result<Value, &'static str> {
    let id = params
        .get("attemptId")
        .and_then(Value::as_str)
        .ok_or(LinkError::PairingInvalid.code())?;
    let mut attempt = state
        .lock()
        .await
        .pairing
        .remove(id)
        .ok_or(LinkError::PairingInvalid.code())?;
    let policy = ticket_policy(&attempt.ticket)?;
    let (data_dir, metadata_lock, web_dist) = {
        let guard = state.lock().await;
        (
            guard.data_dir.clone(),
            guard.metadata_lock.clone(),
            guard.web_dist.clone(),
        )
    };
    {
        let _metadata = metadata_lock.lock().await;
        if persist_metadata(
            &data_dir,
            &attempt.ticket.host.endpoint_id,
            attempt.ticket.host.label.as_deref().unwrap_or("Polyth"),
            attempt.ticket.candidates.first(),
            &attempt.ticket.pairing_id,
            "prepared",
            None,
        )
        .is_err()
        {
            let _ = write_control(&mut attempt.send, &ControlMessage::ClientStorageFailed).await;
            attempt.connection.close(0u32.into(), b"storage-failed");
            attempt.endpoint.close().await;
            return Err(LinkError::PairingStorageFailed.code());
        }
    }
    write_control(&mut attempt.send, &ControlMessage::PairingDeviceConfirmed)
        .await
        .map_err(|error| error.code())?;
    let deadline = confirmation_deadline(&attempt.ticket.expires_at, attempt.started);
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        // The owner must approve while the link lives. Past it the host lets
        // the pairing go, which reads here as a lost connection, or never
        // answers at all: either way the link expired.
        let message = match tokio::time::timeout(remaining, read_control(&mut attempt.recv)).await {
            Ok(Ok(message)) => message,
            Ok(Err(error)) if Instant::now() < deadline => return Err(error.code()),
            _ => {
                attempt.connection.close(0u32.into(), b"pairing-expired");
                attempt.endpoint.close().await;
                return Err(LinkError::PairingExpired.code());
            }
        };
        match message {
            ControlMessage::PairingCommitted {
                device_id,
                grant_revision: _,
                grants: _,
            } => {
                let connection_id = attempt.ticket.host.endpoint_id.clone();
                let transport = path_transport(&attempt.connection);
                let host_label = {
                    let _metadata = metadata_lock.lock().await;
                    persist_metadata(
                        &data_dir,
                        &connection_id,
                        attempt.ticket.host.label.as_deref().unwrap_or("Polyth"),
                        attempt.ticket.candidates.first(),
                        &attempt.ticket.pairing_id,
                        "active",
                        Some(&device_id),
                    )
                    .and_then(|_| {
                        mark_metadata_connected(&data_dir, &connection_id, transport, None)
                    })
                    .map_err(|_| LinkError::PairingStorageFailed.code())?
                };
                let (link, link_rx) = watch::channel(Some(attempt.connection.clone()));
                let probe = Arc::new(Notify::new());
                let route = HostRoute::new(
                    &attempt.endpoint,
                    policy,
                    endpoint_addr_from_ticket(&attempt.ticket)
                        .unwrap_or_else(|_| iroh::EndpointAddr::new(attempt.connection.remote_id())),
                );
                let proxy = start_proxy(
                    link_rx,
                    web_dist,
                    data_dir.clone(),
                    connection_id.clone(),
                    preferred_port(&params),
                    new_launch(state.lock().await.started_at_ms),
                )
                    .await
                    .map_err(|_| LinkError::ProxyBootstrapInvalid.code())?;
                let origin = proxy.origin.clone();
                let bootstrap = proxy.bootstrap.clone();
                let proxy_listener = proxy.listener.clone();
                let trace = proxy.launch.clone();
                let generation;
                let previous;
                {
                    let mut guard = state.lock().await;
                    guard.revoked_hosts.remove(&connection_id);
                    generation = next_generation(&mut guard);
                    previous = guard.sessions.insert(
                        connection_id.clone(),
                        LiveSession {
                            generation,
                            connection_id: connection_id.clone(),
                            host_endpoint_id: connection_id.clone(),
                            host_label,
                            endpoint: Some(attempt.endpoint.clone()),
                            link,
                            probe: probe.clone(),
                            proxy,
                        },
                    );
                }
                if let Some(previous) = previous {
                    close_session(previous, b"replaced").await;
                }
                spawn_control_loop(
                    state.clone(),
                    generation,
                    Link {
                        endpoint: attempt.endpoint,
                        connection: attempt.connection,
                        send: attempt.send,
                        recv: attempt.recv,
                        server_label: None,
                    },
                    route,
                    proxy_listener,
                    probe,
                    trace,
                );
                return Ok(json!({
                    "connectionId": connection_id,
                    "origin": origin,
                    "bootstrap": bootstrap,
                    "bootstrapUrl": bootstrap,
                    "deviceId": device_id,
                }));
            }
            ControlMessage::ConnectionRejected { code } => return Err(leak_code(code)),
            ControlMessage::DeviceRevoked => return Err(LinkError::DeviceRevoked.code()),
            ControlMessage::Ping { nonce } => {
                let _ = write_control(&mut attempt.send, &ControlMessage::Pong { nonce }).await;
            }
            _ => {}
        }
    }
}

async fn connect_existing(
    state: Arc<Mutex<ClientState>>,
    params: Value,
    mode: ExistingConnectionMode,
) -> Result<Value, &'static str> {
    let connect_started_at = now_ms();
    let id = params
        .get("connectionId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or(LinkError::DeviceUnknown.code())?;
    let live = {
        let guard = state.lock().await;
        if guard.revoked_hosts.contains(id) {
            return Err(LinkError::DeviceRevoked.code());
        }
        guard.sessions.get(id).filter(|session| !session.proxy.listener.is_closed()).map(|session| {
            (
                session.proxy.origin.clone(),
                session.proxy.boot.clone(),
                session.proxy.probe(),
                session.proxy.launch.clone(),
                session.link.subscribe(),
            )
        })
    };
    // A session whose loopback origin died is replaced below, not reused:
    // handing out its bootstrap would send the WebView to a port nobody serves.
    let live = match live {
        Some((origin, boot, probe, trace, link)) if ensure_loopback(&probe).await => {
            Some((origin, boot, trace, link))
        }
        _ => None,
    };
    if let Some((origin, boot, trace, link)) = live {
        // The launch connect opens the origin before its link (`open_before_link`).
        // `connect` still means "the server answered": while that first link
        // has not come up it waits for it, so an unreachable server is said
        // here, on the connection screen, and not found out by a page.
        if !launch_marked(&trace, "helloAt") && !prestart_asked(&params) {
            current_link(link, FIRST_LINK_WAIT)
                .await
                .map_err(|error| error.code())?;
        }
        // The screen asked to open a link that was already up (the launch
        // connect got there first): the timeline shows how long it stood ready.
        mark_launch(&trace, "openAskedAt");
        let bootstrap = {
            let mut boot = boot.lock().await;
            boot.mint_fresh_nonce();
            boot.bootstrap_url()
        };
        let mut result = json!({
            "origin": origin,
            "bootstrap": bootstrap,
            "bootstrapUrl": bootstrap,
            "connectionId": id,
        });
        if mode == ExistingConnectionMode::RecoverPrepared {
            result["state"] = Value::String("connected".into());
        }
        return Ok(result);
    }
    let (data_dir, web_dist, metadata_lock, runtime_started_at) = {
        let guard = state.lock().await;
        (
            guard.data_dir.clone(),
            guard.web_dist.clone(),
            guard.metadata_lock.clone(),
            guard.started_at_ms,
        )
    };
    let launch = new_launch(runtime_started_at);
    mark_launch_value(&launch, "connectStartedAt", json!(connect_started_at));
    if prestart_asked(&params) {
        mark_launch_value(&launch, "prestart", json!(true));
    }
    let identity_path = data_dir.join("hosts").join(id).join("identity");
    let identity = identity::load_existing(&identity_path).map_err(identity_error_code)?;
    mark_launch(&launch, "identityLoadedAt");
    let (policy, saved_direct, saved_relays, saved_label) = {
        let _metadata = metadata_lock.lock().await;
        let saved = read_metadata(&metadata_path(&data_dir)).map_err(|error| error.code())?;
        let item = saved
            .iter()
            .find(|item| item.get("id").and_then(Value::as_str) == Some(id))
            .ok_or(LinkError::DeviceUnknown.code())?;
        if item.get("hostEndpointId").and_then(Value::as_str) != Some(id) {
            return Err(LinkError::HostIdentityMismatch.code());
        }
        if item.get("revoked").and_then(Value::as_bool) == Some(true)
            || item.get("pairingState").and_then(Value::as_str) == Some("revoked")
        {
            return Err(LinkError::DeviceRevoked.code());
        }
        match (mode, item.get("pairingState").and_then(Value::as_str)) {
            (ExistingConnectionMode::Active, Some("active"))
            | (ExistingConnectionMode::RecoverPrepared, Some("prepared")) => {}
            _ => return Err(LinkError::DeviceUnknown.code()),
        }
        let strings = |field: &str| -> Result<Vec<String>, &'static str> {
            match item.get(field) {
                None => Ok(Vec::new()),
                Some(Value::Array(values)) => values
                    .iter()
                    .map(|value| {
                        value
                            .as_str()
                            .map(str::to_string)
                            .ok_or(LinkError::PairingStorageFailed.code())
                    })
                    .collect(),
                Some(_) => Err(LinkError::PairingStorageFailed.code()),
            }
        };
        let policy = transport_policy(
            item.get("activePolicy")
                .and_then(Value::as_str)
                .unwrap_or("direct-preferred"),
        )?;
        (
            policy,
            strings("directAddresses")?,
            strings("relayUrls")?,
            display_label(item),
        )
    };
    let identity_endpoint_id = identity.endpoint_id();
    let endpoint = bind_link_endpoint(identity.secret_key(), policy)
        .await
        .map_err(|_| LinkError::TransportUnavailable.code())?;
    mark_launch(&launch, "endpointBoundAt");
    let host_id: iroh::EndpointId = id
        .parse()
        .map_err(|_| LinkError::HostIdentityMismatch.code())?;
    let mut addr = iroh::EndpointAddr::new(host_id);
    for item in saved_direct {
        let socket = item
            .parse()
            .map_err(|_| LinkError::PairingStorageFailed.code())?;
        addr = addr.with_ip_addr(socket);
    }
    for relay in saved_relays {
        let url = relay
            .parse::<iroh::RelayUrl>()
            .map_err(|_| LinkError::PairingStorageFailed.code())?;
        addr = addr.with_relay_url(url);
    }
    let route = HostRoute::new(&endpoint, policy, addr.clone());
    if prestart_asked(&params) && mode == ExistingConnectionMode::Active {
        return open_before_link(
            state,
            OriginFirst {
                id: id.to_string(),
                endpoint,
                route,
                launch,
                web_dist,
                data_dir,
                metadata_lock,
                preferred_port: preferred_port(&params),
                host_label: saved_label,
            },
        )
        .await;
    }
    let connection = dial_host(&endpoint, addr)
        .await
        .map_err(|_| LinkError::TransportUnavailable.code())?;
    mark_launch(&launch, "linkConnectedAt");
    if connection.remote_id().to_string() != id {
        connection.close(0u32.into(), b"identity-mismatch");
        endpoint.close().await;
        return Err(LinkError::HostIdentityMismatch.code());
    }
    let (mut send, mut recv) = connection
        .open_bi()
        .await
        .map_err(|_| LinkError::TransportProtocolError.code())?;
    let _ = send.set_priority(PRI_CONTROL);
    open_control(&mut send).await.map_err(|error| error.code())?;
    write_control(
        &mut send,
        &ControlMessage::ConnectionHello {
            version: PROTOCOL_VERSION,
            device_endpoint: identity_endpoint_id.clone(),
        },
    )
    .await
    .map_err(|error| error.code())?;
    let response = read_control(&mut recv).await.map_err(|error| {
        if closed_as_revoked(&connection) {
            LinkError::DeviceRevoked.code()
        } else {
            error.code()
        }
    })?;
    if mode == ExistingConnectionMode::RecoverPrepared && authoritative_orphan(&response) {
        connection.close(0u32.into(), b"orphaned-pairing");
        endpoint.close().await;
        return Ok(json!({
            "state": "orphaned",
            "connectionId": id,
            "identityEndpointId": identity_endpoint_id,
        }));
    }
    let server_label = validate_connection_response(response)?;
    let transport = path_transport(&connection);
    mark_launch(&launch, "helloAt");
    mark_launch_value(&launch, "path", json!(transport));
    let host_label = {
        let _metadata = metadata_lock.lock().await;
        mark_metadata_connected(&data_dir, id, transport, server_label.as_deref())
            .map_err(|_| LinkError::PairingStorageFailed.code())?
    };
    let (link, link_rx) = watch::channel(Some(connection.clone()));
    let probe = Arc::new(Notify::new());
    let proxy = start_proxy(
        link_rx,
        web_dist,
        data_dir.clone(),
        id.to_string(),
        preferred_port(&params),
        launch.clone(),
    )
    .await
        .map_err(|_| LinkError::ProxyBootstrapInvalid.code())?;
    mark_launch(&launch, "proxyBoundAt");
    let origin = proxy.origin.clone();
    let bootstrap = proxy.bootstrap.clone();
    let proxy_listener = proxy.listener.clone();
    let trace = proxy.launch.clone();
    let generation;
    let previous;
    {
        let mut guard = state.lock().await;
        if guard.revoked_hosts.contains(id) {
            proxy.listener.close();
            connection.close(0u32.into(), b"revoked");
            endpoint.close().await;
            return Err(LinkError::DeviceRevoked.code());
        }
        generation = next_generation(&mut guard);
        previous = guard.sessions.insert(
            id.to_string(),
            LiveSession {
                generation,
                connection_id: id.to_string(),
                host_endpoint_id: id.to_string(),
                host_label,
                endpoint: Some(endpoint.clone()),
                link,
                probe: probe.clone(),
                proxy,
            },
        );
    }
    if let Some(previous) = previous {
        close_session(previous, b"replaced").await;
    }
    spawn_control_loop(
        state.clone(),
        generation,
        Link {
            endpoint,
            connection,
            send,
            recv,
            server_label: None,
        },
        route,
        proxy_listener,
        probe,
        trace,
    );
    let mut result = json!({
        "origin": origin,
        "bootstrap": bootstrap,
        "bootstrapUrl": bootstrap,
        "connectionId": id,
    });
    if mode == ExistingConnectionMode::RecoverPrepared {
        result["state"] = Value::String("connected".into());
    }
    Ok(result)
}

fn prestart_asked(params: &Value) -> bool {
    params.get("prestart").and_then(Value::as_bool) == Some(true)
}

fn launch_marked(launch: &LaunchPhases, phase: &str) -> bool {
    launch
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .contains_key(phase)
}

/// What the launch connect has in hand once its endpoint is bound.
struct OriginFirst {
    id: String,
    endpoint: iroh::Endpoint,
    route: HostRoute,
    launch: LaunchPhases,
    web_dist: Option<PathBuf>,
    data_dir: PathBuf,
    metadata_lock: Arc<Mutex<()>>,
    preferred_port: Option<u16>,
    host_label: String,
}

/// The launch connect: the page's origin first, its link behind it.
///
/// A session without a link is the state every lost link already passes
/// through: the proxy serves the shell from disk and parks `/api` and `/ws`
/// until a link is published. Starting there lets the page load and boot while
/// the handshake runs, instead of after it. The identity, the pairing record
/// and the revocation list were checked before this point, exactly as for a
/// `connect`; what is still open is whether the host answers, and a host that
/// refuses ends the session the same way a refused reconnect does.
async fn open_before_link(
    state: Arc<Mutex<ClientState>>,
    origin: OriginFirst,
) -> Result<Value, &'static str> {
    let OriginFirst {
        id,
        endpoint,
        route,
        launch,
        web_dist,
        data_dir,
        metadata_lock,
        preferred_port,
        host_label,
    } = origin;
    let (link, link_rx) = watch::channel(None);
    let probe = Arc::new(Notify::new());
    let proxy = match start_proxy(
        link_rx,
        web_dist,
        data_dir.clone(),
        id.clone(),
        preferred_port,
        launch.clone(),
    )
    .await
    {
        Ok(proxy) => proxy,
        Err(_) => {
            endpoint.close().await;
            return Err(LinkError::ProxyBootstrapInvalid.code());
        }
    };
    mark_launch(&launch, "proxyBoundAt");
    let proxy_listener = proxy.listener.clone();
    let trace = proxy.launch.clone();
    let generation;
    let previous;
    {
        let mut guard = state.lock().await;
        if guard.revoked_hosts.contains(&id) {
            proxy.listener.close();
            drop(guard);
            endpoint.close().await;
            return Err(LinkError::DeviceRevoked.code());
        }
        generation = next_generation(&mut guard);
        previous = guard.sessions.insert(
            id.clone(),
            LiveSession {
                generation,
                connection_id: id.clone(),
                host_endpoint_id: id.clone(),
                host_label,
                endpoint: None,
                link,
                probe: probe.clone(),
                proxy,
            },
        );
    }
    if let Some(previous) = previous {
        close_session(previous, b"replaced").await;
    }
    tokio::spawn(dial_first_link(
        state,
        generation,
        endpoint,
        route,
        proxy_listener,
        probe,
        trace,
        data_dir,
        metadata_lock,
    ));
    Ok(json!({ "connectionId": id }))
}

/// Brings up the first link of a session opened origin-first, then hands it to
/// the control loop. Until then it retries like a lost link does, and a
/// return to the foreground cuts its backoff the same way.
#[allow(clippy::too_many_arguments)]
async fn dial_first_link(
    state: Arc<Mutex<ClientState>>,
    generation: u64,
    endpoint: iroh::Endpoint,
    route: HostRoute,
    proxy_listener: OwnedLoopback,
    probe: Arc<Notify>,
    trace: LaunchPhases,
    data_dir: PathBuf,
    metadata_lock: Arc<Mutex<()>>,
) {
    let link = match redial(&state, generation, Some(endpoint), &DIAL_STARTS, &route, &probe).await {
        Redialed::Link(link) => link,
        Redialed::SessionOver => return,
        Redialed::Rejected { revoked } => {
            proxy_listener.close();
            finish_session(state, &route.host_id, generation, revoked).await;
            return;
        }
    };
    mark_launch(&trace, "linkConnectedAt");
    let transport = path_transport(&link.connection);
    mark_launch(&trace, "helloAt");
    mark_launch_value(&trace, "path", json!(transport));
    let host_label = {
        let _metadata = metadata_lock.lock().await;
        mark_metadata_connected(&data_dir, &route.host_id, transport, link.server_label.as_deref()).ok()
    };
    if !publish_link(&state, &route.host_id, generation, Some(&link)).await {
        link.connection.close(0u32.into(), b"closed");
        return;
    }
    if let Some(host_label) = host_label {
        let mut guard = state.lock().await;
        if let Some(session) = guard
            .sessions
            .get_mut(&route.host_id)
            .filter(|session| session.generation == generation)
        {
            session.host_label = host_label;
        }
    }
    spawn_control_loop(state, generation, link, route, proxy_listener, probe, trace);
}

/// The page's address for a session that is already open, whether or not its
/// link is up yet: what lets a launch go to the page without the connection
/// screen. It opens nothing itself; without such a session the caller connects
/// the ordinary way.
async fn open_prestarted(
    state: Arc<Mutex<ClientState>>,
    params: Value,
) -> Result<Value, &'static str> {
    let id = params
        .get("connectionId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or(LinkError::DeviceUnknown.code())?;
    let live = {
        let guard = state.lock().await;
        if guard.revoked_hosts.contains(id) {
            return Err(LinkError::DeviceRevoked.code());
        }
        guard
            .sessions
            .get(id)
            .filter(|session| !session.proxy.listener.is_closed())
            .map(|session| {
                (
                    session.proxy.origin.clone(),
                    session.proxy.boot.clone(),
                    session.proxy.probe(),
                    session.proxy.launch.clone(),
                )
            })
    };
    let Some((origin, boot, probe, trace)) = live else {
        return Err(LinkError::TransportUnavailable.code());
    };
    if !ensure_loopback(&probe).await {
        return Err(LinkError::TransportUnavailable.code());
    }
    mark_launch(&trace, "openAskedAt");
    mark_launch_value(&trace, "earlyOpen", json!(true));
    let bootstrap = {
        let mut boot = boot.lock().await;
        boot.mint_fresh_nonce();
        boot.bootstrap_url()
    };
    Ok(json!({
        "origin": origin,
        "bootstrap": bootstrap,
        "bootstrapUrl": bootstrap,
        "connectionId": id,
    }))
}

/// The server's current name on success, when the host sends one.
fn validate_connection_response(message: ControlMessage) -> Result<Option<String>, &'static str> {
    match message {
        ControlMessage::ConnectionAccepted {
            version,
            host_label,
            ..
        } if version == PROTOCOL_VERSION => Ok(host_label
            .as_deref()
            .and_then(polyth_link_core::clean_label)),
        ControlMessage::ConnectionAccepted { .. } => {
            Err(LinkError::TransportVersionUnsupported.code())
        }
        ControlMessage::DeviceRevoked => Err(LinkError::DeviceRevoked.code()),
        ControlMessage::ConnectionRejected { code } => Err(leak_code(code)),
        _ => Err(LinkError::TransportProtocolError.code()),
    }
}

fn authoritative_orphan(message: &ControlMessage) -> bool {
    matches!(
        message,
        ControlMessage::ConnectionRejected { code }
            if code == "pairing-invalid" || code == "device-unknown"
    )
}

/// How the invitation lets this device reach the host.
fn ticket_policy(ticket: &PairingTicket) -> Result<TransportPolicy, &'static str> {
    ticket
        .candidates
        .first()
        .map_or(Ok(TransportPolicy::DirectPreferred), |candidate| {
            transport_policy(&candidate.policy)
        })
}

fn transport_policy(value: &str) -> Result<TransportPolicy, &'static str> {
    match value {
        "direct-preferred" | "" => Ok(TransportPolicy::DirectPreferred),
        "relay-only" => Ok(TransportPolicy::RelayOnly),
        "air-gapped" => Ok(TransportPolicy::AirGapped),
        _ => Err(LinkError::PairingInvalid.code()),
    }
}

fn identity_error_code(error: identity::IdentityError) -> &'static str {
    match error {
        identity::IdentityError::Corrupt | identity::IdentityError::UnsupportedVersion => {
            LinkError::HostIdentityCorrupt.code()
        }
        identity::IdentityError::NotFound
        | identity::IdentityError::Permission
        | identity::IdentityError::Io => LinkError::PairingStorageFailed.code(),
    }
}

fn next_generation(state: &mut ClientState) -> u64 {
    state.next_generation = state.next_generation.wrapping_add(1);
    if state.next_generation == 0 {
        state.next_generation = 1;
    }
    state.next_generation
}

async fn close_session(session: LiveSession, reason: &'static [u8]) {
    session.proxy.listener.close();
    if let Some(connection) = session.link.send_replace(None) {
        connection.close(0u32.into(), reason);
    }
    session.probe.notify_one();
    if let Some(endpoint) = session.endpoint {
        endpoint.close().await;
    }
}

/// The loopback port a caller would like the proxy to keep. The port is part of
/// the page's origin, so a desktop window keeps its origin storage from one
/// launch to the next; a taken port falls back to a free one.
fn preferred_port(params: &Value) -> Option<u16> {
    params
        .get("preferredPort")
        .and_then(Value::as_u64)
        .and_then(|port| u16::try_from(port).ok())
        .filter(|port| *port != 0)
}

fn loopback_port_path(data_dir: &Path, connection_id: &str) -> PathBuf {
    data_dir.join("hosts").join(connection_id).join("loopback-port")
}

fn read_loopback_port(path: &Path) -> Option<u16> {
    std::fs::read_to_string(path)
        .ok()?
        .trim()
        .parse::<u16>()
        .ok()
        .filter(|port| *port != 0)
}

fn write_loopback_port(path: &Path, port: u16) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
    let mut options = std::fs::OpenOptions::new();
    options.create(true).truncate(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&tmp)?;
    std::io::Write::write_all(&mut file, port.to_string().as_bytes())?;
    file.sync_all()?;
    std::fs::rename(&tmp, path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// Ports remembered by every connection except `connection_id`.
fn foreign_loopback_ports(data_dir: &Path, connection_id: &str) -> HashSet<u16> {
    let mut ports = HashSet::new();
    let Ok(entries) = std::fs::read_dir(data_dir.join("hosts")) else {
        return ports;
    };
    for entry in entries.flatten() {
        if entry.file_name().to_str() == Some(connection_id) {
            continue;
        }
        if let Some(port) = read_loopback_port(&entry.path().join("loopback-port")) {
            ports.insert(port);
        }
    }
    ports
}

/// Binds the proxy's loopback port. An explicit port wins and leaves the memory
/// alone. Otherwise the connection's remembered port is preferred (a taken one
/// falls back to a free port without changing the memory) and a first launch
/// remembers what it got. A loopback origin's storage belongs to one paired
/// server, so a port another connection remembers is never handed out here.
/// The `Option` is the port the bind was asked to keep.
async fn bind_connection_loopback(
    data_dir: &Path,
    connection_id: &str,
    explicit: Option<u16>,
) -> Result<
    (
        tokio::net::TcpListener,
        polyth_link_core::local_proxy::OwnedLoopback,
        Option<u16>,
    ),
    LinkError,
> {
    use polyth_link_core::local_proxy::bind_owned_loopback_on;
    if let Some(port) = explicit {
        let (listener, owned) = bind_owned_loopback_on(Some(port)).await?;
        return Ok((listener, owned, Some(port)));
    }
    let path = loopback_port_path(data_dir, connection_id);
    let remembered = read_loopback_port(&path);
    let foreign = foreign_loopback_ports(data_dir, connection_id);
    let mut want = remembered;
    // Rejected listeners stay bound until the loop ends so the OS cannot hand
    // the same port out again.
    let mut rejected = Vec::new();
    for _ in 0..8 {
        let (listener, owned) = bind_owned_loopback_on(want).await?;
        if Some(owned.port) != remembered && foreign.contains(&owned.port) {
            rejected.push(listener);
            want = None;
            continue;
        }
        if remembered.is_none() {
            // Best effort: a failed write only costs the next launch its port.
            let _ = write_loopback_port(&path, owned.port);
        }
        return Ok((listener, owned, remembered));
    }
    Err(LinkError::TransportUnavailable)
}

async fn start_proxy(
    link: watch::Receiver<Option<Connection>>,
    web_dist: Option<PathBuf>,
    data_dir: PathBuf,
    connection_scope: String,
    preferred_port: Option<u16>,
    launch: LaunchPhases,
) -> Result<ProxyHandle, LinkError> {
    let (listener, owned, wanted) =
        bind_connection_loopback(&data_dir, &connection_scope, preferred_port).await?;
    let port = owned.port;
    mark_launch_value(&launch, "portReused", json!(wanted == Some(port)));
    let trace = launch.clone();
    let closer = owned.clone();
    let boot = Arc::new(Mutex::new(ProxyBootstrap::new(port)));
    let bootstrap = boot.lock().await.bootstrap_url();
    let origin = format!("http://127.0.0.1:{port}");
    let mut shutdown_rx = owned.subscribe();
    let boot_handle = boot.clone();
    let storage_lock = Arc::new(Mutex::new(()));
    let control = Arc::new(LoopbackControl::default());
    let loop_control = control.clone();
    tokio::spawn(async move {
        let control = loop_control;
        let mut listener = Some(listener);
        let mut failures = 0usize;
        loop {
            let event = match listener.as_ref() {
                Some(current) => tokio::select! {
                    _ = shutdown_rx.changed() => AcceptEvent::Shutdown,
                    _ = control.rebind.notified() => AcceptEvent::Rebind,
                    _ = defunct_signal(&control) => AcceptEvent::Defunct,
                    accepted = current.accept() => AcceptEvent::Accepted(accepted),
                },
                // Only a simulated defunct socket parks here (tests).
                None => tokio::select! {
                    _ = shutdown_rx.changed() => AcceptEvent::Shutdown,
                    _ = control.rebind.notified() => AcceptEvent::Rebind,
                },
            };
            let accepted = match event {
                AcceptEvent::Shutdown => break,
                AcceptEvent::Defunct => {
                    drop(listener.take());
                    continue;
                }
                AcceptEvent::Rebind => {
                    // Release the dead socket before reclaiming its port.
                    drop(listener.take());
                    listener = rebind_loopback(port).await;
                    failures = 0;
                    if listener.is_none() {
                        break;
                    }
                    continue;
                }
                AcceptEvent::Accepted(accepted) => accepted,
            };
            let Ok((stream, peer)) = accepted else {
                failures += 1;
                tokio::time::sleep(Duration::from_millis(50)).await;
                if failures >= TRANSIENT_ACCEPT_FAILURES {
                    drop(listener.take());
                    listener = rebind_loopback(port).await;
                    failures = 0;
                    if listener.is_none() {
                        break;
                    }
                }
                continue;
            };
            failures = 0;
            control.record_accepted(peer.port());
            let link = link.clone();
            let web_dist = web_dist.clone();
            let boot = boot.clone();
            let data_dir = data_dir.clone();
            let connection_scope = connection_scope.clone();
            let storage_lock = storage_lock.clone();
            let launch = launch.clone();
            tokio::spawn(async move {
                let _ = handle_proxy_conn(
                    stream,
                    link,
                    web_dist,
                    boot,
                    data_dir,
                    connection_scope,
                    storage_lock,
                    launch,
                )
                .await;
            });
        }
        // Whatever ended the loop, the origin is gone: let status/connect see
        // it so the native shell reconnects instead of trusting a dead port.
        closer.close();
    });
    Ok(ProxyHandle {
        origin,
        bootstrap,
        boot: boot_handle,
        listener: owned,
        control,
        launch: trace,
    })
}

enum AcceptEvent {
    Shutdown,
    Rebind,
    Defunct,
    Accepted(std::io::Result<(TcpStream, std::net::SocketAddr)>),
}

#[cfg(test)]
async fn defunct_signal(control: &LoopbackControl) {
    control.defunct.notified().await
}

#[cfg(not(test))]
async fn defunct_signal(_control: &LoopbackControl) {
    std::future::pending::<()>().await
}

impl LoopbackControl {
    fn record_accepted(&self, peer_port: u16) {
        {
            let mut accepted = self.accepted.lock().unwrap_or_else(|error| error.into_inner());
            if accepted.len() >= ACCEPTED_PORT_HISTORY {
                accepted.pop_front();
            }
            accepted.push_back(peer_port);
        }
        self.accepted_changed.notify_waiters();
    }

    fn take_accepted(&self, peer_port: u16) -> bool {
        let mut accepted = self.accepted.lock().unwrap_or_else(|error| error.into_inner());
        match accepted.iter().position(|port| *port == peer_port) {
            Some(index) => {
                accepted.remove(index);
                true
            }
            None => false,
        }
    }
}

/// True when this proxy's accept loop takes a fresh loopback connection. A
/// bare TCP connect is not enough: a reclaimed listener can still complete
/// the handshake in the kernel without ever handing the socket to us.
async fn loopback_answers(probe: &LoopbackProbe) -> bool {
    let attempt = async {
        let stream = TcpStream::connect(("127.0.0.1", probe.listener.port)).await.ok()?;
        let probe_port = stream.local_addr().ok()?.port();
        loop {
            let changed = probe.control.accepted_changed.notified();
            if probe.control.take_accepted(probe_port) {
                // Closing right away ends the handler at its first read.
                drop(stream);
                return Some(());
            }
            changed.await;
        }
    };
    matches!(
        tokio::time::timeout(LOOPBACK_PROBE_TIMEOUT, attempt).await,
        Ok(Some(()))
    )
}

/// Keep a proxy's origin serving or mark it closed. A dead listener is asked
/// to reclaim its port (the page's origin, cookie and storage stay valid);
/// when that fails the listener is closed so callers replace the session.
async fn ensure_loopback(probe: &LoopbackProbe) -> bool {
    ensure_loopback_outcome(probe).await != LoopbackOutcome::Closed
}

/// What keeping a proxy's origin serving took.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LoopbackOutcome {
    /// The listener took a connection as it was.
    Answered,
    /// Its socket was dead and the same port was bound again.
    Rebound,
    /// The port could not be served again: the origin is gone.
    Closed,
}

impl LoopbackOutcome {
    fn label(self) -> &'static str {
        match self {
            Self::Answered => "ok",
            Self::Rebound => "rebound",
            Self::Closed => "closed",
        }
    }
}

async fn ensure_loopback_outcome(probe: &LoopbackProbe) -> LoopbackOutcome {
    if probe.listener.is_closed() {
        return LoopbackOutcome::Closed;
    }
    if loopback_answers(probe).await {
        return LoopbackOutcome::Answered;
    }
    probe.control.rebind.notify_one();
    let deadline = Instant::now() + LOOPBACK_RECOVERY_WAIT;
    while Instant::now() < deadline && !probe.listener.is_closed() {
        tokio::time::sleep(Duration::from_millis(100)).await;
        if loopback_answers(probe).await {
            return LoopbackOutcome::Rebound;
        }
    }
    probe.listener.close();
    LoopbackOutcome::Closed
}

/// Consecutive accept errors tolerated before the listener counts as dead.
const TRANSIENT_ACCEPT_FAILURES: usize = 3;

/// iOS may reclaim a suspended app's listening socket. Rebinding the same
/// port keeps the page's origin and proxy cookie valid; `None` when the port
/// cannot be reclaimed.
async fn rebind_loopback(port: u16) -> Option<tokio::net::TcpListener> {
    for attempt in 1..=5u64 {
        if let Ok(listener) = tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
            return Some(listener);
        }
        tokio::time::sleep(Duration::from_millis(100 * attempt)).await;
    }
    None
}

#[allow(clippy::too_many_arguments)]
async fn handle_proxy_conn(
    mut stream: TcpStream,
    link: watch::Receiver<Option<Connection>>,
    web_dist: Option<PathBuf>,
    boot: Arc<Mutex<ProxyBootstrap>>,
    data_dir: PathBuf,
    connection_scope: String,
    storage_lock: Arc<Mutex<()>>,
    launch: LaunchPhases,
) -> Result<(), LinkError> {
    let parsed = read_http_head(&mut stream, Limits::v1().http_head_bytes).await?;
    let method = parsed.method.clone().unwrap_or_else(|| "GET".into());
    let raw_path = parsed.path.clone().unwrap_or_else(|| "/".into());
    let (path, query) = split_path_query(&raw_path);
    let build_query = query.as_deref().and_then(|query| query_param(query, "b"));
    let build = build_query.as_deref();
    let if_none_match = parsed.header("if-none-match").map(str::to_string);
    let if_none_match = if_none_match.as_deref();
    let port = stream
        .local_addr()
        .map_err(|_| LinkError::ProxyOriginDenied)?
        .port();
    let hosts: Vec<&str> = parsed
        .headers
        .iter()
        .filter(|(name, _)| name.eq_ignore_ascii_case("host"))
        .map(|(_, value)| value.as_str())
        .collect();
    if hosts.len() != 1 || !host_allowed(hosts[0], port) {
        write_http(&mut stream, 403, "invalid host").await?;
        return Err(LinkError::ProxyOriginDenied);
    }
    let origins: Vec<&str> = parsed
        .headers
        .iter()
        .filter(|(name, _)| name.eq_ignore_ascii_case("origin"))
        .map(|(_, value)| value.as_str())
        .collect();
    if origins.len() > 1 || origins.first().is_some_and(|origin| !origin_allowed(origin, port)) {
        write_http(&mut stream, 403, "not allowed").await?;
        return Err(LinkError::ProxyOriginDenied);
    }
    if let Some(rest) = path.strip_prefix(BOOTSTRAP_PATH_PREFIX) {
        if rest.ends_with('/') || rest.is_empty() {
            write_http(&mut stream, 400, "invalid bootstrap").await?;
            return Err(LinkError::ProxyBootstrapInvalid);
        }
        // GET serves the page; its same-origin POST consumes the nonce and
        // sets the session cookie (see `bootstrap_response`).
        let response = if method.eq_ignore_ascii_case("POST") {
            match boot.lock().await.consume_nonce(rest) {
                Ok(session) => bootstrap_claim_response(port, &session),
                Err(error) => {
                    write_http(&mut stream, 400, "invalid bootstrap").await?;
                    return Err(error);
                }
            }
        } else if method.eq_ignore_ascii_case("GET") {
            match bootstrap_redirect_target(query.as_deref()) {
                Ok(location) => bootstrap_response(&location),
                Err(error) => {
                    write_http(&mut stream, 400, "invalid redirect").await?;
                    return Err(error);
                }
            }
        } else {
            write_http(&mut stream, 405, "method not allowed").await?;
            return Err(LinkError::ProxyBootstrapInvalid);
        };
        stream
            .write_all(response.as_bytes())
            .await
            .map_err(|_| LinkError::TransportProtocolError)?;
        return Ok(());
    }
    let cookie = parsed.header("cookie");
    let session_ok = {
        let guard = boot.lock().await;
        cookie
            .and_then(|cookie| proxy_session_from_cookie_header(cookie, port))
            .map(|value| guard.session_valid(value))
            .unwrap_or(false)
    };
    if !session_ok {
        if requires_proxy_session(&method, &path) {
            write_http(&mut stream, 401, "authentication required").await?;
            return Err(LinkError::ProxySessionInvalid);
        }
        // Without a session only the public static shell is reachable.
        return serve_static(&mut stream, web_dist.as_deref(), &path, build, if_none_match).await;
    }
    if path == CLIENT_CONTEXT_PATH || path.starts_with(CLIENT_CONTEXT_STORAGE_PREFIX) {
        return handle_client_context(
            &mut stream,
            parsed,
            &method,
            &path,
            &data_dir,
            &connection_scope,
            storage_lock,
            &launch,
        )
        .await;
    }
    let websocket_path = path == "/ws" || path.starts_with("/ws/");
    if path.starts_with("/api/") || websocket_path {
        let connection = current_link(link, LINK_WAIT).await?;
        if parsed.is_websocket_upgrade() || websocket_path {
            return proxy_ws(stream, parsed, &connection, &raw_path).await;
        }
        return proxy_http(stream, parsed, &connection, &method, &raw_path).await;
    }
    serve_static(&mut stream, web_dist.as_deref(), &path, build, if_none_match).await
}

#[allow(clippy::too_many_arguments)]
async fn handle_client_context(
    stream: &mut TcpStream,
    parsed: polyth_link_core::http_io::ParsedHttpHead,
    method: &str,
    path: &str,
    data_dir: &Path,
    connection_scope: &str,
    storage_lock: Arc<Mutex<()>>,
    launch: &LaunchPhases,
) -> Result<(), LinkError> {
    if path == CLIENT_CONTEXT_PATH {
        if method != "GET" {
            return write_http(stream, 404, "not found").await;
        }
        let launch = Value::Object(launch.lock().unwrap_or_else(|error| error.into_inner()).clone());
        return write_json(
            stream,
            200,
            &json!({
                "protocolVersion": 1,
                "connectionScope": connection_scope,
                "launch": launch,
            })
            .to_string(),
        )
        .await;
    }
    let Some(key) = path.strip_prefix(CLIENT_CONTEXT_STORAGE_PREFIX) else {
        return write_http(stream, 404, "not found").await;
    };
    if !client_storage_key_valid(key) {
        return write_http(stream, 400, "invalid storage key").await;
    }
    // A PUT's body arrives from the socket, and a suspended page may never send
    // it. Read it before taking the store's lock, within a deadline: waiting
    // there would hold every other local read, and with it every session open.
    let put_body = if method == "PUT" {
        let read = tokio::time::timeout(
            Duration::from_millis(Limits::v1().header_read_timeout_ms),
            read_client_storage_body(stream, &parsed),
        )
        .await
        .unwrap_or(Err(LinkError::RequestHeaderInvalid));
        match read {
            Ok(value) => Some(value),
            Err(error) => {
                let status = if error == LinkError::RequestTooLarge { 413 } else { 400 };
                return write_http(stream, status, "invalid storage value").await;
            }
        }
    } else {
        None
    };
    let _guard = storage_lock.lock().await;
    let root = client_storage_root(data_dir, connection_scope);
    if ensure_client_storage_root(&root).is_err() {
        return write_http(stream, 400, "storage unavailable").await;
    }
    let record = root.join(key);
    match method {
        "GET" => match regular_client_storage_record(&record) {
            Ok(true) => match std::fs::read_to_string(&record) {
                Ok(value) if value.len() <= CLIENT_STORAGE_VALUE_BYTES => {
                    write_json(stream, 200, &json!({ "value": value }).to_string()).await
                }
                Ok(_) => write_http(stream, 400, "invalid storage record").await,
                Err(_) => write_http(stream, 400, "storage unavailable").await,
            },
            Ok(false) => write_http(stream, 404, "not found").await,
            Err(_) => write_http(stream, 400, "storage unavailable").await,
        },
        "DELETE" => match regular_client_storage_record(&record) {
            Ok(false) => write_empty(stream, 204).await,
            Ok(true) => match std::fs::remove_file(&record) {
                Ok(()) => write_empty(stream, 204).await,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    write_empty(stream, 204).await
                }
                Err(_) => write_http(stream, 400, "storage unavailable").await,
            }
            Err(_) => write_http(stream, 400, "storage unavailable").await,
        },
        "PUT" => match write_client_storage_record(&root, key, put_body.as_deref().unwrap_or_default()) {
            Ok(()) => write_empty(stream, 204).await,
            Err(LinkError::RequestTooLarge) => write_http(stream, 413, "storage quota exceeded").await,
            Err(_) => write_http(stream, 400, "storage unavailable").await,
        },
        _ => write_http(stream, 404, "not found").await,
    }
}

fn client_storage_key_valid(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 128
        && key.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn client_storage_root(data_dir: &Path, connection_scope: &str) -> PathBuf {
    // Encode instead of interpolating the opaque endpoint ID into a path.
    data_dir.join("client-context").join(hex::encode(connection_scope))
}

fn ensure_client_storage_root(root: &Path) -> Result<(), LinkError> {
    let Some(parent) = root.parent() else {
        return Err(LinkError::PairingStorageFailed);
    };
    ensure_private_directory(parent)?;
    ensure_private_directory(root)
}

fn ensure_private_directory(path: &Path) -> Result<(), LinkError> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_dir() && !metadata.file_type().is_symlink() => Ok(()),
        Ok(_) => Err(LinkError::PairingStorageFailed),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir(path).map_err(|_| LinkError::PairingStorageFailed)?;
            let metadata = std::fs::symlink_metadata(path).map_err(|_| LinkError::PairingStorageFailed)?;
            if metadata.file_type().is_dir() && !metadata.file_type().is_symlink() {
                Ok(())
            } else {
                Err(LinkError::PairingStorageFailed)
            }
        }
        Err(_) => Err(LinkError::PairingStorageFailed),
    }
}

fn regular_client_storage_record(path: &Path) -> Result<bool, LinkError> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_file() && !metadata.file_type().is_symlink() => Ok(true),
        Ok(_) => Err(LinkError::PairingStorageFailed),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(LinkError::PairingStorageFailed),
    }
}

async fn read_client_storage_body(
    stream: &mut TcpStream,
    parsed: &polyth_link_core::http_io::ParsedHttpHead,
) -> Result<String, LinkError> {
    if parsed.transfer_encoding_chunked()? {
        return Err(LinkError::RequestHeaderInvalid);
    }
    let length = parsed.content_length()?.ok_or(LinkError::RequestHeaderInvalid)?;
    if length > CLIENT_STORAGE_VALUE_BYTES as u64 || parsed.leftover.len() > length as usize {
        return Err(LinkError::RequestTooLarge);
    }
    let mut value = parsed.leftover.clone();
    value.resize(length as usize, 0);
    if value.len() > parsed.leftover.len() {
        stream
            .read_exact(&mut value[parsed.leftover.len()..])
            .await
            .map_err(|_| LinkError::RequestHeaderInvalid)?;
    }
    String::from_utf8(value).map_err(|_| LinkError::RequestHeaderInvalid)
}

fn write_client_storage_record(root: &Path, key: &str, value: &str) -> Result<(), LinkError> {
    if value.len() > CLIENT_STORAGE_VALUE_BYTES {
        return Err(LinkError::RequestTooLarge);
    }
    ensure_client_storage_root(root)?;
    let mut total = 0_u64;
    let mut records = 0_usize;
    for entry in std::fs::read_dir(root).map_err(|_| LinkError::PairingStorageFailed)? {
        let entry = entry.map_err(|_| LinkError::PairingStorageFailed)?;
        let name = entry.file_name();
        if name
            .to_str()
            .is_some_and(|name| name.starts_with('.') && name.ends_with(".tmp"))
        {
            let metadata = std::fs::symlink_metadata(entry.path())
                .map_err(|_| LinkError::PairingStorageFailed)?;
            if metadata.file_type().is_dir() {
                return Err(LinkError::PairingStorageFailed);
            }
            std::fs::remove_file(entry.path()).map_err(|_| LinkError::PairingStorageFailed)?;
            continue;
        }
        if name.to_str().is_none_or(|name| !client_storage_key_valid(name)) {
            continue;
        }
        let metadata = std::fs::symlink_metadata(entry.path()).map_err(|_| LinkError::PairingStorageFailed)?;
        if !metadata.file_type().is_file() || metadata.file_type().is_symlink() {
            return Err(LinkError::PairingStorageFailed);
        }
        if name != key { records += 1; total = total.saturating_add(metadata.len()); }
    }
    let record = root.join(key);
    if !regular_client_storage_record(&record)? { records += 1; }
    total = total.saturating_add(value.len() as u64);
    if records > CLIENT_STORAGE_MAX_RECORDS || total > CLIENT_STORAGE_MAX_BYTES {
        return Err(LinkError::RequestTooLarge);
    }
    let (temp, mut file) = create_client_storage_temp(root, key)?;
    use std::io::Write;
    if file.write_all(value.as_bytes()).and_then(|_| file.sync_all()).is_err() {
        let _ = std::fs::remove_file(&temp);
        return Err(LinkError::PairingStorageFailed);
    }
    std::fs::rename(&temp, &record).map_err(|_| LinkError::PairingStorageFailed)?;
    #[cfg(unix)]
    {
        std::fs::File::open(root)
            .and_then(|directory| directory.sync_all())
            .map_err(|_| LinkError::PairingStorageFailed)?;
    }
    Ok(())
}

fn create_client_storage_temp(root: &Path, key: &str) -> Result<(PathBuf, std::fs::File), LinkError> {
    for _ in 0..8 {
        let mut nonce = [0_u8; 16];
        rand::thread_rng().fill_bytes(&mut nonce);
        let temp = root.join(format!(".{key}.{}.tmp", hex::encode(nonce)));
        let mut options = OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(&temp) {
            Ok(file) => return Ok((temp, file)),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => return Err(LinkError::PairingStorageFailed),
        }
    }
    Err(LinkError::PairingStorageFailed)
}

fn split_path_query(raw: &str) -> (String, Option<String>) {
    match raw.split_once('?') {
        Some((path, query)) => (path.to_string(), Some(query.to_string())),
        None => (raw.to_string(), None),
    }
}

/// Why a control stream stopped serving a live connection.
#[derive(Debug, PartialEq, Eq)]
enum ControlEnd {
    /// The host revoked this device: the session ends for good.
    Revoked,
    /// The transport went away (suspend, network change, host restart).
    Lost,
}

/// A liveness Ping waiting for its Pong.
#[derive(Clone, Copy)]
struct PendingProbe {
    nonce: [u8; 16],
    deadline: tokio::time::Instant,
    give_up_at: tokio::time::Instant,
    /// STREAM frames received when the deadline was last set.
    stream_frames: u64,
    /// When a still silent link gets a spare connection dialed next to it.
    hedge_at: tokio::time::Instant,
    /// STREAM frames received when that silence began to count.
    silent_from: u64,
    hedged: bool,
    /// This process stood still for `FROZEN_LINK_STALE` before the Ping.
    frozen: bool,
}

impl PendingProbe {
    /// Whether nothing speaks for the link so far. Data does, a Pong may just
    /// be queued behind it, but not after a freeze: what the host sent before
    /// it dropped the link was held up on the way and comes in now.
    fn is_silent(&self, stream_frames: u64) -> bool {
        self.frozen || stream_frames == self.silent_from
    }
}

/// Ask the host to answer now. `hedge_after` is how long the link may stay
/// silent before a spare is dialed next to it; `None` when the Ping could not
/// be written.
async fn start_probe(
    send: &mut SendStream,
    connection: &Connection,
    hedge_after: Duration,
    frozen_from: Option<u64>,
    trace: &LaunchPhases,
) -> Option<PendingProbe> {
    let mut nonce = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut nonce);
    write_control(send, &ControlMessage::Ping { nonce }).await.ok()?;
    mark_resume_probe(trace, frozen_from);
    let now = tokio::time::Instant::now();
    let stream_frames = connection.stats().frame_rx.stream;
    Some(PendingProbe {
        nonce,
        deadline: now + LIVENESS_TIMEOUT,
        give_up_at: now + LIVENESS_BUSY_LIMIT,
        stream_frames,
        hedge_at: now + hedge_after,
        silent_from: stream_frames,
        hedged: false,
        frozen: frozen_from.is_some(),
    })
}

/// An open link and the endpoint it runs on.
struct Link {
    endpoint: iroh::Endpoint,
    connection: Connection,
    send: SendStream,
    recv: RecvStream,
    /// The server's current name, when the host sent one.
    server_label: Option<String>,
}

/// The outcome of one reconnect handshake.
type Dialed = Result<Link, ReconnectFailure>;

/// How a session's host is dialed, and as whom.
#[derive(Clone)]
struct HostRoute {
    host_id: String,
    addr: iroh::EndpointAddr,
    policy: TransportPolicy,
    /// This device's key: a fresh endpoint has to be the same device.
    identity: iroh::SecretKey,
}

/// When the dials of one attempt start. The first may run on the endpoint that
/// was there before; every later one has a fresh endpoint of its own.
///
/// An endpoint can be stuck in a way no dial on it gets out of. While it opens
/// its connection to the relay it looks at nothing else, so one begun before
/// the network was ready holds up everything sent after it: measured on a
/// network that is back, 8 to 16 s, where a fresh endpoint took 0.5 s. A dial
/// that is merely slow keeps running beside the later ones, and the first
/// answer wins.
const DIAL_STARTS: [Duration; 4] = [
    Duration::ZERO,
    Duration::from_secs(1),
    Duration::from_secs(3),
    Duration::from_secs(6),
];
/// The same for the endpoint a lost link ran on, which has often lost its way to
/// the relay too. Of twelve returns on a phone, the six where it still had one
/// were through in 0.1-0.2 s and four waited for the fresh dial a second later.
/// So that one starts as soon as the first can be told to be stuck, and not
/// before: it takes the relay's answers away from the first when it gets there.
const LOST_LINK_STARTS: [Duration; 5] = [
    Duration::ZERO,
    Duration::from_millis(200),
    Duration::from_secs(1),
    Duration::from_secs(3),
    Duration::from_secs(6),
];
/// Attempts that get all of `DIAL_STARTS`. A host that has not answered by then
/// is down, and one dial for each attempt is enough to notice its return.
const EAGER_ATTEMPTS: usize = 3;

impl HostRoute {
    fn new(endpoint: &iroh::Endpoint, policy: TransportPolicy, addr: iroh::EndpointAddr) -> Self {
        Self {
            host_id: addr.id.to_string(),
            addr,
            policy,
            identity: endpoint.secret_key().clone(),
        }
    }

    /// One handshake, on `endpoint` or on a fresh one. A dial that is dropped or
    /// fails takes its endpoint with it at once. That matters: a relay sends
    /// what it has for a device to the endpoint that came to it last, so one
    /// left behind can take the answers meant for the next.
    async fn dial(self, endpoint: Option<iroh::Endpoint>) -> Dialed {
        let endpoint = match endpoint {
            Some(endpoint) => endpoint,
            None => bind_link_endpoint(self.identity, self.policy)
                .await
                .map_err(|_| ReconnectFailure::Transient)?,
        };
        let (connection, send, recv, server_label) =
            handshake_link(&endpoint, self.addr, &self.host_id).await?;
        Ok(Link {
            endpoint,
            connection,
            send,
            recv,
            server_label,
        })
    }

    /// One bounded attempt: a dial on `endpoint`, joined at `starts` by dials on
    /// fresh endpoints until one of them is through.
    async fn attempt(&self, endpoint: Option<iroh::Endpoint>, starts: &[Duration]) -> Dialed {
        let mut endpoint = endpoint;
        let dials = race(starts, || self.clone().dial(endpoint.take()));
        tokio::time::timeout(RECONNECT_ATTEMPT_TIMEOUT, dials)
            .await
            .unwrap_or(Err(ReconnectFailure::Transient))
    }

    fn dial_spare(&self, endpoint: &iroh::Endpoint, starts: &'static [Duration]) -> tokio::task::JoinHandle<Dialed> {
        let (route, endpoint) = (self.clone(), endpoint.clone());
        tokio::spawn(async move { route.attempt(Some(endpoint), starts).await })
    }

    /// Dial through `relays` from now on. False when that changes nothing.
    fn use_relays(&mut self, relays: &[iroh::RelayUrl]) -> bool {
        let named: std::collections::BTreeSet<_> = relays.iter().collect();
        if self.addr.relay_urls().collect::<std::collections::BTreeSet<_>>() == named {
            return false;
        }
        let direct = self.addr.ip_addrs().copied().collect::<Vec<_>>();
        let mut addr = iroh::EndpointAddr::new(self.addr.id);
        for relay in relays {
            addr = addr.with_relay_url(relay.clone());
        }
        for address in direct {
            addr = addr.with_ip_addr(address);
        }
        self.addr = addr;
        true
    }
}

/// Runs a dial at each of `starts`, all of them side by side, and returns the
/// first link. The next one starts early when a dial fails. A host that refuses
/// has answered, which ends the attempt. Dials that lose are dropped.
async fn race<T, F>(starts: &[Duration], mut dial: impl FnMut() -> F) -> Result<T, ReconnectFailure>
where
    T: Send + 'static,
    F: std::future::Future<Output = Result<T, ReconnectFailure>> + Send + 'static,
{
    let began = tokio::time::Instant::now();
    let mut starts = starts.iter().map(|after| began + *after);
    let mut next = starts.next();
    let mut dials = tokio::task::JoinSet::new();
    loop {
        tokio::select! {
            biased;
            Some(done) = dials.join_next() => match done {
                Ok(Ok(link)) => return Ok(link),
                Ok(Err(refused @ ReconnectFailure::Rejected { .. })) => return Err(refused),
                Ok(Err(ReconnectFailure::Transient)) | Err(_) => {
                    if next.is_some() {
                        next = Some(tokio::time::Instant::now());
                    }
                }
            },
            _ = tokio::time::sleep_until(next.unwrap_or(began)), if next.is_some() => {
                dials.spawn(dial());
                next = starts.next();
            }
            else => return Err(ReconnectFailure::Transient),
        }
    }
}

/// The host named the relays it is reached through: dial those from now on,
/// and at the next launch. The ones in a pairing go stale when the host moves.
async fn learn_relays(state: &Arc<Mutex<ClientState>>, route: &mut HostRoute, named: &[String]) {
    if named.is_empty()
        || !route.policy.allow_public_relays()
        || polyth_link_core::ticket::validate_relays(named, Limits::v1()).is_err()
    {
        return;
    }
    let Ok(relays) = named.iter().map(|url| url.parse()).collect::<Result<Vec<_>, _>>() else {
        return;
    };
    if !route.use_relays(&relays) {
        return;
    }
    let (data_dir, metadata_lock) = {
        let guard = state.lock().await;
        (guard.data_dir.clone(), guard.metadata_lock.clone())
    };
    let _metadata = metadata_lock.lock().await;
    // The pairing may have been forgotten meanwhile: then there is nothing to keep.
    let _ = save_relays(&data_dir, &route.host_id, named);
}

/// A spare connection dialed while the current link was being probed.
#[derive(Default)]
struct SpareLink {
    dialing: Option<tokio::task::JoinHandle<Dialed>>,
    ready: Option<Dialed>,
}

impl SpareLink {
    fn is_dialed(&self) -> bool {
        self.dialing.is_some() || self.ready.is_some()
    }

    fn abort(&mut self) {
        if let Some(handle) = self.dialing.take() {
            handle.abort();
        }
        if let Some(Ok(link)) = self.ready.take() {
            link.connection.close(0u32.into(), b"closed");
        }
    }

    /// The spare's handshake, once it has settled (bounded by its own timeout).
    async fn take(&mut self) -> Option<Dialed> {
        if let Some(ready) = self.ready.take() {
            return Some(ready);
        }
        let handle = self.dialing.take()?;
        Some(handle.await.unwrap_or(Err(ReconnectFailure::Transient)))
    }
}

/// Resolves when a dialing spare settles; never while there is none.
async fn spare_settled(dialing: &mut Option<tokio::task::JoinHandle<Dialed>>) -> Dialed {
    match dialing {
        Some(handle) => handle.await.unwrap_or(Err(ReconnectFailure::Transient)),
        None => std::future::pending().await,
    }
}

async fn serve_control(
    state: &Arc<Mutex<ClientState>>,
    link: &mut Link,
    route: &mut HostRoute,
    probe: &Notify,
    spare: &mut SpareLink,
    trace: &LaunchPhases,
) -> ControlEnd {
    let Link { endpoint, connection, send, recv, .. } = link;
    // `ControlReader` keeps a partial frame across the select below.
    let mut reader = ControlReader::new(recv);
    let mut pending: Option<PendingProbe> = None;
    // When this loop last ran, on the wall clock.
    let mut awake_at = now_ms();
    loop {
        let woke_at = awake_ms(trace);
        let frozen_from = (woke_at.saturating_sub(awake_at) >= FROZEN_LINK_STALE.as_millis() as u64)
            .then_some(awake_at);
        awake_at = woke_at;
        if let Some(frozen_from) = frozen_from {
            // The process stood still for longer than the host keeps an idle
            // connection: dial the spare now, next to the Ping, instead of
            // first waiting out a silence that is already certain. This also
            // covers a return nobody announced with a status read. A Ping from
            // before the freeze is asked again: its Pong would prove nothing.
            match start_probe(send, connection, Duration::ZERO, Some(frozen_from), trace).await {
                Some(probing) => pending = Some(probing),
                None => return ControlEnd::Lost,
            }
        }
        let deadline = pending.map(|pending| pending.deadline);
        let hedge_at = pending
            .filter(|waiting| !waiting.hedged && spare.dialing.is_none())
            .map(|waiting| waiting.hedge_at);
        let dialing = spare.dialing.is_some();
        let message = tokio::select! {
            message = reader.read() => message,
            _ = tokio::time::sleep_until(hedge_at.unwrap_or_else(tokio::time::Instant::now)),
                if hedge_at.is_some() => {
                // Only a silent link gets a spare. One still delivering data is
                // asked again later: the data may have been the last of it.
                if let Some(waiting) = pending.as_mut() {
                    let frames = connection.stats().frame_rx.stream;
                    if waiting.is_silent(frames) {
                        waiting.hedged = true;
                        let starts = if waiting.frozen { &LOST_LINK_STARTS[..] } else { &DIAL_STARTS[..] };
                        spare.dialing = Some(route.dial_spare(endpoint, starts));
                        mark_launch(trace, "resumeHedgedAt");
                    } else {
                        waiting.silent_from = frames;
                        waiting.hedge_at = tokio::time::Instant::now() + LIVENESS_HEDGE_AFTER;
                    }
                }
                continue;
            }
            // Nothing to do: the pass through the top of the loop is the point.
            _ = tokio::time::sleep(AWAKE_TICK) => continue,
            dialed = spare_settled(&mut spare.dialing), if dialing => {
                spare.dialing = None;
                let silent = pending.is_some_and(|waiting| waiting.is_silent(connection.stats().frame_rx.stream));
                match dialed {
                    // Still nothing from the old link: move to the spare now.
                    Ok(link) if silent => {
                        spare.ready = Some(Ok(link));
                        return ControlEnd::Lost;
                    }
                    // The old link spoke meanwhile: keep it.
                    Ok(link) => link.connection.close(0u32.into(), b"closed"),
                    Err(rejected @ ReconnectFailure::Rejected { .. }) => {
                        spare.ready = Some(Err(rejected));
                        return ControlEnd::Lost;
                    }
                    // The deadline below still decides about the old link.
                    Err(ReconnectFailure::Transient) => {}
                }
                continue;
            }
            _ = probe.notified(), if pending.is_none() => {
                match start_probe(send, connection, LIVENESS_HEDGE_AFTER, None, trace).await {
                    Some(probing) => pending = Some(probing),
                    None => return ControlEnd::Lost,
                }
                continue;
            }
            _ = tokio::time::sleep_until(deadline.unwrap_or_else(tokio::time::Instant::now)),
                if deadline.is_some() => {
                // Data still arriving proves the link is alive, and replacing it
                // would cut off those very transfers. Only ACKs prove nothing: a
                // host whose application has stopped still acknowledges packets.
                let now = tokio::time::Instant::now();
                let frames = connection.stats().frame_rx.stream;
                match pending.as_mut() {
                    Some(waiting) if frames > waiting.stream_frames && now < waiting.give_up_at => {
                        waiting.stream_frames = frames;
                        waiting.deadline = now + LIVENESS_TIMEOUT;
                        continue;
                    }
                    _ => return ControlEnd::Lost,
                }
            }
        };
        match message {
            Ok(ControlMessage::Pong { nonce }) => {
                if pending.is_some_and(|waiting| waiting.nonce == nonce) {
                    pending = None;
                    mark_launch(trace, "resumeAnsweredAt");
                    // The link answered: a spare dialed meanwhile is not needed.
                    spare.abort();
                }
            }
            Ok(ControlMessage::Ping { nonce }) => {
                if write_control(send, &ControlMessage::Pong { nonce })
                    .await
                    .is_err()
                {
                    return ControlEnd::Lost;
                }
            }
            Ok(ControlMessage::DeviceRevoked) => return ControlEnd::Revoked,
            Ok(ControlMessage::ConnectionRejected { code }) if code == "device-revoked" => {
                return ControlEnd::Revoked
            }
            Ok(ControlMessage::Shutdown { .. }) => return ControlEnd::Lost,
            Ok(ControlMessage::HostDescriptorUpdated { relay_urls }) => {
                learn_relays(state, route, &relay_urls).await;
            }
            Ok(ControlMessage::ConnectionAccepted { .. })
            | Ok(ControlMessage::GrantRevisionChanged { .. })
            | Ok(ControlMessage::TransportStatus { .. }) => {}
            Ok(_) | Err(_) => return ControlEnd::Lost,
        }
    }
}

/// Outcome of one reconnect handshake that did not produce a connection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ReconnectFailure {
    /// Network-level failure; try again after a backoff.
    Transient,
    /// The host answered authoritatively (revoked, unknown device, identity
    /// or version mismatch); retrying cannot succeed.
    Rejected { revoked: bool },
}

fn classify_reconnect_rejection(code: &str) -> ReconnectFailure {
    ReconnectFailure::Rejected {
        revoked: code == LinkError::DeviceRevoked.code(),
    }
}

/// Runs `work` until it ends or a return to the foreground is announced on
/// `probe`, whichever is first. `None`: the return came first.
async fn returned_during<F: std::future::Future>(probe: &Notify, work: F) -> Option<F::Output> {
    tokio::select! {
        output = work => Some(output),
        _ = probe.notified() => None,
    }
}

fn reconnect_backoff(attempt: usize) -> Duration {
    let index = attempt.min(RECONNECT_BACKOFF_MS.len() - 1);
    Duration::from_millis(RECONNECT_BACKOFF_MS[index])
}

/// A host closes the connection right after telling a revoked device so, and
/// the close can outrun the message. Its reason says the same thing.
fn closed_as_revoked(connection: &Connection) -> bool {
    matches!(
        connection.close_reason(),
        Some(iroh::endpoint::ConnectionError::ApplicationClosed(closed))
            if closed.reason.as_ref() == b"revoked"
    )
}

/// Why a reconnect handshake broke off: a revocation is final, anything else is
/// worth another attempt.
fn broken_handshake(connection: &Connection) -> ReconnectFailure {
    if closed_as_revoked(connection) {
        classify_reconnect_rejection(LinkError::DeviceRevoked.code())
    } else {
        ReconnectFailure::Transient
    }
}

/// The address a dial starts with: the relay alone, when `addr` names both a
/// relay and direct addresses. `None` when there is nothing to hold back (no
/// relay to go through, or no direct address).
fn relay_first_addr(addr: &iroh::EndpointAddr) -> Option<iroh::EndpointAddr> {
    addr.ip_addrs().next()?;
    let mut relays = addr.relay_urls().peekable();
    relays.peek()?;
    Some(relays.fold(iroh::EndpointAddr::new(addr.id), |only, relay| {
        only.with_relay_url(relay.clone())
    }))
}

/// Runs `first`, and `second` beside it once `first` has run for `after`
/// without an answer or has failed. The first success wins and the other is
/// dropped; when both fail the error is that of the one that failed last.
async fn first_then_both<T, E, A, B>(
    first: A,
    second: impl FnOnce() -> B,
    after: Duration,
) -> Result<T, E>
where
    A: std::future::Future<Output = Result<T, E>>,
    B: std::future::Future<Output = Result<T, E>>,
{
    tokio::pin!(first);
    match tokio::time::timeout(after, &mut first).await {
        Ok(Ok(value)) => return Ok(value),
        Ok(Err(_)) => return second().await,
        Err(_) => {}
    }
    let second = second();
    tokio::pin!(second);
    tokio::select! {
        outcome = &mut first => match outcome {
            Ok(value) => Ok(value),
            Err(_) => second.await,
        },
        outcome = &mut second => match outcome {
            Ok(value) => Ok(value),
            Err(_) => first.await,
        },
    }
}

/// Connects to the host: through its relay first, and over the direct
/// addresses saved at pairing only when the relay has not answered in
/// `DIRECT_DIAL_AFTER`.
///
/// A connect sends its first packet to every address it was given, and the
/// host answers the copy that reaches it first, on that path alone. The saved
/// direct addresses are whatever interfaces the host had when it was paired
/// (private, container and VPN addresses among them). One of them that carries
/// the device's packets to the host while the answers are lost, or come back
/// from another address, therefore wins that race and holds the handshake:
/// measured, 1.6 s where the relay alone takes 0.2 s, and with the answers
/// lost for good the connect never completes although the relay is healthy.
async fn dial_host(
    endpoint: &iroh::Endpoint,
    addr: iroh::EndpointAddr,
) -> Result<Connection, iroh::endpoint::ConnectError> {
    let alpn = POLYTH_LINK_ALPN.as_bytes();
    let Some(relay_first) = relay_first_addr(&addr) else {
        return endpoint.connect(addr, alpn).await;
    };
    first_then_both(
        endpoint.connect(relay_first, alpn),
        || endpoint.connect(addr, alpn),
        DIRECT_DIAL_AFTER,
    )
    .await
}

/// One connect and hello on an existing endpoint; on success also the server's
/// current name, when the host sends one.
async fn handshake_link(
    endpoint: &iroh::Endpoint,
    addr: iroh::EndpointAddr,
    host_id: &str,
) -> Result<(Connection, SendStream, RecvStream, Option<String>), ReconnectFailure> {
    let connection = dial_host(endpoint, addr)
        .await
        .map_err(|_| ReconnectFailure::Transient)?;
    if connection.remote_id().to_string() != host_id {
        connection.close(0u32.into(), b"identity-mismatch");
        return Err(classify_reconnect_rejection(
            LinkError::HostIdentityMismatch.code(),
        ));
    }
    let handshake = async {
        let (mut send, mut recv) = connection
            .open_bi()
            .await
            .map_err(|_| broken_handshake(&connection))?;
        let _ = send.set_priority(PRI_CONTROL);
        open_control(&mut send)
            .await
            .map_err(|_| broken_handshake(&connection))?;
        write_control(
            &mut send,
            &ControlMessage::ConnectionHello {
                version: PROTOCOL_VERSION,
                device_endpoint: endpoint.id().to_string(),
            },
        )
        .await
        .map_err(|_| broken_handshake(&connection))?;
        let response = read_control(&mut recv)
            .await
            .map_err(|_| broken_handshake(&connection))?;
        let label = validate_connection_response(response).map_err(classify_reconnect_rejection)?;
        Ok((send, recv, label))
    };
    match handshake.await {
        Ok((send, recv, label)) => Ok((connection, send, recv, label)),
        Err(failure) => {
            connection.close(0u32.into(), b"reconnect-failed");
            Err(failure)
        }
    }
}

/// Publish `link` as the session's current one, or that it has none. Returns
/// false when the session was disconnected, forgotten or replaced meanwhile.
async fn publish_link(
    state: &Arc<Mutex<ClientState>>,
    connection_id: &str,
    generation: u64,
    link: Option<&Link>,
) -> bool {
    let mut guard = state.lock().await;
    match guard.sessions.get_mut(connection_id) {
        Some(session) if session.generation == generation => {
            session.endpoint = link.map(|link| link.endpoint.clone());
            session.link.send_replace(link.map(|link| link.connection.clone()));
            true
        }
        _ => false,
    }
}

async fn session_is_open(state: &Arc<Mutex<ClientState>>, connection_id: &str, generation: u64) -> bool {
    let guard = state.lock().await;
    guard
        .sessions
        .get(connection_id)
        .is_some_and(|session| session.generation == generation)
}

/// Wait for a usable link. A connection that has already closed is treated
/// like a missing one: the control loop is about to replace it.
async fn current_link(
    mut link: watch::Receiver<Option<Connection>>,
    wait: Duration,
) -> Result<Connection, LinkError> {
    let usable = |current: &Option<Connection>| {
        current
            .as_ref()
            .is_some_and(|connection| connection.close_reason().is_none())
    };
    let found = tokio::time::timeout(wait, link.wait_for(usable))
        .await
        .map_err(|_| LinkError::TransportUnavailable)?
        .map_err(|_| LinkError::TransportUnavailable)?;
    found.clone().ok_or(LinkError::TransportUnavailable)
}

/// What came of dialing a session's host until something settled it.
enum Redialed {
    Link(Link),
    /// Disconnected, forgotten or replaced while this was dialing.
    SessionOver,
    /// The host answered authoritatively: retrying cannot succeed.
    Rejected { revoked: bool },
}

/// Dials the session's host until it answers. `endpoint` is the one the lost
/// link ran on, or the one the launch bound: only the first dial uses it, and
/// that attempt starts its dials at `first_starts`.
async fn redial(
    state: &Arc<Mutex<ClientState>>,
    generation: u64,
    endpoint: Option<iroh::Endpoint>,
    first_starts: &[Duration],
    route: &HostRoute,
    probe: &Notify,
) -> Redialed {
    let mut endpoint = endpoint;
    let mut attempt = 0usize;
    loop {
        // A status read says the app is on screen again (`status`). The backoff
        // grew while nobody was looking, through attempts made without a
        // network: the person does not wait it out.
        if returned_during(probe, tokio::time::sleep(reconnect_backoff(attempt))).await.is_none() {
            attempt = 0;
        }
        attempt += 1;
        if !session_is_open(state, &route.host_id, generation).await {
            return Redialed::SessionOver;
        }
        if let Some(endpoint) = &endpoint {
            endpoint.network_change().await;
        }
        let starts = match endpoint {
            Some(_) => first_starts,
            None if attempt <= EAGER_ATTEMPTS => &DIAL_STARTS[..],
            None => &DIAL_STARTS[..1],
        };
        let dial = route.attempt(endpoint.take(), starts);
        tokio::pin!(dial);
        let dialing_since = tokio::time::Instant::now();
        let dialed = loop {
            match returned_during(probe, &mut dial).await {
                Some(dialed) => break Some(dialed),
                // Asked to look up from the dial: the session may be over.
                None if !session_is_open(state, &route.host_id, generation).await => {
                    return Redialed::SessionOver;
                }
                // The same return ends a handshake begun before it.
                None if dialing_since.elapsed() >= STALE_DIAL_AFTER => break None,
                None => {}
            }
        };
        match dialed {
            Some(Ok(link)) => return Redialed::Link(link),
            Some(Err(ReconnectFailure::Rejected { revoked })) => return Redialed::Rejected { revoked },
            Some(Err(ReconnectFailure::Transient)) => {}
            None => attempt = 0,
        }
    }
}

fn spawn_control_loop(
    state: Arc<Mutex<ClientState>>,
    generation: u64,
    mut link: Link,
    mut route: HostRoute,
    proxy_listener: OwnedLoopback,
    probe: Arc<Notify>,
    trace: LaunchPhases,
) {
    tokio::spawn(async move {
        let mut spare = SpareLink::default();
        loop {
            let end = serve_control(&state, &mut link, &mut route, &probe, &mut spare, &trace).await;
            if end == ControlEnd::Revoked {
                spare.abort();
                proxy_listener.close();
                link.connection.close(0u32.into(), b"revoked");
                finish_session(state, &route.host_id, generation, true).await;
                return;
            }
            let Link { endpoint, connection, .. } = link;
            connection.close(0u32.into(), b"closed");
            // Losing the transport is routine on a phone (suspension outlasts
            // the QUIC idle timeout, Wi-Fi/cellular hand-off, host restart).
            // Keep the loopback proxy and its origin/cookie, park requests and
            // dial again so the page never sees a dead origin. Only an
            // authoritative host answer ends the session.
            if !publish_link(&state, &route.host_id, generation, None).await {
                spare.abort();
                return;
            }
            // A spare dialed while the old link was silent is already (or
            // nearly) through its handshake: use it before dialing again. It
            // has the lost link's endpoint, so nothing dials from that one after it.
            let (spared, endpoint) = if spare.is_dialed() {
                drop(endpoint);
                (spare.take().await, None)
            } else {
                (None, Some(endpoint))
            };
            let redialed = match spared {
                Some(Ok(next)) => Redialed::Link(next),
                Some(Err(ReconnectFailure::Rejected { revoked })) => Redialed::Rejected { revoked },
                Some(Err(ReconnectFailure::Transient)) | None => {
                    redial(&state, generation, endpoint, &LOST_LINK_STARTS, &route, &probe).await
                }
            };
            match redialed {
                Redialed::Link(next) => {
                    if !publish_link(&state, &route.host_id, generation, Some(&next)).await {
                        next.connection.close(0u32.into(), b"closed");
                        return;
                    }
                    mark_launch(&trace, "resumeReplacedAt");
                    link = next;
                }
                Redialed::SessionOver => return,
                Redialed::Rejected { revoked } => {
                    proxy_listener.close();
                    finish_session(state, &route.host_id, generation, revoked).await;
                    return;
                }
            }
        }
    });
}

async fn finish_session(
    state: Arc<Mutex<ClientState>>,
    connection_id: &str,
    generation: u64,
    revoked: bool,
) {
    let (removed, data_dir, metadata_lock) = {
        let mut guard = state.lock().await;
        let current = guard
            .sessions
            .get(connection_id)
            .is_some_and(|session| session.generation == generation);
        if !current {
            return;
        }
        if revoked {
            guard.revoked_hosts.insert(connection_id.to_string());
        }
        (
            guard.sessions.remove(connection_id),
            guard.data_dir.clone(),
            guard.metadata_lock.clone(),
        )
    };
    if let Some(session) = removed {
        session.proxy.listener.close();
        if let Some(connection) = session.link.send_replace(None) {
            connection.close(0u32.into(), b"closed");
        }
    }
    if revoked {
        let _metadata = metadata_lock.lock().await;
        let _ = mark_metadata_revoked(&data_dir, connection_id);
    }
}

/// Largest request body a native caller may send through [`native_http`].
const NATIVE_HTTP_REQUEST_BYTES: usize = 2 * 1024 * 1024;
/// Largest response (head and body) [`native_http`] hands back in memory.
const NATIVE_HTTP_RESPONSE_BYTES: usize = 1024 * 1024;
/// Bounds one native exchange, a transcription of a short recording included.
const NATIVE_HTTP_TIMEOUT: Duration = Duration::from_secs(60);

/// Collects a tunneled response in memory and refuses to grow past `limit`.
struct CappedBuffer {
    bytes: Vec<u8>,
    limit: usize,
}

impl tokio::io::AsyncWrite for CappedBuffer {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        _cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        if self.bytes.len().saturating_add(buf.len()) > self.limit {
            return std::task::Poll::Ready(Err(std::io::Error::other("response too large")));
        }
        self.bytes.extend_from_slice(buf);
        std::task::Poll::Ready(Ok(buf.len()))
    }

    fn poll_flush(
        self: std::pin::Pin<&mut Self>,
        _cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::task::Poll::Ready(Ok(()))
    }

    fn poll_shutdown(
        self: std::pin::Pin<&mut Self>,
        _cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::task::Poll::Ready(Ok(()))
    }
}

/// One HTTP exchange over the live link for native code that has no page: the
/// phone relaying its Apple Watch. It opens the same `STREAM_HTTP` stream as
/// the loopback proxy, so the host sees the paired device and applies the same
/// route policy, but it never touches the loopback listener or its session
/// cookie and therefore works while the page's origin is suspended.
///
/// `params`: `connectionId`, `method`, `path` (under `/api/`), optional
/// `headers` (the proxy's request allowlist applies) and `bodyBase64`.
/// Answers `{status, headers, bodyBase64}` for any HTTP status the host sent.
async fn native_http(
    state: Arc<Mutex<ClientState>>,
    params: Value,
) -> Result<Value, &'static str> {
    use base64::Engine as _;
    let id = params
        .get("connectionId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let method = params
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or("GET")
        .to_string();
    polyth_link_core::protocol::validate_http_method(&method).map_err(|error| error.code())?;
    let path = params.get("path").and_then(Value::as_str).unwrap_or("");
    let (bare_path, _) = split_path_query(path);
    if !polyth_link_core::proxy::allowed_http_path(&bare_path)
        || path.len() > 2048
        || path.bytes().any(|byte| byte <= b' ' || byte == 0x7f)
    {
        return Err(LinkError::RequestPathDenied.code());
    }
    let body = match params.get("bodyBase64").and_then(Value::as_str) {
        Some(encoded) => base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|_| LinkError::RequestHeaderInvalid.code())?,
        None => Vec::new(),
    };
    if body.len() > NATIVE_HTTP_REQUEST_BYTES {
        return Err(LinkError::RequestTooLarge.code());
    }
    let mut named = Vec::new();
    if let Some(map) = params.get("headers").and_then(Value::as_object) {
        for (name, value) in map {
            let Some(value) = value.as_str() else {
                return Err(LinkError::RequestHeaderInvalid.code());
            };
            named.push((name.clone(), value.to_string()));
        }
    }
    let headers =
        polyth_link_core::proxy::sanitize_request_headers(&named).map_err(|error| error.code())?;
    let link = {
        let guard = state.lock().await;
        if guard.revoked_hosts.contains(id) {
            return Err(LinkError::DeviceRevoked.code());
        }
        match guard.sessions.get(id) {
            Some(session) => session.link.subscribe(),
            None => return Err(LinkError::TransportUnavailable.code()),
        }
    };
    let connection = current_link(link, LINK_WAIT)
        .await
        .map_err(|error| error.code())?;
    // Once the head is on the wire a mutation may have run: never report it as
    // a plain failure the caller would retry.
    let uncertain = if mutation_method(&method) {
        LinkError::TransportOutcomeUnknown.code()
    } else {
        LinkError::TransportProtocolError.code()
    };
    let (mut send, mut recv) = tokio::time::timeout(
        Duration::from_millis(Limits::v1().iroh_open_timeout_ms),
        connection.open_bi(),
    )
    .await
    .map_err(|_| LinkError::TransportUnavailable.code())?
    .map_err(|_| LinkError::TransportProtocolError.code())?;
    if recv.is_0rtt() {
        return Err(LinkError::TransportProtocolError.code());
    }
    let _ = send.set_priority(PRI_API);
    write_stream_kind(&mut send, STREAM_HTTP)
        .await
        .map_err(|error| error.code())?;
    let mut request_id = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut request_id);
    let head = HttpRequestHeadV1 {
        version: PROTOCOL_VERSION,
        request_id,
        method: method.clone(),
        path_and_query: path.into(),
        headers,
        body_length: Some(body.len() as u64),
    };
    let encoded = encode_head(&head).map_err(|error| error.code())?;
    write_all(&mut send, &encoded)
        .await
        .map_err(|error| error.code())?;
    write_all(&mut send, &body).await.map_err(|_| uncertain)?;
    send.finish().map_err(|_| uncertain)?;
    let mut response = CappedBuffer {
        bytes: Vec::new(),
        limit: NATIVE_HTTP_RESPONSE_BYTES,
    };
    tokio::time::timeout(
        NATIVE_HTTP_TIMEOUT,
        pump_remote_http_to_client(&mut recv, &mut response, request_id, &method),
    )
    .await
    .map_err(|_| uncertain)?
    .map_err(|error| {
        if mutation_method(&method) {
            uncertain
        } else {
            error.code()
        }
    })?;
    native_http_result(&response.bytes).ok_or(LinkError::TransportProtocolError.code())
}

/// Splits the HTTP/1.1 text [`pump_remote_http_to_client`] wrote into the
/// JSON a native caller reads. Header names are lower-cased; the last value of
/// a repeated header wins.
fn native_http_result(raw: &[u8]) -> Option<Value> {
    use base64::Engine as _;
    let split = raw.windows(4).position(|window| window == b"\r\n\r\n")?;
    let head = std::str::from_utf8(&raw[..split]).ok()?;
    let mut lines = head.split("\r\n");
    let status: u16 = lines.next()?.split(' ').nth(1)?.parse().ok()?;
    let mut headers = serde_json::Map::new();
    for line in lines {
        let (name, value) = line.split_once(": ")?;
        headers.insert(name.to_ascii_lowercase(), Value::String(value.to_string()));
    }
    Some(json!({
        "status": status,
        "headers": headers,
        "bodyBase64": base64::engine::general_purpose::STANDARD.encode(&raw[split + 4..]),
    }))
}

async fn proxy_http(
    mut stream: TcpStream,
    parsed: polyth_link_core::http_io::ParsedHttpHead,
    connection: &Connection,
    method: &str,
    path: &str,
) -> Result<(), LinkError> {
    if parsed.transfer_encoding_chunked()? {
        write_http(&mut stream, 400, "chunked requests are not forwarded").await?;
        return Err(LinkError::RequestHeaderInvalid);
    }
    let content_length = parsed.content_length()?;
    // HTTP/1.1 framing: no Content-Length and no Transfer-Encoding means no
    // body, for every method (Chromium omits the header on body-less
    // DELETE/PATCH). Bytes that already followed the head would be silently
    // dropped, so refuse them instead.
    if content_length.is_none() && !parsed.leftover.is_empty() {
        write_http(&mut stream, 400, "content-length required for a body").await?;
        return Err(LinkError::RequestHeaderInvalid);
    }
    let body_length = content_length.or(Some(0));
    if let Some(len) = body_length {
        if len > Limits::v1().http_body_bytes {
            write_http(&mut stream, 413, "too large").await?;
            return Err(LinkError::RequestTooLarge);
        }
    }
    let headers = request_headers_from_parsed(&parsed)?;
    let leftover = parsed.leftover;
    let (mut send, mut recv) = tokio::time::timeout(
        Duration::from_millis(Limits::v1().iroh_open_timeout_ms),
        connection.open_bi(),
    )
    .await
    .map_err(|_| LinkError::TransportUnavailable)?
    .map_err(|_| LinkError::TransportProtocolError)?;
    if recv.is_0rtt() {
        return Err(LinkError::TransportProtocolError);
    }
    let _ = send.set_priority(PRI_API);
    write_stream_kind(&mut send, STREAM_HTTP).await?;
    let mut request_id = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut request_id);
    let head = HttpRequestHeadV1 {
        version: PROTOCOL_VERSION,
        request_id,
        method: method.into(),
        path_and_query: path.into(),
        headers,
        body_length,
    };
    write_all(&mut send, &encode_head(&head)?).await?;
    let mut chained = std::io::Cursor::new(leftover).chain(&mut stream);
    if let Some(len) = body_length {
        copy_exact(
            &mut chained,
            &mut send,
            len,
            if mutation_method(method) {
                LinkError::TransportOutcomeUnknown
            } else {
                LinkError::TransportProtocolError
            },
        )
        .await?;
    }
    send.finish().map_err(|_| {
        if mutation_method(method) {
            LinkError::TransportOutcomeUnknown
        } else {
            LinkError::TransportProtocolError
        }
    })?;
    pump_remote_http_to_client(&mut recv, &mut stream, request_id, method).await
}

async fn proxy_ws(
    mut stream: TcpStream,
    parsed: polyth_link_core::http_io::ParsedHttpHead,
    connection: &Connection,
    path: &str,
) -> Result<(), LinkError> {
    let browser = match validate_browser_websocket(&parsed) {
        Ok(browser) => browser,
        Err(error) => {
            write_http(&mut stream, 400, "invalid websocket").await?;
            return Err(error);
        }
    };
    let (mut send, mut recv) = tokio::time::timeout(
        Duration::from_millis(Limits::v1().iroh_open_timeout_ms),
        connection.open_bi(),
    )
    .await
    .map_err(|_| LinkError::TransportUnavailable)?
    .map_err(|_| LinkError::TransportProtocolError)?;
    if recv.is_0rtt() {
        return Err(LinkError::TransportProtocolError);
    }
    write_stream_kind(&mut send, STREAM_WEBSOCKET).await?;
    let mut request_id = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut request_id);
    write_all(
        &mut send,
        &encode_head(&WebSocketOpenV1 {
            version: PROTOCOL_VERSION,
            request_id,
            path_and_query: path.into(),
            protocols: browser.protocols.clone(),
            deflate: true,
        })?,
    )
    .await?;
    let payload =
        polyth_link_core::wire::read_len_prefixed(&mut recv, Limits::v1().http_head_bytes).await?;
    let mut framed = Vec::with_capacity(4 + payload.len());
    framed.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    framed.extend_from_slice(&payload);
    let (response, _) = decode_head::<polyth_link_core::protocol::HttpResponseHeadV1>(&framed)?;
    validate_http_response_head(&response, &request_id)?;
    if response.status != 101 {
        write_http(&mut stream, response.status, "upgrade failed").await?;
        return Err(LinkError::Forbidden);
    }
    let selected = response
        .headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("sec-websocket-protocol"))
        .map(|(_, value)| value.clone());
    let mut replay = parsed.header_block.clone();
    replay.extend_from_slice(&parsed.leftover);
    let prefixed = PrefixedIo::new(replay, stream);
    let ws = accept_browser_ws(prefixed, selected).await?;
    // An older host ignores the offer and answers without the header.
    let deflate = response.headers.iter().any(|(name, value)| {
        name.eq_ignore_ascii_case(polyth_link_core::protocol::WS_DEFLATE_HEADER) && value == "1"
    });
    proxy_tungstenite_to_link(ws, send, recv, deflate).await
}

/// Maps `/packages/<id>/<file>` to `<packages_dir>/<id>/dist/web/<file>` when a
/// separate package root is configured; everything else belongs to the shell.
/// A package path never falls back to the shell's `index.html`: a missing module
/// must fail as missing, and only the package's own `dist/web` tree is readable.
fn static_file(
    web_dist: &Path,
    packages_dir: Option<&Path>,
    path: &str,
) -> Result<PathBuf, LinkError> {
    let packaged = packages_dir.and_then(|root| {
        let (id, rest) = path.strip_prefix("/packages/")?.split_once('/')?;
        Some((root, id, rest))
    });
    let Some((root, id, rest)) = packaged else {
        return resolve_static_path(web_dist, path);
    };
    let safe_id = !id.is_empty()
        && id
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-');
    if !safe_id || rest.is_empty() {
        return Err(LinkError::RequestPathDenied);
    }
    let bundle = root.join(id).join("dist").join("web");
    let file = resolve_static_path(&bundle, &format!("/{rest}"))?;
    let index = bundle
        .canonicalize()
        .map_err(|_| LinkError::RequestPathDenied)?
        .join("index.html");
    if file == index && !rest.ends_with("index.html") {
        return Err(LinkError::RequestPathDenied);
    }
    Ok(file)
}

#[derive(Debug, PartialEq, Eq)]
enum StaticCache {
    Immutable,
    NoStore,
    Revalidate,
}

/// True for `<name>-<HASH>.<ext>[.<ext>]` with an uppercase-alphanumeric hash of
/// at least eight characters: the server's `HASHED_ASSET` pattern, by hand.
fn is_hashed_asset(name: &str) -> bool {
    let bytes = name.as_bytes();
    for (dash, byte) in bytes.iter().enumerate() {
        if *byte != b'-' {
            continue;
        }
        let rest = &bytes[dash + 1..];
        let run = rest
            .iter()
            .take_while(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
            .count();
        if run < 8 || rest.get(run) != Some(&b'.') {
            continue;
        }
        let extensions = &name[dash + 1 + run + 1..];
        let parts: Vec<&str> = extensions.split('.').collect();
        if (1..=2).contains(&parts.len())
            && parts.iter().all(|part| !part.is_empty() && !part.contains('/'))
        {
            return true;
        }
    }
    false
}

/// Mirrors `sendStaticFile` in the server: content-hashed names, and unhashed
/// URLs whose `?b=` names the bundled build, never change; the shell entry
/// points and generation markers are never cached; the rest revalidates.
fn static_cache_policy(
    file: &Path,
    requested_build: Option<&str>,
    bundled_build: Option<&str>,
) -> StaticCache {
    let name = file.file_name().and_then(|name| name.to_str()).unwrap_or("");
    let marker = matches!(name, "index.html" | "build-id.json" | "packages-manifest.json");
    let current_build = matches!((requested_build, bundled_build), (Some(asked), Some(have)) if asked == have);
    if is_hashed_asset(name) || (current_build && !marker) {
        StaticCache::Immutable
    } else if marker || matches!(name, "main.js" | "main.css") {
        StaticCache::NoStore
    } else {
        StaticCache::Revalidate
    }
}

fn query_param(query: &str, name: &str) -> Option<String> {
    query
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .find(|(key, _)| *key == name)
        .map(|(_, value)| value.to_string())
}

fn to_base36(mut value: u128) -> String {
    if value == 0 {
        return "0".into();
    }
    let mut digits = Vec::new();
    while value > 0 {
        digits.push(b"0123456789abcdefghijklmnopqrstuvwxyz"[(value % 36) as usize]);
        value /= 36;
    }
    digits.reverse();
    String::from_utf8(digits).unwrap_or_default()
}

/// Weak validator `W/"<size base36>-<mtime ms base36>"`, as the server sends.
fn static_etag(size: u64, modified: std::time::SystemTime) -> Option<String> {
    let millis = modified.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis();
    Some(format!("W/\"{}-{}\"", to_base36(size as u128), to_base36(millis)))
}

/// The build id the bundled shell was published with (`build-id.json`), or
/// `None` when it is missing or unreadable.
async fn bundled_build_id(root: &Path) -> Option<String> {
    let bytes = tokio::fs::read(root.join("build-id.json")).await.ok()?;
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    value.get("build")?.as_str().map(str::to_string)
}

async fn serve_static(
    stream: &mut TcpStream,
    web_dist: Option<&Path>,
    path: &str,
    requested_build: Option<&str>,
    if_none_match: Option<&str>,
) -> Result<(), LinkError> {
    let Some(root) = web_dist else {
        return write_http(stream, 404, "not found").await;
    };
    // A desktop build keeps package bundles apart from the shell, in the layout
    // the server reads; a phone copies them next to the shell instead.
    let packages_dir = std::env::var_os("POLYTH_WEB_PACKAGES_DIR").map(PathBuf::from);
    let file = match static_file(root, packages_dir.as_deref(), path) {
        Ok(file) => file,
        Err(_) => return write_http(stream, 404, "not found").await,
    };
    let bundled = match requested_build {
        Some(_) => bundled_build_id(root).await,
        None => None,
    };
    let policy = static_cache_policy(&file, requested_build, bundled.as_deref());
    let (cache_control, etag) = match policy {
        StaticCache::Immutable => ("public, max-age=31536000, immutable", None),
        StaticCache::NoStore => ("no-store", None),
        StaticCache::Revalidate => {
            let etag = tokio::fs::metadata(&file)
                .await
                .ok()
                .and_then(|meta| static_etag(meta.len(), meta.modified().ok()?));
            ("no-cache", etag)
        }
    };
    let etag_header = etag
        .as_ref()
        .map(|etag| format!("ETag: {etag}\r\n"))
        .unwrap_or_default();
    if etag.is_some() && etag.as_deref() == if_none_match {
        let headers = format!(
            "HTTP/1.1 304 Not Modified\r\nCache-Control: {cache_control}\r\n{etag_header}X-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n"
        );
        return stream
            .write_all(headers.as_bytes())
            .await
            .map_err(|_| LinkError::TransportProtocolError);
    }
    let bytes = tokio::fs::read(&file)
        .await
        .map_err(|_| LinkError::RequestPathDenied)?;
    let content_type = match file.extension().and_then(|extension| extension.to_str()) {
        Some("js" | "mjs") => "text/javascript",
        Some("css") => "text/css",
        Some("html") => "text/html; charset=utf-8",
        Some("json" | "map") => "application/json",
        Some("svg") => "image/svg+xml",
        Some("woff2") => "font/woff2",
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("ico") => "image/x-icon",
        Some("wasm") => "application/wasm",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("txt") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    };
    let headers = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: {cache_control}\r\n{etag_header}X-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n",
        bytes.len()
    );
    stream
        .write_all(headers.as_bytes())
        .await
        .map_err(|_| LinkError::TransportProtocolError)?;
    stream
        .write_all(&bytes)
        .await
        .map_err(|_| LinkError::TransportProtocolError)?;
    Ok(())
}

async fn write_http(stream: &mut TcpStream, status: u16, body: &str) -> Result<(), LinkError> {
    let payload = format!("{{\"error\":\"{body}\"}}");
    write_response(stream, status, "application/json", &payload).await
}

async fn write_json(stream: &mut TcpStream, status: u16, body: &str) -> Result<(), LinkError> {
    write_response(stream, status, "application/json", body).await
}

async fn write_empty(stream: &mut TcpStream, status: u16) -> Result<(), LinkError> {
    write_response(stream, status, "text/plain", "").await
}

async fn write_response(
    stream: &mut TcpStream,
    status: u16,
    content_type: &str,
    body: &str,
) -> Result<(), LinkError> {
    let reason = match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        411 => "Length Required",
        413 => "Payload Too Large",
        _ => "Error",
    };
    let headers = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream
        .write_all(headers.as_bytes())
        .await
        .map_err(|_| LinkError::TransportProtocolError)?;
    stream
        .write_all(body.as_bytes())
        .await
        .map_err(|_| LinkError::TransportProtocolError)?;
    Ok(())
}

fn fingerprint(endpoint_id: &str) -> String {
    format!(
        "{}…{}",
        &endpoint_id[..endpoint_id.len().min(4)],
        &endpoint_id[endpoint_id.len().saturating_sub(4)..]
    )
}

fn metadata_path(data_dir: &Path) -> PathBuf {
    data_dir.join("connections.json")
}

fn list_metadata(data_dir: &Path) -> Result<Value, LinkError> {
    let list = read_metadata(&metadata_path(data_dir))?;
    Ok(json!(
        list.into_iter()
            .filter(|item| item.get("pairingState").and_then(Value::as_str) != Some("prepared"))
            .map(|item| {
                json!({
                    "id": item.get("id").cloned().unwrap_or(Value::Null),
                    "hostEndpointId": item.get("hostEndpointId").cloned().unwrap_or(Value::Null),
                    "hostLabel": display_label(&item),
                    "serverLabel": item.get("hostLabel").cloned().unwrap_or(Value::String(String::new())),
                    "customLabel": item.get("customLabel").cloned().unwrap_or(Value::String(String::new())),
                    "lastUsedAt": item.get("lastUsedAt").cloned().unwrap_or(Value::from(0)),
                    "lastTransport": item.get("lastTransport").cloned().unwrap_or(Value::Null),
                    "revoked": item.get("revoked").cloned().unwrap_or(Value::Bool(false)),
                    "hasSecureIdentity": item.get("hasSecureIdentity").cloned().unwrap_or(Value::Bool(false)),
                })
            })
            .collect::<Vec<_>>()
    ))
}

/// What people see for a saved server: the name they gave it on this device,
/// otherwise the server's own name (`hostLabel`, from the ticket or the host).
fn display_label(item: &Value) -> String {
    ["customLabel", "hostLabel"]
        .iter()
        .filter_map(|field| item.get(*field).and_then(Value::as_str))
        .find(|label| !label.is_empty())
        .unwrap_or_default()
        .to_string()
}

fn read_metadata(path: &Path) -> Result<Vec<Value>, LinkError> {
    match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).map_err(|_| LinkError::PairingStorageFailed),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(_) => Err(LinkError::PairingStorageFailed),
    }
}

fn write_metadata(path: &Path, list: &[Value]) -> Result<(), LinkError> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|_| LinkError::PairingStorageFailed)?;
    }
    let tmp = path.with_extension(format!("json.{}.tmp", std::process::id()));
    let bytes = serde_json::to_vec(list).map_err(|_| LinkError::PairingStorageFailed)?;
    let mut options = std::fs::OpenOptions::new();
    options.create(true).truncate(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&tmp)
        .map_err(|_| LinkError::PairingStorageFailed)?;
    std::io::Write::write_all(&mut file, &bytes).map_err(|_| LinkError::PairingStorageFailed)?;
    file.sync_all()
        .map_err(|_| LinkError::PairingStorageFailed)?;
    std::fs::rename(&tmp, path).map_err(|_| LinkError::PairingStorageFailed)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
            .map_err(|_| LinkError::PairingStorageFailed)?;
        if let Some(parent) = path.parent() {
            std::fs::File::open(parent)
                .and_then(|dir| dir.sync_all())
                .map_err(|_| LinkError::PairingStorageFailed)?;
        }
    }
    Ok(())
}

fn persist_metadata(
    data_dir: &Path,
    host_endpoint_id: &str,
    label: &str,
    candidate: Option<&polyth_link_core::ticket::PairingCandidate>,
    pairing_id: &str,
    pairing_state: &str,
    device_id: Option<&str>,
) -> Result<(), LinkError> {
    let path = metadata_path(data_dir);
    let mut list = read_metadata(&path)?;
    // Pairing the same server again keeps the name given to it here.
    let custom_label = list
        .iter()
        .find(|item| item.get("hostEndpointId").and_then(Value::as_str) == Some(host_endpoint_id))
        .and_then(|item| item.get("customLabel").cloned());
    list.retain(|item| {
        item.get("hostEndpointId").and_then(Value::as_str) != Some(host_endpoint_id)
    });
    let mut record = json!({
            "id": host_endpoint_id,
            "hostEndpointId": host_endpoint_id,
            "hostLabel": label,
            "pairingId": pairing_id,
            "pairingState": pairing_state,
            "deviceId": device_id,
            "lastUsedAt": now_ms(),
            "lastTransport": Value::Null,
            "revoked": false,
            "hasSecureIdentity": true,
            "activePolicy": candidate.map(|item| item.policy.clone()).unwrap_or_else(|| "direct-preferred".into()),
            "directAddresses": candidate.and_then(|item| item.direct_addresses.clone()).unwrap_or_default(),
            "relayUrls": candidate.map(|item| item.relay_urls.clone()).unwrap_or_default(),
    });
    if let Some(custom_label) = custom_label {
        record["customLabel"] = custom_label;
    }
    list.insert(0, record);
    write_metadata(&path, &list)
}

/// Records a successful connection and the server's current name, if the
/// host sent one. Returns the name to show for this server.
fn mark_metadata_connected(
    data_dir: &Path,
    host_endpoint_id: &str,
    transport: &str,
    server_label: Option<&str>,
) -> Result<String, LinkError> {
    let path = metadata_path(data_dir);
    let mut list = read_metadata(&path)?;
    let item = list
        .iter_mut()
        .find(|item| item.get("id").and_then(Value::as_str) == Some(host_endpoint_id))
        .ok_or(LinkError::DeviceUnknown)?;
    let object = item
        .as_object_mut()
        .ok_or(LinkError::PairingStorageFailed)?;
    object.insert("pairingState".into(), Value::String("active".into()));
    object.insert("lastUsedAt".into(), Value::from(now_ms()));
    object.insert("lastTransport".into(), Value::String(transport.into()));
    object.insert("revoked".into(), Value::Bool(false));
    if let Some(label) = server_label {
        object.insert("hostLabel".into(), Value::String(label.into()));
    }
    let label = display_label(item);
    write_metadata(&path, &list)?;
    Ok(label)
}

/// Remembers the relays a saved server is dialed through.
fn save_relays(data_dir: &Path, host_endpoint_id: &str, relays: &[String]) -> Result<(), LinkError> {
    let path = metadata_path(data_dir);
    let mut list = read_metadata(&path)?;
    list.iter_mut()
        .find(|item| item.get("id").and_then(Value::as_str) == Some(host_endpoint_id))
        .ok_or(LinkError::DeviceUnknown)?
        .as_object_mut()
        .ok_or(LinkError::PairingStorageFailed)?
        .insert("relayUrls".into(), json!(relays));
    write_metadata(&path, &list)
}

/// The name this device shows for a saved server. An empty or blank name
/// goes back to the server's own name.
fn rename_metadata(
    data_dir: &Path,
    host_endpoint_id: &str,
    label: &str,
) -> Result<String, LinkError> {
    let path = metadata_path(data_dir);
    let mut list = read_metadata(&path)?;
    let item = list
        .iter_mut()
        .find(|item| item.get("id").and_then(Value::as_str) == Some(host_endpoint_id))
        .ok_or(LinkError::DeviceUnknown)?;
    let object = item
        .as_object_mut()
        .ok_or(LinkError::PairingStorageFailed)?;
    match polyth_link_core::clean_label(label) {
        Some(label) => object.insert("customLabel".into(), Value::String(label)),
        None => object.remove("customLabel"),
    };
    let label = display_label(item);
    write_metadata(&path, &list)?;
    Ok(label)
}

fn mark_metadata_revoked(
    data_dir: &Path,
    host_endpoint_id: &str,
) -> Result<(), LinkError> {
    let path = metadata_path(data_dir);
    let mut list = read_metadata(&path)?;
    let item = list
        .iter_mut()
        .find(|item| item.get("id").and_then(Value::as_str) == Some(host_endpoint_id))
        .ok_or(LinkError::DeviceUnknown)?;
    let object = item
        .as_object_mut()
        .ok_or(LinkError::PairingStorageFailed)?;
    object.insert("pairingState".into(), Value::String("revoked".into()));
    object.insert("lastUsedAt".into(), Value::from(now_ms()));
    object.insert("revoked".into(), Value::Bool(true));
    write_metadata(&path, &list)
}

fn forget_metadata(data_dir: &Path, host_endpoint_id: &str) -> Result<(), LinkError> {
    let path = metadata_path(data_dir);
    let mut list = read_metadata(&path)?;
    list.retain(|item| item.get("id").and_then(Value::as_str) != Some(host_endpoint_id));
    write_metadata(&path, &list)
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn leak_code(code: String) -> &'static str {
    match code.as_str() {
        "pairing-invalid" => LinkError::PairingInvalid.code(),
        "pairing-expired" => LinkError::PairingExpired.code(),
        "pairing-claimed" => LinkError::PairingClaimed.code(),
        "pairing-rejected" => LinkError::PairingRejected.code(),
        "pairing-cancelled" => LinkError::PairingCancelled.code(),
        "device-unknown" => LinkError::DeviceUnknown.code(),
        "device-revoked" => LinkError::DeviceRevoked.code(),
        "host-identity-mismatch" => LinkError::HostIdentityMismatch.code(),
        "transport-version-unsupported" => LinkError::TransportVersionUnsupported.code(),
        _ => LinkError::PairingInvalid.code(),
    }
}

#[cfg(test)]
mod static_file_tests {
    use super::*;
    use tempfile::tempdir;

    fn roots() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let dir = tempdir().unwrap();
        let shell = dir.path().join("web");
        let packages = dir.path().join("packages");
        std::fs::create_dir_all(&shell).unwrap();
        std::fs::write(shell.join("index.html"), "shell").unwrap();
        std::fs::write(shell.join("main.js"), "main").unwrap();
        let bundle = packages.join("files").join("dist").join("web");
        std::fs::create_dir_all(bundle.join("chunks")).unwrap();
        std::fs::write(bundle.join("entry.js"), "entry").unwrap();
        std::fs::write(bundle.join("chunks").join("a.js"), "chunk").unwrap();
        std::fs::write(packages.join("files").join("secret.txt"), "secret").unwrap();
        (dir, shell, packages)
    }

    fn name(path: PathBuf) -> String {
        path.file_name().unwrap().to_string_lossy().into_owned()
    }

    #[test]
    fn package_paths_read_only_the_package_bundle() {
        let (_dir, shell, packages) = roots();
        let read = |path: &str| static_file(&shell, Some(&packages), path);
        assert_eq!(name(read("/packages/files/entry.js").unwrap()), "entry.js");
        assert_eq!(name(read("/packages/files/chunks/a.js").unwrap()), "a.js");
        assert_eq!(name(read("/main.js").unwrap()), "main.js");
        // A missing module fails as missing instead of answering with a page.
        assert!(read("/packages/files/missing.js").is_err());
        assert!(read("/packages/unknown/entry.js").is_err());
        // Nothing above the bundle, and no odd package ids.
        assert!(read("/packages/files/../secret.txt").is_err());
        assert!(read("/packages/files/..%2fsecret.txt").is_err());
        assert!(read("/packages/..%2ffiles/entry.js").is_err());
        assert!(read("/packages/Files/entry.js").is_err());
    }

    #[test]
    fn without_a_package_root_the_shell_keeps_its_fallback() {
        let (_dir, shell, _packages) = roots();
        // The phone layout: packages sit next to the shell, and unknown paths
        // are the app's routes.
        assert_eq!(name(static_file(&shell, None, "/p/project").unwrap()), "index.html");
    }

    #[test]
    fn preferred_port_ignores_nonsense() {
        assert_eq!(preferred_port(&json!({ "preferredPort": 41234 })), Some(41234));
        assert_eq!(preferred_port(&json!({ "preferredPort": 0 })), None);
        assert_eq!(preferred_port(&json!({ "preferredPort": 70000 })), None);
        assert_eq!(preferred_port(&json!({ "preferredPort": "41234" })), None);
        assert_eq!(preferred_port(&json!({})), None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn only_exact_host_rejections_are_authoritative_orphan_evidence() {
        for code in ["pairing-invalid", "device-unknown"] {
            assert!(authoritative_orphan(&ControlMessage::ConnectionRejected {
                code: code.into(),
            }));
        }
        assert!(!authoritative_orphan(&ControlMessage::ConnectionRejected {
            code: "unknown".into(),
        }));
        assert!(!authoritative_orphan(&ControlMessage::DeviceRevoked));
    }

    #[test]
    fn reconnect_metadata_can_be_durably_prepared_before_confirmation() {
        let dir = tempdir().unwrap();
        persist_metadata(
            dir.path(),
            "host-endpoint",
            "Polyth",
            None,
            "pairing-id",
            "prepared",
            None,
        )
        .unwrap();
        let saved = read_metadata(&metadata_path(dir.path())).unwrap();
        let item = &saved[0];
        assert_eq!(item["pairingId"], "pairing-id");
        assert_eq!(item["pairingState"], "prepared");
        assert_eq!(item["hostEndpointId"], "host-endpoint");
    }

    #[test]
    fn public_connection_list_does_not_leak_pairing_material() {
        let dir = tempdir().unwrap();
        persist_metadata(
            dir.path(),
            "host-endpoint",
            "Polyth",
            None,
            "pairing-secret-reference",
            "active",
            Some("device-id"),
        )
        .unwrap();
        let public = list_metadata(dir.path()).unwrap().to_string();
        assert!(!public.contains("pairing-secret-reference"));
        assert!(!public.contains("device-id"));
        assert!(!public.contains("directAddresses"));
        assert!(!public.contains("relayUrls"));
    }

    #[test]
    fn malformed_metadata_is_never_replaced() {
        let dir = tempdir().unwrap();
        let path = metadata_path(dir.path());
        std::fs::write(&path, b"not json").unwrap();
        assert_eq!(
            persist_metadata(
                dir.path(),
                "host-endpoint",
                "Polyth",
                None,
                "pairing-id",
                "prepared",
                None,
            ),
            Err(LinkError::PairingStorageFailed)
        );
        assert_eq!(std::fs::read(path).unwrap(), b"not json");
    }

    #[test]
    fn revocation_is_durable_and_public() {
        let dir = tempdir().unwrap();
        persist_metadata(
            dir.path(),
            "host-endpoint",
            "Polyth",
            None,
            "pairing-id",
            "active",
            Some("device-id"),
        )
        .unwrap();
        mark_metadata_revoked(dir.path(), "host-endpoint").unwrap();
        let raw = read_metadata(&metadata_path(dir.path())).unwrap();
        assert_eq!(raw[0]["pairingState"], "revoked");
        assert_eq!(raw[0]["revoked"], true);
        let public = list_metadata(dir.path()).unwrap();
        assert_eq!(public[0]["revoked"], true);
    }

    #[test]
    fn a_name_given_here_wins_over_the_server_name_until_cleared() {
        let dir = tempdir().unwrap();
        let pair = |label: &str| {
            persist_metadata(
                dir.path(),
                "host-endpoint",
                label,
                None,
                "pairing-id",
                "active",
                None,
            )
        };
        pair("Desk").unwrap();
        assert_eq!(
            rename_metadata(dir.path(), "host-endpoint", "  Studio\n").unwrap(),
            "Studio"
        );
        let public = list_metadata(dir.path()).unwrap();
        assert_eq!(public[0]["hostLabel"], "Studio");
        assert_eq!(public[0]["serverLabel"], "Desk");
        assert_eq!(public[0]["customLabel"], "Studio");

        // The host's current name updates the server name, not this device's.
        assert_eq!(
            mark_metadata_connected(dir.path(), "host-endpoint", "direct", Some("Office")).unwrap(),
            "Studio"
        );
        // Pairing the same server again keeps the name given to it here.
        pair("Office").unwrap();
        assert_eq!(list_metadata(dir.path()).unwrap()[0]["hostLabel"], "Studio");

        assert_eq!(
            rename_metadata(dir.path(), "host-endpoint", " ").unwrap(),
            "Office"
        );
        let public = list_metadata(dir.path()).unwrap();
        assert_eq!(public[0]["hostLabel"], "Office");
        assert_eq!(public[0]["customLabel"], "");
        assert_eq!(
            rename_metadata(dir.path(), "other-host", "Studio"),
            Err(LinkError::DeviceUnknown)
        );
    }

    #[test]
    fn a_connection_without_a_host_name_keeps_the_saved_one() {
        let dir = tempdir().unwrap();
        persist_metadata(
            dir.path(),
            "host-endpoint",
            "Desk",
            None,
            "pairing-id",
            "active",
            None,
        )
        .unwrap();
        assert_eq!(
            mark_metadata_connected(dir.path(), "host-endpoint", "relay", None).unwrap(),
            "Desk"
        );
        assert_eq!(list_metadata(dir.path()).unwrap()[0]["serverLabel"], "Desk");
    }

    #[test]
    fn all_supported_transport_policies_restore_exactly() {
        assert_eq!(
            transport_policy("direct-preferred").unwrap(),
            TransportPolicy::DirectPreferred
        );
        assert_eq!(
            transport_policy("relay-only").unwrap(),
            TransportPolicy::RelayOnly
        );
        assert_eq!(
            transport_policy("air-gapped").unwrap(),
            TransportPolicy::AirGapped
        );
        assert!(transport_policy("anything-else").is_err());
    }

    #[test]
    fn connection_acceptance_requires_the_current_protocol() {
        let accepted = |version| ControlMessage::ConnectionAccepted {
            version,
            connection_id: "connection".into(),
            grant_revision: 1,
            host_label: Some(" Studio\n".into()),
        };
        assert_eq!(
            validate_connection_response(accepted(PROTOCOL_VERSION)),
            Ok(Some("Studio".into()))
        );
        assert_eq!(
            validate_connection_response(accepted(PROTOCOL_VERSION + 1)),
            Err(LinkError::TransportVersionUnsupported.code())
        );
    }

    #[test]
    fn local_client_storage_is_bounded_and_connection_scoped() {
        let dir = tempdir().unwrap();
        let a = client_storage_root(dir.path(), "connection-a");
        let b = client_storage_root(dir.path(), "connection-b");
        write_client_storage_record(&a, "draft.v1", "draft for a").unwrap();
        write_client_storage_record(&b, "draft.v1", "draft for b").unwrap();
        assert_eq!(std::fs::read_to_string(a.join("draft.v1")).unwrap(), "draft for a");
        assert_eq!(std::fs::read_to_string(b.join("draft.v1")).unwrap(), "draft for b");
        assert_ne!(a, b);
        assert!(client_storage_key_valid("draft.v1_1-2"));
        assert!(!client_storage_key_valid("../draft"));
        assert_eq!(
            write_client_storage_record(&a, "too-large", &"x".repeat(CLIENT_STORAGE_VALUE_BYTES + 1)),
            Err(LinkError::RequestTooLarge)
        );
    }

    #[test]
    fn stale_interrupted_temp_and_repeated_writers_do_not_block_reopen() {
        let dir = tempdir().unwrap();
        let root = client_storage_root(dir.path(), "connection-a");
        ensure_client_storage_root(&root).unwrap();
        std::fs::write(root.join(".draft.v1.1234.tmp"), b"interrupted").unwrap();
        write_client_storage_record(&root, "draft.v1", "after restart").unwrap();
        assert!(!root.join(".draft.v1.1234.tmp").exists());
        for value in ["first", "second", "third", "fourth"] {
            write_client_storage_record(&root, "draft.v1", value).unwrap();
        }
        let value = std::fs::read_to_string(root.join("draft.v1")).unwrap();
        assert!(["first", "second", "third", "fourth"].contains(&value.as_str()));
    }

    #[cfg(unix)]
    #[test]
    fn client_storage_refuses_symlink_roots_and_records() {
        use std::os::unix::fs::symlink;

        let dir = tempdir().unwrap();
        let outside = tempdir().unwrap();
        let root = client_storage_root(dir.path(), "connection-a");
        std::fs::create_dir(dir.path().join("client-context")).unwrap();
        symlink(outside.path(), &root).unwrap();
        assert_eq!(ensure_client_storage_root(&root), Err(LinkError::PairingStorageFailed));

        let safe = client_storage_root(dir.path(), "connection-b");
        ensure_client_storage_root(&safe).unwrap();
        symlink(outside.path().join("missing"), safe.join("draft.v1")).unwrap();
        assert_eq!(
            write_client_storage_record(&safe, "draft.v1", "no escape"),
            Err(LinkError::PairingStorageFailed)
        );
    }

    /// What the fake host answers to a trusted `ConnectionHello`.
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum FakeHostAnswer {
        Accept,
        /// Accepts, then never answers on the control stream: a connection
        /// whose path died while the phone was suspended.
        Mute,
        /// Accepts and keeps sending data, but answers a Ping past the liveness
        /// deadline: a relay path queueing the Pong behind a photo download.
        Busy,
        /// Accepts and never answers a Ping, but data still comes after one:
        /// what the host sent before it dropped the link, held up on the way
        /// while the phone slept.
        Leftovers,
        /// Takes the hello and says nothing: a dial that does not get through.
        Unheard,
        /// Accepts, then names the relays to dial from now on.
        AcceptAndName(&'static [&'static str]),
        Revoked,
        /// Closes as revoked without waiting for its message to arrive, the way
        /// a real host answers a revoked device.
        RevokedAbruptly,
    }

    /// A minimal trusted host: accepts each connection's hello with the
    /// scripted answers (the last one repeats), answers every HTTP stream with
    /// `conn-<n>` and hands each live connection to the test so it can drop it.
    fn spawn_fake_host(
        host: iroh::Endpoint,
        answers: Vec<FakeHostAnswer>,
    ) -> tokio::sync::mpsc::UnboundedReceiver<Connection> {
        use polyth_link_core::protocol::{HttpResponseHeadV1, STREAM_CONTROL};
        use polyth_link_core::wire::{read_len_prefixed, read_stream_kind};
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        tokio::spawn(async move {
            let mut index = 0usize;
            while let Some(incoming) = host.accept().await {
                let Ok(connecting) = incoming.accept() else { continue };
                let Ok(connection) = connecting.await else { continue };
                index += 1;
                let answer = answers[(index - 1).min(answers.len() - 1)];
                let tx = tx.clone();
                tokio::spawn(async move {
                    let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                    assert_eq!(read_stream_kind(&mut recv).await.unwrap(), STREAM_CONTROL);
                    let ControlMessage::ConnectionHello { device_endpoint, .. } =
                        read_control(&mut recv).await.unwrap()
                    else {
                        panic!("expected a trusted hello");
                    };
                    assert_eq!(device_endpoint, connection.remote_id().to_string());
                    if answer == FakeHostAnswer::RevokedAbruptly {
                        connection.close(0u32.into(), b"revoked");
                        return;
                    }
                    if answer == FakeHostAnswer::Unheard {
                        let _ = connection.closed().await;
                        return;
                    }
                    if answer == FakeHostAnswer::Revoked {
                        let _ = write_control(
                            &mut send,
                            &ControlMessage::ConnectionRejected { code: "device-revoked".into() },
                        )
                        .await;
                        let _ = send.finish();
                        let _ = connection.closed().await;
                        return;
                    }
                    write_control(
                        &mut send,
                        &ControlMessage::ConnectionAccepted {
                            version: PROTOCOL_VERSION,
                            connection_id: format!("conn-{index}"),
                            grant_revision: 1,
                            host_label: None,
                        },
                    )
                    .await
                    .unwrap();
                    if let FakeHostAnswer::AcceptAndName(relays) = answer {
                        let relay_urls = relays.iter().map(ToString::to_string).collect();
                        write_control(&mut send, &ControlMessage::HostDescriptorUpdated { relay_urls })
                            .await
                            .unwrap();
                    }
                    let _ = tx.send(connection.clone());
                    // Keep the control stream open for the connection lifetime
                    // and answer pings like the real host, unless muted.
                    tokio::spawn(async move {
                        let mut send = send;
                        let mut recv = recv;
                        while let Ok(message) = read_control(&mut recv).await {
                            let ControlMessage::Ping { nonce } = message else { continue };
                            match answer {
                                FakeHostAnswer::Accept | FakeHostAnswer::AcceptAndName(_) => {
                                    let _ = write_control(&mut send, &ControlMessage::Pong { nonce }).await;
                                }
                                FakeHostAnswer::Busy => {
                                    let late = LIVENESS_TIMEOUT + Duration::from_secs(2);
                                    let until = tokio::time::Instant::now() + late;
                                    while tokio::time::Instant::now() < until {
                                        tokio::time::sleep(Duration::from_millis(500)).await;
                                        let traffic = ControlMessage::Ping { nonce: [7u8; 16] };
                                        let _ = write_control(&mut send, &traffic).await;
                                    }
                                    let _ = write_control(&mut send, &ControlMessage::Pong { nonce }).await;
                                }
                                FakeHostAnswer::Leftovers => {
                                    for _ in 0..40 {
                                        let held_up = ControlMessage::Ping { nonce: [7u8; 16] };
                                        let _ = write_control(&mut send, &held_up).await;
                                        tokio::time::sleep(Duration::from_millis(5)).await;
                                    }
                                }
                                FakeHostAnswer::Mute
                                | FakeHostAnswer::Unheard
                                | FakeHostAnswer::Revoked
                                | FakeHostAnswer::RevokedAbruptly => {}
                            }
                        }
                    });
                    while let Ok((mut send, mut recv)) = connection.accept_bi().await {
                        assert_eq!(read_stream_kind(&mut recv).await.unwrap(), STREAM_HTTP);
                        let payload =
                            read_len_prefixed(&mut recv, Limits::v1().http_head_bytes).await.unwrap();
                        let mut framed = (payload.len() as u32).to_be_bytes().to_vec();
                        framed.extend_from_slice(&payload);
                        let (head, _): (HttpRequestHeadV1, usize) = decode_head(&framed).unwrap();
                        SEEN_REQUESTS
                            .lock()
                            .unwrap()
                            .push((head.method.clone(), head.path_and_query.clone(), head.body_length));
                        let body = format!("conn-{index}");
                        let response = HttpResponseHeadV1 {
                            version: PROTOCOL_VERSION,
                            request_id: head.request_id,
                            status: 200,
                            headers: vec![("content-type".into(), "text/plain".into())],
                            body_length: Some(body.len() as u64),
                        };
                        write_all(&mut send, &encode_head(&response).unwrap()).await.unwrap();
                        write_all(&mut send, body.as_bytes()).await.unwrap();
                        let _ = send.finish();
                    }
                });
            }
        });
        rx
    }

    struct LinkFixture {
        _dir: tempfile::TempDir,
        state: Arc<Mutex<ClientState>>,
        host_id: String,
        port: u16,
        cookie: String,
    }

    async fn link_fixture(answers: Vec<FakeHostAnswer>) -> (LinkFixture, tokio::sync::mpsc::UnboundedReceiver<Connection>) {
        link_fixture_as(TransportPolicy::AirGapped, answers).await
    }

    /// `policy` is what the pairing allows; the endpoints here never use a relay.
    async fn link_fixture_as(
        policy: TransportPolicy,
        answers: Vec<FakeHostAnswer>,
    ) -> (LinkFixture, tokio::sync::mpsc::UnboundedReceiver<Connection>) {
        let dir = tempdir().unwrap();
        let host_identity = identity::load_or_create(dir.path().join("host")).unwrap();
        let device_identity = identity::load_or_create(dir.path().join("device")).unwrap();
        let host = bind_link_endpoint(host_identity.secret_key(), TransportPolicy::AirGapped)
            .await
            .unwrap();
        let device = bind_link_endpoint(device_identity.secret_key(), TransportPolicy::AirGapped)
            .await
            .unwrap();
        let host_id = host.id().to_string();
        persist_metadata(dir.path(), &host_id, "Desk", None, "pair", "active", Some("phone"))
            .unwrap();
        let route = HostRoute::new(&device, policy, host.addr());
        let connections = spawn_fake_host(host, answers);
        let link = route
            .clone()
            .dial(Some(device))
            .await
            .unwrap_or_else(|failure| panic!("initial connect failed: {failure:?}"));
        let connection = link.connection.clone();
        let state = Arc::new(Mutex::new(new_state(dir.path().to_path_buf(), None)));
        let (published, link_rx) = watch::channel(Some(connection));
        let probe = Arc::new(Notify::new());
        let proxy = start_proxy(
            link_rx,
            None,
            dir.path().to_path_buf(),
            host_id.clone(),
            None,
            new_launch(1_700_000_000_000),
        )
            .await
            .unwrap();
        let port = proxy.listener.port;
        let cookie = format!(
            "{}={}",
            polyth_link_core::local_proxy::proxy_session_cookie(port),
            proxy.boot.lock().await.session_hex()
        );
        let proxy_listener = proxy.listener.clone();
        let trace = proxy.launch.clone();
        let generation = {
            let mut guard = state.lock().await;
            let generation = next_generation(&mut guard);
            guard.sessions.insert(
                host_id.clone(),
                LiveSession {
                    generation,
                    connection_id: host_id.clone(),
                    host_endpoint_id: host_id.clone(),
                    host_label: "Desk".into(),
                    endpoint: Some(link.endpoint.clone()),
                    link: published,
                    probe: probe.clone(),
                    proxy,
                },
            );
            generation
        };
        spawn_control_loop(
            state.clone(),
            generation,
            link,
            route,
            proxy_listener,
            probe,
            trace,
        );
        (
            LinkFixture { _dir: dir, state, host_id, port, cookie },
            connections,
        )
    }

    async fn proxied_get(port: u16, cookie: &str) -> std::io::Result<String> {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await?;
        let request = format!(
            "GET /api/ping HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nCookie: {cookie}\r\n\r\n"
        );
        stream.write_all(request.as_bytes()).await?;
        let mut response = String::new();
        stream.read_to_string(&mut response).await?;
        Ok(response)
    }

    /// Every request head the fake host received: (method, path, body_length).
    static SEEN_REQUESTS: std::sync::Mutex<Vec<(String, String, Option<u64>)>> =
        std::sync::Mutex::new(Vec::new());

    async fn proxied_raw(port: u16, cookie: &str, request_line: &str, tail: &[u8]) -> std::io::Result<String> {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await?;
        let mut request = format!(
            "{request_line}\r\nHost: 127.0.0.1:{port}\r\nCookie: {cookie}\r\n\r\n"
        )
        .into_bytes();
        request.extend_from_slice(tail);
        stream.write_all(&request).await?;
        let mut response = String::new();
        stream.read_to_string(&mut response).await?;
        Ok(response)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn bodyless_delete_and_patch_without_content_length_are_forwarded() {
        let (fixture, mut connections) = link_fixture(vec![FakeHostAnswer::Accept]).await;
        connections.recv().await.unwrap();
        for method in ["DELETE", "PATCH"] {
            let response = proxied_raw(
                fixture.port,
                &fixture.cookie,
                &format!("{method} /api/schedule/{method} HTTP/1.1"),
                b"",
            )
            .await
            .unwrap();
            assert!(response.starts_with("HTTP/1.1 200"), "{method}: {response}");
            assert!(response.ends_with("conn-1"), "{method}: {response}");
            let path = format!("/api/schedule/{method}");
            let seen = SEEN_REQUESTS.lock().unwrap();
            assert!(
                seen.iter().any(|(m, p, len)| m == method && *p == path && *len == Some(0)),
                "{method}: {seen:?}"
            );
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_mutation_with_bytes_but_no_content_length_is_rejected() {
        let (fixture, mut connections) = link_fixture(vec![FakeHostAnswer::Accept]).await;
        connections.recv().await.unwrap();
        let response = proxied_raw(
            fixture.port,
            &fixture.cookie,
            "DELETE /api/schedule/abc HTTP/1.1",
            b"smuggled",
        )
        .await
        .unwrap();
        assert!(response.starts_with("HTTP/1.1 400"), "{response}");
    }

    fn decoded_body(result: &Value) -> String {
        use base64::Engine as _;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(result["bodyBase64"].as_str().unwrap())
            .unwrap();
        String::from_utf8(bytes).unwrap()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn native_http_runs_over_the_link_without_the_loopback_session() {
        let (fixture, _connections) = link_fixture(vec![FakeHostAnswer::Accept]).await;
        // No cookie and no loopback connection: the device grant on the link
        // is the only credential.
        let read = dispatch(
            fixture.state.clone(),
            "http",
            json!({ "connectionId": fixture.host_id, "method": "GET", "path": "/api/watch/overview?limit=5" }),
        )
        .await
        .unwrap();
        assert_eq!(read["status"], 200);
        assert_eq!(read["headers"]["content-type"], "text/plain");
        assert_eq!(decoded_body(&read), "conn-1");

        let sent = dispatch(
            fixture.state.clone(),
            "http",
            json!({
                "connectionId": fixture.host_id,
                "method": "POST",
                "path": "/api/watch/sessions/abc/send",
                "headers": { "Content-Type": "application/json", "Cookie": "a=b" },
                "bodyBase64": "eyJ0ZXh0IjoiaGkifQ==",
            }),
        )
        .await
        .unwrap();
        assert_eq!(sent["status"], 200);
        assert_eq!(decoded_body(&sent), "conn-1");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn native_http_refuses_what_the_proxy_would_refuse() {
        let (fixture, _connections) = link_fixture(vec![FakeHostAnswer::Accept]).await;
        let call = |params: Value| dispatch(fixture.state.clone(), "http", params);
        let id = fixture.host_id.clone();
        assert_eq!(
            call(json!({ "connectionId": id, "method": "GET", "path": "/index.html" })).await,
            Err(LinkError::RequestPathDenied.code())
        );
        assert_eq!(
            call(json!({ "connectionId": id, "method": "GET", "path": "/api/x y" })).await,
            Err(LinkError::RequestPathDenied.code())
        );
        assert_eq!(
            call(json!({ "connectionId": id, "method": "TRACE", "path": "/api/ping" })).await,
            Err(LinkError::RequestHeaderInvalid.code())
        );
        assert_eq!(
            call(json!({ "connectionId": id, "method": "POST", "path": "/api/ping", "bodyBase64": "***" })).await,
            Err(LinkError::RequestHeaderInvalid.code())
        );
        assert_eq!(
            call(json!({ "connectionId": "unknown-host", "method": "GET", "path": "/api/ping" })).await,
            Err(LinkError::TransportUnavailable.code())
        );
    }

    #[test]
    fn native_http_result_reads_status_headers_and_body() {
        let parsed = native_http_result(
            b"HTTP/1.1 404 \r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}",
        )
        .unwrap();
        assert_eq!(parsed["status"], 404);
        assert_eq!(parsed["headers"]["content-type"], "application/json");
        assert_eq!(decoded_body(&parsed), "{}");
        assert!(native_http_result(b"HTTP/1.1 200 \r\nContent-Length: 0").is_none());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn lost_transport_reconnects_behind_the_same_loopback_origin() {
        let (fixture, mut connections) = link_fixture(vec![FakeHostAnswer::Accept]).await;
        let first = connections.recv().await.unwrap();
        let response = proxied_get(fixture.port, &fixture.cookie).await.unwrap();
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
        assert!(response.ends_with("conn-1"), "{response}");

        // The host drops the link (a phone suspended past the idle timeout, a
        // network hand-off or a host restart all look like this to the client).
        let client_side = fixture
            .state
            .lock()
            .await
            .sessions
            .get(&fixture.host_id)
            .and_then(|session| session.link.borrow().clone())
            .expect("the link is up");
        first.close(0u32.into(), b"gone");
        // Requests park once the client knows the link is gone. One sent while
        // the close is still in flight rides the dying connection and fails, so
        // wait for the client to hear it.
        tokio::time::timeout(Duration::from_secs(20), client_side.closed())
            .await
            .expect("the client never heard the close");
        let response = tokio::time::timeout(
            Duration::from_secs(20),
            proxied_get(fixture.port, &fixture.cookie),
        )
        .await
        .expect("request parked until the link returned")
        .unwrap();
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
        assert!(response.ends_with("conn-2"), "{response}");
        connections.recv().await.unwrap();

        let status = dispatch(
            fixture.state.clone(),
            "status",
            json!({ "connectionId": fixture.host_id }),
        )
        .await
        .unwrap();
        assert_eq!(status["state"], "connected");
        assert_eq!(status["origin"], format!("http://127.0.0.1:{}", fixture.port));
        assert_eq!(status["reconnecting"], false);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_silent_link_is_replaced_when_the_app_returns() {
        let (fixture, mut connections) =
            link_fixture(vec![FakeHostAnswer::Mute, FakeHostAnswer::Accept]).await;
        connections.recv().await.unwrap();
        let response = proxied_get(fixture.port, &fixture.cookie).await.unwrap();
        assert!(response.ends_with("conn-1"), "{response}");

        // The foreground status read probes the link; the muted host never
        // answers, so the client replaces it instead of waiting for QUIC's
        // idle timeout.
        let link_of = |state: Arc<Mutex<ClientState>>, id: String| async move {
            state
                .lock()
                .await
                .sessions
                .get(&id)
                .and_then(|session| session.link.borrow().clone())
                .map(|connection| connection.stable_id())
        };
        let first = link_of(fixture.state.clone(), fixture.host_id.clone()).await;
        let probed_at = tokio::time::Instant::now();
        dispatch(
            fixture.state.clone(),
            "status",
            json!({ "connectionId": fixture.host_id }),
        )
        .await
        .unwrap();
        tokio::time::timeout(LIVENESS_TIMEOUT + Duration::from_secs(10), connections.recv())
            .await
            .expect("a silent link was not replaced")
            .unwrap();
        // The spare is dialed after `LIVENESS_HEDGE_AFTER` of silence, not
        // after the full Pong deadline.
        assert!(
            probed_at.elapsed() < LIVENESS_TIMEOUT,
            "the replacement waited for the full liveness timeout: {:?}",
            probed_at.elapsed()
        );
        // The host accepts the spare before the client moves to it; a request
        // sent in between would still ride the silent link.
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let now = link_of(fixture.state.clone(), fixture.host_id.clone()).await;
                if now.is_some() && now != first {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the client never moved to the spare");
        let response = tokio::time::timeout(
            Duration::from_secs(20),
            proxied_get(fixture.port, &fixture.cookie),
        )
        .await
        .expect("request parked until the link returned")
        .unwrap();
        assert!(response.ends_with("conn-2"), "{response}");
    }

    async fn session_trace(fixture: &LinkFixture) -> LaunchPhases {
        fixture
            .state
            .lock()
            .await
            .sessions
            .get(&fixture.host_id)
            .expect("the fixture's session")
            .proxy
            .launch
            .clone()
    }

    fn phase(trace: &LaunchPhases, name: &str) -> Option<u64> {
        trace.lock().unwrap().get(name).and_then(Value::as_u64)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_link_frozen_past_the_idle_timeout_gets_its_spare_at_once() {
        let (fixture, mut connections) =
            link_fixture(vec![FakeHostAnswer::Mute, FakeHostAnswer::Accept]).await;
        connections.recv().await.unwrap();
        let trace = session_trace(&fixture).await;
        // The process stood still for a minute: longer than the host keeps an
        // idle connection, so the silence that follows the Ping is certain.
        mark_launch_value(&trace, TEST_FREEZE_MS, json!(60_000u64));
        dispatch(
            fixture.state.clone(),
            "status",
            json!({ "connectionId": fixture.host_id }),
        )
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(10), connections.recv())
            .await
            .expect("a frozen link was not replaced")
            .unwrap();
        let probed = phase(&trace, "resumeProbeAt").expect("the probe is recorded");
        let hedged = phase(&trace, "resumeHedgedAt").expect("the spare dial is recorded");
        // Not the handshake's duration, which depends on the machine: the
        // spare is dialed with the Ping, not `LIVENESS_HEDGE_AFTER` later.
        assert!(
            hedged.saturating_sub(probed) < LIVENESS_HEDGE_AFTER.as_millis() as u64 / 2,
            "the spare waited {} ms after a freeze",
            hedged.saturating_sub(probed)
        );
        assert!(phase(&trace, "resumeFrozenFrom").is_some(), "the freeze is recorded");
        assert_eq!(trace.lock().unwrap()["resumeLoopback"], "ok");
        tokio::time::timeout(Duration::from_secs(5), async {
            while phase(&trace, "resumeReplacedAt").is_none() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the replacement is recorded");
        let response = proxied_get(fixture.port, &fixture.cookie).await.unwrap();
        // Whichever of the spare's dials was through first, not the dead link.
        assert!(response.contains("conn-") && !response.ends_with("conn-1"), "{response}");
    }

    /// The device's UDP port as the host sees it: one per endpoint.
    fn device_port(connection: &Connection) -> u16 {
        connection
            .paths()
            .iter()
            .find_map(|path| match path.remote_addr() {
                iroh::TransportAddr::Ip(address) => Some(address.port()),
                _ => None,
            })
            .expect("a direct path")
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_return_does_not_wait_for_a_dial_that_gets_nowhere() {
        // The spare is dialed from the endpoint that was there when the phone
        // slept, and nothing it sends is answered.
        let (fixture, mut connections) = link_fixture(vec![
            FakeHostAnswer::Mute,
            FakeHostAnswer::Unheard,
            FakeHostAnswer::Accept,
        ])
        .await;
        let first = connections.recv().await.unwrap();
        let trace = session_trace(&fixture).await;
        mark_launch_value(&trace, TEST_FREEZE_MS, json!(60_000u64));
        dispatch(
            fixture.state.clone(),
            "status",
            json!({ "connectionId": fixture.host_id }),
        )
        .await
        .unwrap();
        let next = tokio::time::timeout(RECONNECT_ATTEMPT_TIMEOUT / 2, connections.recv())
            .await
            .expect("the return waited for a dial nobody answers")
            .unwrap();
        assert_ne!(device_port(&first), device_port(&next), "dialed from the same endpoint again");
        tokio::time::timeout(Duration::from_secs(5), async {
            while phase(&trace, "resumeReplacedAt").is_none() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the client never moved to the link that answered");
        let response = proxied_get(fixture.port, &fixture.cookie).await.unwrap();
        assert!(response.ends_with("conn-3"), "{response}");
    }

    /// Announces a return to the foreground and waits until the client runs on
    /// another link; how long that took.
    async fn replaced_after_return(fixture: &LinkFixture, trace: &LaunchPhases) -> Duration {
        let returned = tokio::time::Instant::now();
        dispatch(
            fixture.state.clone(),
            "status",
            json!({ "connectionId": fixture.host_id }),
        )
        .await
        .unwrap();
        tokio::time::timeout(LIVENESS_TIMEOUT * 4, async {
            while phase(trace, "resumeReplacedAt").is_none() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the dead link was never replaced");
        returned.elapsed()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn data_sent_before_a_long_freeze_does_not_pass_for_an_answer() {
        let (fixture, mut connections) =
            link_fixture(vec![FakeHostAnswer::Leftovers, FakeHostAnswer::Accept]).await;
        connections.recv().await.unwrap();
        let trace = session_trace(&fixture).await;
        mark_launch_value(&trace, TEST_FREEZE_MS, json!(60_000u64));
        let took = replaced_after_return(&fixture, &trace).await;
        assert!(took < LIVENESS_TIMEOUT, "a dead link passed for a live one for {took:?}");
        let response = proxied_get(fixture.port, &fixture.cookie).await.unwrap();
        // Whichever of the spare's dials was through first, not the dead link.
        assert!(response.contains("conn-") && !response.ends_with("conn-1"), "{response}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_link_that_falls_silent_after_some_data_still_gets_its_spare() {
        // Away for a moment: no freeze to go by, only the silence.
        let (fixture, mut connections) =
            link_fixture(vec![FakeHostAnswer::Leftovers, FakeHostAnswer::Accept]).await;
        connections.recv().await.unwrap();
        let trace = session_trace(&fixture).await;
        let took = replaced_after_return(&fixture, &trace).await;
        assert!(took < LIVENESS_TIMEOUT, "data that had stopped held a dead link for {took:?}");
        let response = proxied_get(fixture.port, &fixture.cookie).await.unwrap();
        // Whichever of the spare's dials was through first, not the dead link.
        assert!(response.contains("conn-") && !response.ends_with("conn-1"), "{response}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_endpoint_of_a_lost_link_is_joined_by_fresh_ones_sooner() {
        // Neither it nor the first fresh one gets through. The next one starts
        // before a launch would dial its third, however slow the machine is.
        // After a freeze the spare dials, after a loss the redial does.
        for frozen in [true, false] {
            let before = if frozen { FakeHostAnswer::Mute } else { FakeHostAnswer::Accept };
            let (fixture, mut connections) = link_fixture(vec![
                before,
                FakeHostAnswer::Unheard,
                FakeHostAnswer::Unheard,
                FakeHostAnswer::Accept,
            ])
            .await;
            let first = connections.recv().await.unwrap();
            let trace = session_trace(&fixture).await;
            let lost = tokio::time::Instant::now();
            if frozen {
                mark_launch_value(&trace, TEST_FREEZE_MS, json!(60_000u64));
                let returned = json!({ "connectionId": fixture.host_id });
                dispatch(fixture.state.clone(), "status", returned).await.unwrap();
            } else {
                first.close(0u32.into(), b"gone");
            }
            tokio::time::timeout(RECONNECT_ATTEMPT_TIMEOUT, connections.recv())
                .await
                .expect("the link did not come back")
                .unwrap();
            let took = lost.elapsed();
            assert!(took < DIAL_STARTS[2], "frozen {frozen}: back after {took:?}");
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_host_names_the_relay_the_next_launch_dials() {
        let dir = tempdir().unwrap();
        let saved = |dir: &Path| read_metadata(&metadata_path(dir)).unwrap()[0].clone();
        persist_metadata(dir.path(), "host-endpoint", "Desk", None, "pair", "active", Some("phone"))
            .unwrap();
        save_relays(dir.path(), "host-endpoint", &["https://old.relay.example/".into()]).unwrap();
        assert_eq!(saved(dir.path())["relayUrls"], json!(["https://old.relay.example/"]));

        let (fixture, mut connections) = link_fixture_as(
            TransportPolicy::DirectPreferred,
            vec![FakeHostAnswer::AcceptAndName(&["https://near.relay.example/"])],
        )
        .await;
        let data_dir = fixture._dir.path().to_path_buf();
        connections.recv().await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            while saved(&data_dir)["relayUrls"] != json!(["https://near.relay.example/"]) {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the relay the host named is not remembered");
        assert_eq!(saved(&data_dir)["pairingState"], "active");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_answering_link_survives_a_freeze() {
        // A second answer stands ready: the spare dialed with the Ping may
        // reach the host before the Pong drops it.
        let (fixture, mut connections) =
            link_fixture(vec![FakeHostAnswer::Accept, FakeHostAnswer::Accept]).await;
        connections.recv().await.unwrap();
        let trace = session_trace(&fixture).await;
        mark_launch_value(&trace, TEST_FREEZE_MS, json!(60_000u64));
        dispatch(
            fixture.state.clone(),
            "status",
            json!({ "connectionId": fixture.host_id }),
        )
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            while phase(&trace, "resumeAnsweredAt").is_none() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the link's answer is recorded");
        // Past the point where a spare would have taken over.
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(phase(&trace, "resumeReplacedAt").is_none(), "a link that answered was replaced");
        let response = proxied_get(fixture.port, &fixture.cookie).await.unwrap();
        assert!(response.ends_with("conn-1"), "{response}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_answering_link_survives_the_foreground_probe() {
        let (fixture, mut connections) = link_fixture(vec![FakeHostAnswer::Accept]).await;
        connections.recv().await.unwrap();
        for _ in 0..3 {
            dispatch(
                fixture.state.clone(),
                "status",
                json!({ "connectionId": fixture.host_id }),
            )
            .await
            .unwrap();
        }
        let again =
            tokio::time::timeout(LIVENESS_TIMEOUT + Duration::from_secs(2), connections.recv()).await;
        assert!(again.is_err(), "a healthy link was replaced");
        let response = proxied_get(fixture.port, &fixture.cookie).await.unwrap();
        assert!(response.ends_with("conn-1"), "{response}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_busy_link_outlives_a_late_pong() {
        let (fixture, mut connections) = link_fixture(vec![FakeHostAnswer::Busy]).await;
        connections.recv().await.unwrap();
        dispatch(
            fixture.state.clone(),
            "status",
            json!({ "connectionId": fixture.host_id }),
        )
        .await
        .unwrap();
        let again =
            tokio::time::timeout(LIVENESS_TIMEOUT + Duration::from_secs(4), connections.recv()).await;
        assert!(again.is_err(), "a link still delivering data was replaced");
        let response = proxied_get(fixture.port, &fixture.cookie).await.unwrap();
        assert!(response.ends_with("conn-1"), "{response}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_store_write_waiting_for_its_body_does_not_hold_reads() {
        let (fixture, mut connections) = link_fixture(vec![FakeHostAnswer::Accept]).await;
        connections.recv().await.unwrap();
        let (port, cookie) = (fixture.port, fixture.cookie.clone());
        let head = |method: &str, extra: &str| {
            format!(
                "{method} {CLIENT_CONTEXT_STORAGE_PREFIX}draft.v1 HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nCookie: {cookie}\r\n{extra}\r\n"
            )
        };
        // The body of this PUT never arrives.
        let mut stuck = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stuck
            .write_all(head("PUT", "Content-Length: 100\r\n").as_bytes())
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;

        let mut reader = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        reader.write_all(head("GET", "").as_bytes()).await.unwrap();
        let mut response = String::new();
        tokio::time::timeout(Duration::from_secs(2), reader.read_to_string(&mut response))
            .await
            .expect("a read waited behind a store write that had no body yet")
            .unwrap();
        assert!(response.starts_with("HTTP/1.1 404"), "{response}");
        drop(stuck);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn revocation_seen_on_reconnect_ends_the_session() {
        let (fixture, mut connections) =
            link_fixture(vec![FakeHostAnswer::Accept, FakeHostAnswer::Revoked]).await;
        let first = connections.recv().await.unwrap();
        first.close(0u32.into(), b"gone");
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let status = dispatch(
                fixture.state.clone(),
                "status",
                json!({ "connectionId": fixture.host_id }),
            )
            .await
            .unwrap();
            if status["state"] == "revoked" {
                break;
            }
            assert!(Instant::now() < deadline, "session never ended: {status}");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(fixture.state.lock().await.sessions.is_empty());
        assert!(proxied_get(fixture.port, &fixture.cookie).await.is_err()
            || proxied_get(fixture.port, &fixture.cookie).await.unwrap().is_empty());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_revocation_that_outruns_its_message_still_ends_the_session() {
        let (fixture, mut connections) =
            link_fixture(vec![FakeHostAnswer::Accept, FakeHostAnswer::RevokedAbruptly]).await;
        let first = connections.recv().await.unwrap();
        first.close(0u32.into(), b"gone");
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let status = dispatch(
                fixture.state.clone(),
                "status",
                json!({ "connectionId": fixture.host_id }),
            )
            .await
            .unwrap();
            if status["state"] == "revoked" {
                break;
            }
            assert!(Instant::now() < deadline, "kept reconnecting: {status}");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(fixture.state.lock().await.sessions.is_empty());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn disconnect_stops_reconnecting() {
        let (fixture, mut connections) = link_fixture(vec![FakeHostAnswer::Accept]).await;
        connections.recv().await.unwrap();
        dispatch(
            fixture.state.clone(),
            "disconnect",
            json!({ "connectionId": fixture.host_id }),
        )
        .await
        .unwrap();
        // No second connection may arrive at the host after an explicit disconnect.
        let again = tokio::time::timeout(Duration::from_secs(2), connections.recv()).await;
        assert!(matches!(again, Err(_) | Ok(None)), "client reconnected after disconnect");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_dead_loopback_origin_reports_disconnected() {
        let (fixture, mut connections) = link_fixture(vec![FakeHostAnswer::Accept]).await;
        connections.recv().await.unwrap();
        fixture.state.lock().await.sessions[&fixture.host_id]
            .proxy
            .listener
            .close();
        // The native shells reconnect (new origin) on `disconnected`; a stale
        // `connected` would leave the page on a port nobody serves.
        let status = dispatch(
            fixture.state.clone(),
            "status",
            json!({ "connectionId": fixture.host_id }),
        )
        .await
        .unwrap();
        assert_eq!(status["state"], "disconnected");
    }

    /// Simulates iOS reclaiming the suspended app's listening socket: the
    /// accept loop loses its socket without ever seeing an error.
    async fn reclaim_listener(fixture: &LinkFixture) {
        let control = fixture.state.lock().await.sessions[&fixture.host_id]
            .proxy
            .control
            .clone();
        control.defunct.notify_one();
        let deadline = Instant::now() + Duration::from_secs(5);
        while TcpStream::connect(("127.0.0.1", fixture.port)).await.is_ok() {
            assert!(Instant::now() < deadline, "listener was never released");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_reclaimed_listener_is_rebound_on_its_origin_before_reporting_connected() {
        let (fixture, mut connections) = link_fixture(vec![FakeHostAnswer::Accept]).await;
        connections.recv().await.unwrap();
        reclaim_listener(&fixture).await;
        assert!(!fixture.state.lock().await.sessions[&fixture.host_id]
            .proxy
            .listener
            .is_closed());

        let status = dispatch(
            fixture.state.clone(),
            "status",
            json!({ "connectionId": fixture.host_id }),
        )
        .await
        .unwrap();
        assert_eq!(status["state"], "connected");
        assert_eq!(status["origin"], format!("http://127.0.0.1:{}", fixture.port));
        // The page's origin and cookie keep working: nothing needs a reload.
        let response = proxied_get(fixture.port, &fixture.cookie).await.unwrap();
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_reclaimed_listener_whose_port_is_taken_reports_disconnected() {
        let (fixture, mut connections) = link_fixture(vec![FakeHostAnswer::Accept]).await;
        connections.recv().await.unwrap();
        reclaim_listener(&fixture).await;
        // Another local listener now owns the port. It completes TCP
        // handshakes, so a plain connect probe would call the origin alive.
        let squatter = tokio::net::TcpListener::bind(("127.0.0.1", fixture.port))
            .await
            .unwrap();

        let status = dispatch(
            fixture.state.clone(),
            "status",
            json!({ "connectionId": fixture.host_id }),
        )
        .await
        .unwrap();
        assert_eq!(status["state"], "disconnected");
        assert!(fixture.state.lock().await.sessions[&fixture.host_id]
            .proxy
            .listener
            .is_closed());
        drop(squatter);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_healthy_origin_answers_the_liveness_probe() {
        let (fixture, mut connections) = link_fixture(vec![FakeHostAnswer::Accept]).await;
        connections.recv().await.unwrap();
        let probe = fixture.state.lock().await.sessions[&fixture.host_id].proxy.probe();
        for _ in 0..3 {
            assert!(loopback_answers(&probe).await);
        }
        assert!(ensure_loopback(&probe).await);
        let response = proxied_get(fixture.port, &fixture.cookie).await.unwrap();
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_launch_connect_serves_its_origin_before_the_link_is_up() {
        let dir = tempdir().unwrap();
        let host_identity = identity::load_or_create(dir.path().join("host")).unwrap();
        let device_identity = identity::load_or_create(dir.path().join("device")).unwrap();
        let host = bind_link_endpoint(host_identity.secret_key(), TransportPolicy::AirGapped)
            .await
            .unwrap();
        let device = bind_link_endpoint(device_identity.secret_key(), TransportPolicy::AirGapped)
            .await
            .unwrap();
        let host_id = host.id().to_string();
        let state = Arc::new(Mutex::new(new_state(dir.path().to_path_buf(), None)));
        let launch = new_launch(1_700_000_000_000);
        // Nothing to hand out before the launch connect ran.
        assert_eq!(
            open_prestarted(state.clone(), json!({ "connectionId": host_id })).await.err(),
            Some(LinkError::TransportUnavailable.code())
        );
        // The host is bound but accepts nothing yet: the link cannot come up.
        open_before_link(
            state.clone(),
            OriginFirst {
                id: host_id.clone(),
                route: HostRoute::new(&device, TransportPolicy::AirGapped, host.addr()),
                endpoint: device,
                launch: launch.clone(),
                web_dist: None,
                data_dir: dir.path().to_path_buf(),
                metadata_lock: Arc::new(Mutex::new(())),
                preferred_port: None,
                host_label: "Desk".into(),
            },
        )
        .await
        .unwrap();
        assert!(launch_marked(&launch, "proxyBoundAt"));
        assert!(!launch_marked(&launch, "helloAt"));

        // The page's address is there at once, and the origin is served.
        let opened = open_prestarted(state.clone(), json!({ "connectionId": host_id }))
            .await
            .unwrap();
        let port = state.lock().await.sessions[&host_id].proxy.listener.port;
        assert_eq!(opened["origin"], format!("http://127.0.0.1:{port}"));
        assert!(opened["bootstrapUrl"].as_str().unwrap().starts_with(&format!("http://127.0.0.1:{port}/")));
        assert!(launch_marked(&launch, "openAskedAt"));
        let probe = state.lock().await.sessions[&host_id].proxy.probe();
        assert!(loopback_answers(&probe).await);
        // The shells read it as a session whose link is on its way.
        let status = dispatch(state.clone(), "status", json!({ "connectionId": host_id }))
            .await
            .unwrap();
        assert_eq!(status["state"], "connected");
        assert_eq!(status["reconnecting"], true);

        // A `connect` still means "the server answered": it waits for the link.
        let asking = tokio::spawn(connect_existing(
            state.clone(),
            json!({ "connectionId": host_id }),
            ExistingConnectionMode::Active,
        ));
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!asking.is_finished());

        let mut connections = spawn_fake_host(host, vec![FakeHostAnswer::Accept]);
        connections.recv().await.unwrap();
        let connected = asking.await.unwrap().unwrap();
        assert_eq!(connected["origin"], opened["origin"]);
        assert!(launch_marked(&launch, "helloAt"));
        let link = state.lock().await.sessions[&host_id].link.subscribe();
        current_link(link, Duration::from_secs(5)).await.unwrap();
        let status = dispatch(state.clone(), "status", json!({ "connectionId": host_id }))
            .await
            .unwrap();
        assert_eq!(status["reconnecting"], false);
    }

    #[tokio::test]
    async fn a_return_to_the_foreground_ends_a_reconnect_wait() {
        let probe = Notify::new();
        // Nothing announced: the wait runs its course.
        assert_eq!(returned_during(&probe, async { 7 }).await, Some(7));
        // A status read while the loop sleeps out its backoff ends the sleep.
        probe.notify_one();
        let started = tokio::time::Instant::now();
        assert_eq!(
            returned_during(&probe, tokio::time::sleep(reconnect_backoff(RECONNECT_BACKOFF_MS.len()))).await,
            None
        );
        assert!(started.elapsed() < Duration::from_secs(1));
        // The announcement is spent: the next wait is not cut short by it.
        assert_eq!(returned_during(&probe, async { 9 }).await, Some(9));
    }

    #[test]
    fn reconnect_backoff_is_immediate_then_bounded() {
        assert_eq!(reconnect_backoff(0), Duration::ZERO);
        assert!(reconnect_backoff(1) < reconnect_backoff(3));
        assert_eq!(reconnect_backoff(50), reconnect_backoff(RECONNECT_BACKOFF_MS.len() - 1));
        assert_eq!(
            classify_reconnect_rejection("device-revoked"),
            ReconnectFailure::Rejected { revoked: true }
        );
        assert_eq!(
            classify_reconnect_rejection("pairing-invalid"),
            ReconnectFailure::Rejected { revoked: false }
        );
    }
}

#[cfg(test)]
mod confirmation_deadline_tests {
    use super::*;
    use polyth_link_core::timefmt::{now_unix_ms, unix_ms_to_rfc3339};

    fn expiring_in(seconds: i64) -> String {
        unix_ms_to_rfc3339((now_unix_ms() as i64 + seconds * 1_000) as u64).unwrap()
    }

    #[test]
    fn a_link_about_to_expire_ends_the_wait_with_it() {
        let started = Instant::now();
        let deadline = confirmation_deadline(&expiring_in(30), started);
        let wait = deadline.saturating_duration_since(started);
        // The link's 30 s plus the grace for a commit already on its way.
        assert!(wait <= Duration::from_secs(36), "{wait:?}");
        assert!(wait >= Duration::from_secs(33), "{wait:?}");
    }

    #[test]
    fn a_long_lived_invitation_still_waits_only_the_window() {
        let started = Instant::now();
        let deadline = confirmation_deadline(&expiring_in(7 * 24 * 3600), started);
        assert_eq!(deadline, started + CONFIRMATION_WINDOW);
    }

    #[test]
    fn an_expired_or_unreadable_link_ends_at_once_or_at_the_window() {
        let started = Instant::now();
        let expired = confirmation_deadline(&expiring_in(-60), started);
        assert!(expired.saturating_duration_since(started) <= EXPIRY_GRACE + Duration::from_secs(1));
        assert_eq!(confirmation_deadline("not a time", started), started + CONFIRMATION_WINDOW);
    }
}

#[cfg(test)]
mod launch_cache_tests {
    use super::*;
    use tempfile::tempdir;

    fn policy(name: &str, asked: Option<&str>, bundled: Option<&str>) -> StaticCache {
        static_cache_policy(Path::new(name), asked, bundled)
    }

    #[test]
    fn hashed_names_are_immutable_without_a_build() {
        assert_eq!(policy("/d/chunk-ABCDEF12.js", None, None), StaticCache::Immutable);
        assert_eq!(policy("/d/app-ABCDEF123456.css.map", None, None), StaticCache::Immutable);
        assert_eq!(policy("/d/chunk-abcdef12.js", None, None), StaticCache::Revalidate);
        assert_eq!(policy("/d/chunk-ABCDEF1.js", None, None), StaticCache::Revalidate);
        assert_eq!(policy("/d/chunk-ABCDEF12", None, None), StaticCache::Revalidate);
        assert_eq!(policy("/d/chunk-ABCDEF12.a.b.c", None, None), StaticCache::Revalidate);
    }

    #[test]
    fn a_matching_build_makes_unhashed_files_immutable_but_not_the_markers() {
        assert_eq!(policy("/d/main.js", Some("b1"), Some("b1")), StaticCache::Immutable);
        assert_eq!(policy("/d/pkg/logo.png", Some("b1"), Some("b1")), StaticCache::Immutable);
        for marker in ["index.html", "build-id.json", "packages-manifest.json"] {
            assert_eq!(
                policy(&format!("/d/{marker}"), Some("b1"), Some("b1")),
                StaticCache::NoStore
            );
        }
    }

    #[test]
    fn a_stale_or_unknown_build_keeps_the_fresh_policy() {
        assert_eq!(policy("/d/main.js", Some("old"), Some("b1")), StaticCache::NoStore);
        assert_eq!(policy("/d/main.js", Some("b1"), None), StaticCache::NoStore);
        assert_eq!(policy("/d/main.js", None, Some("b1")), StaticCache::NoStore);
        assert_eq!(policy("/d/main.css", None, None), StaticCache::NoStore);
        assert_eq!(policy("/d/logo.png", Some("old"), Some("b1")), StaticCache::Revalidate);
        assert_eq!(policy("/d/logo.png", None, None), StaticCache::Revalidate);
    }

    #[test]
    fn the_etag_is_the_servers_weak_validator() {
        let modified = std::time::UNIX_EPOCH + Duration::from_millis(36 * 36);
        assert_eq!(static_etag(35, modified).as_deref(), Some("W/\"z-100\""));
        assert_eq!(query_param("a=1&b=xyz", "b").as_deref(), Some("xyz"));
        assert_eq!(query_param("a=1", "b"), None);
    }

    async fn raw_get(port: u16, head: &str) -> Vec<u8> {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let request = format!("GET {head}\r\nConnection: close\r\n\r\n").replace(
            "HOST",
            &format!("127.0.0.1:{port}"),
        );
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut response = Vec::new();
        stream.read_to_end(&mut response).await.unwrap();
        response
    }

    async fn bare_proxy(
        dir: &Path,
        web_dist: Option<PathBuf>,
        launch: LaunchPhases,
    ) -> ProxyHandle {
        let (_tx, link) = watch::channel(None);
        start_proxy(link, web_dist, dir.to_path_buf(), "conn-a".into(), None, launch)
            .await
            .unwrap()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_unchanged_file_revalidates_with_a_304_and_hashed_files_are_immutable() {
        let dir = tempdir().unwrap();
        let web = dir.path().join("web");
        std::fs::create_dir(&web).unwrap();
        std::fs::write(web.join("logo.png"), b"png-bytes").unwrap();
        std::fs::write(web.join("chunk-ABCDEF12.js"), b"x").unwrap();
        std::fs::write(web.join("build-id.json"), "{\"build\":\"b1\"}\n").unwrap();
        let proxy = bare_proxy(dir.path(), Some(web), new_launch(1)).await;
        let port = proxy.listener.port;

        let first = String::from_utf8(raw_get(port, "/logo.png HTTP/1.1\r\nHost: HOST").await).unwrap();
        assert!(first.starts_with("HTTP/1.1 200"), "{first}");
        assert!(first.contains("Cache-Control: no-cache\r\n"), "{first}");
        let etag = first
            .lines()
            .find_map(|line| line.strip_prefix("ETag: "))
            .expect("etag")
            .to_string();
        assert!(first.ends_with("png-bytes"));

        let second = String::from_utf8(
            raw_get(
                port,
                &format!("/logo.png HTTP/1.1\r\nHost: HOST\r\nIf-None-Match: {etag}"),
            )
            .await,
        )
        .unwrap();
        assert!(second.starts_with("HTTP/1.1 304"), "{second}");
        assert!(second.contains("Cache-Control: no-cache\r\n"));
        assert!(second.contains(&format!("ETag: {etag}\r\n")));
        assert!(!second.contains("png-bytes"));

        let hashed = String::from_utf8(raw_get(port, "/chunk-ABCDEF12.js HTTP/1.1\r\nHost: HOST").await).unwrap();
        assert!(hashed.contains("Cache-Control: public, max-age=31536000, immutable\r\n"), "{hashed}");
        let current = String::from_utf8(raw_get(port, "/logo.png?b=b1 HTTP/1.1\r\nHost: HOST").await).unwrap();
        assert!(current.contains("immutable"), "{current}");
        let stale = String::from_utf8(raw_get(port, "/logo.png?b=old HTTP/1.1\r\nHost: HOST").await).unwrap();
        assert!(stale.contains("Cache-Control: no-cache\r\n"), "{stale}");
        let marker = String::from_utf8(raw_get(port, "/build-id.json?b=b1 HTTP/1.1\r\nHost: HOST").await).unwrap();
        assert!(marker.contains("Cache-Control: no-store\r\n"), "{marker}");
        proxy.listener.close();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn client_context_reports_the_launch_phases() {
        let dir = tempdir().unwrap();
        let launch = new_launch(1_700_000_000_123);
        mark_launch_value(&launch, "helloAt", json!(1_700_000_000_456u64));
        let proxy = bare_proxy(dir.path(), None, launch).await;
        let port = proxy.listener.port;
        let cookie = format!(
            "{}={}",
            polyth_link_core::local_proxy::proxy_session_cookie(port),
            proxy.boot.lock().await.session_hex()
        );
        let response = String::from_utf8(
            raw_get(
                port,
                &format!("/__polyth/client-context HTTP/1.1\r\nHost: HOST\r\nCookie: {cookie}"),
            )
            .await,
        )
        .unwrap();
        let body: Value = serde_json::from_str(response.split("\r\n\r\n").nth(1).unwrap()).unwrap();
        assert_eq!(body["protocolVersion"], 1);
        assert_eq!(body["launch"]["runtimeStartedAt"], 1_700_000_000_123u64);
        assert_eq!(body["launch"]["helloAt"], 1_700_000_000_456u64);
        assert_eq!(body["launch"]["portReused"], false);
        assert!(body["launch"].get("connectStartedAt").is_none());
        proxy.listener.close();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_remembered_port_is_reused_for_the_same_connection() {
        let dir = tempdir().unwrap();
        let (first, owned, wanted) = bind_connection_loopback(dir.path(), "a", None).await.unwrap();
        assert_eq!(wanted, None);
        let port = owned.port;
        assert_eq!(read_loopback_port(&loopback_port_path(dir.path(), "a")), Some(port));
        drop(first);
        let (_second, again, wanted) = bind_connection_loopback(dir.path(), "a", None).await.unwrap();
        assert_eq!((again.port, wanted), (port, Some(port)));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn another_connections_port_is_never_handed_out() {
        let dir = tempdir().unwrap();
        let (held, owned, _) = bind_connection_loopback(dir.path(), "a", None).await.unwrap();
        let port = owned.port;
        drop(held);
        // `b` has nothing remembered, so it binds a fresh port, never `a`'s.
        for _ in 0..16 {
            let (_listener, other, _) = bind_connection_loopback(dir.path(), "b", None).await.unwrap();
            assert_ne!(other.port, port);
            let _ = std::fs::remove_file(loopback_port_path(dir.path(), "b"));
        }
        assert_eq!(foreign_loopback_ports(dir.path(), "c"), HashSet::from([port]));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_explicit_port_leaves_the_memory_untouched() {
        let dir = tempdir().unwrap();
        let (probe, owned) = polyth_link_core::local_proxy::bind_owned_loopback().await.unwrap();
        let free = owned.port;
        drop(probe);
        let (_listener, bound, wanted) =
            bind_connection_loopback(dir.path(), "a", Some(free)).await.unwrap();
        assert_eq!((bound.port, wanted), (free, Some(free)));
        assert!(!loopback_port_path(dir.path(), "a").exists());
        write_loopback_port(&loopback_port_path(dir.path(), "a"), 4242).unwrap();
        // `free` is held now, so this explicit bind falls back as before.
        let (_other, _bound, _) =
            bind_connection_loopback(dir.path(), "a", Some(free)).await.unwrap();
        assert_eq!(read_loopback_port(&loopback_port_path(dir.path(), "a")), Some(4242));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_taken_remembered_port_keeps_the_memory() {
        let dir = tempdir().unwrap();
        let (taken, owned) = polyth_link_core::local_proxy::bind_owned_loopback().await.unwrap();
        write_loopback_port(&loopback_port_path(dir.path(), "a"), owned.port).unwrap();
        let (_listener, fallback, wanted) = bind_connection_loopback(dir.path(), "a", None).await.unwrap();
        assert_eq!(wanted, Some(owned.port));
        assert_ne!(fallback.port, owned.port);
        assert_eq!(read_loopback_port(&loopback_port_path(dir.path(), "a")), Some(owned.port));
        drop(taken);
    }
}

#[cfg(test)]
mod dial_tests {
    use super::*;

    fn host_id() -> iroh::EndpointId {
        iroh::SecretKey::from_bytes(&[7u8; 32]).public()
    }

    #[test]
    fn a_dial_starts_with_the_relay_when_it_has_one_and_direct_addresses() {
        let relay: iroh::RelayUrl = "https://relay.example./".parse().unwrap();
        let bare = iroh::EndpointAddr::new(host_id());
        let relayed = bare.clone().with_relay_url(relay.clone());
        let direct = bare.clone().with_ip_addr("10.0.0.7:4433".parse().unwrap());
        let both = relayed
            .clone()
            .with_ip_addr("10.0.0.7:4433".parse().unwrap())
            .with_ip_addr("192.168.1.200:4433".parse().unwrap());
        // Nothing to hold back: no direct address, or no relay to go through
        // (a connection that never leaves the local network).
        assert!(relay_first_addr(&bare).is_none());
        assert!(relay_first_addr(&relayed).is_none());
        assert!(relay_first_addr(&direct).is_none());
        let first = relay_first_addr(&both).unwrap();
        assert_eq!(first.id, host_id());
        assert_eq!(first.relay_urls().collect::<Vec<_>>(), vec![&relay]);
        assert_eq!(first.ip_addrs().count(), 0);
    }

    /// Runs one attempt whose nth dial settles as `dials[n]` says; the outcome,
    /// when it came, and when each dial started.
    async fn raced(
        dials: &[(u64, Result<&'static str, ReconnectFailure>)],
    ) -> (Result<&'static str, ReconnectFailure>, u128, Vec<u128>) {
        raced_from(&DIAL_STARTS, dials).await
    }

    async fn raced_from(
        starts: &[Duration],
        dials: &[(u64, Result<&'static str, ReconnectFailure>)],
    ) -> (Result<&'static str, ReconnectFailure>, u128, Vec<u128>) {
        let asked = tokio::time::Instant::now();
        let mut started = Vec::new();
        let mut planned = dials.iter().cloned();
        let outcome = race(starts, || {
            started.push(asked.elapsed().as_millis());
            let (after_ms, outcome) = planned.next().expect("one dial too many");
            async move {
                tokio::time::sleep(Duration::from_millis(after_ms)).await;
                outcome
            }
        })
        .await;
        (outcome, asked.elapsed().as_millis(), started)
    }

    #[tokio::test(start_paused = true)]
    async fn a_dial_that_gets_nowhere_is_joined_by_fresh_ones() {
        const STUCK: (u64, Result<&str, ReconnectFailure>) =
            (60_000, Err(ReconnectFailure::Transient));
        // An answer in time: nothing else is dialed.
        assert_eq!(raced(&[(300, Ok("first"))]).await, (Ok("first"), 300, vec![0]));
        // Stuck: a fresh dial a second later answers for it.
        assert_eq!(raced(&[STUCK, (200, Ok("fresh"))]).await, (Ok("fresh"), 1_200, vec![0, 1_000]));
        // Still no network then: the next one, at its own mark.
        assert_eq!(
            raced(&[STUCK, STUCK, (200, Ok("third"))]).await,
            (Ok("third"), 3_200, vec![0, 1_000, 3_000])
        );
        // Slow is not stuck: the first keeps running and may still win.
        assert_eq!(
            raced(&[(1_400, Ok("slow")), (900, Ok("fresh"))]).await,
            (Ok("slow"), 1_400, vec![0, 1_000])
        );
    }

    #[tokio::test(start_paused = true)]
    async fn the_endpoint_of_a_lost_link_gets_a_moment_to_itself() {
        // It still has its way to the relay, which takes up to 0.2 s: a fresh
        // endpoint would only take the relay's answers away from it.
        assert_eq!(raced_from(&LOST_LINK_STARTS, &[(190, Ok("old"))]).await, (Ok("old"), 190, vec![0]));
        // It lost that way: the fresh one is not a second behind.
        assert_eq!(
            raced_from(&LOST_LINK_STARTS, &[(60_000, Ok("old")), (350, Ok("fresh"))]).await,
            (Ok("fresh"), 550, vec![0, 200])
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_dial_is_followed_at_once_and_a_refusal_ends_the_attempt() {
        const FAILED: Result<&str, ReconnectFailure> = Err(ReconnectFailure::Transient);
        assert_eq!(
            raced(&[(50, FAILED), (200, Ok("fresh"))]).await,
            (Ok("fresh"), 250, vec![0, 50])
        );
        // Every dial failed: the backoff between attempts takes over.
        assert_eq!(
            raced(&[(50, FAILED), (50, FAILED), (50, FAILED), (50, FAILED)]).await,
            (FAILED, 200, vec![0, 50, 100, 150])
        );
        // The host answered, with a no: asking again changes nothing.
        assert_eq!(
            raced(&[(50, Err(ReconnectFailure::Rejected { revoked: true }))]).await,
            (Err(ReconnectFailure::Rejected { revoked: true }), 50, vec![0])
        );
    }

    #[test]
    fn a_route_takes_the_relays_the_host_names_and_keeps_its_direct_addresses() {
        let url = |name: &str| -> iroh::RelayUrl { format!("https://{name}.example/").parse().unwrap() };
        let direct = "192.168.1.200:4433".parse().unwrap();
        let mut route = HostRoute {
            host_id: host_id().to_string(),
            addr: iroh::EndpointAddr::new(host_id()).with_relay_url(url("old")).with_ip_addr(direct),
            policy: TransportPolicy::DirectPreferred,
            identity: iroh::SecretKey::from_bytes(&[9u8; 32]),
        };
        assert!(!route.use_relays(&[url("old")]), "nothing new");
        assert!(route.use_relays(&[url("near"), url("home")]));
        assert_eq!(route.addr.relay_urls().count(), 2);
        assert!(!route.addr.relay_urls().any(|relay| *relay == url("old")));
        assert_eq!(route.addr.ip_addrs().collect::<Vec<_>>(), vec![&direct]);
        assert!(!route.use_relays(&[url("home"), url("near")]), "the order says nothing");
    }

    async fn answer(after_ms: u64, outcome: Result<&'static str, &'static str>) -> Result<&'static str, &'static str> {
        tokio::time::sleep(Duration::from_millis(after_ms)).await;
        outcome
    }

    #[tokio::test(start_paused = true)]
    async fn the_second_dial_joins_only_a_first_that_is_slow_or_failed() {
        let after = Duration::from_millis(600);
        let started = std::cell::Cell::new(None);
        let second = |after_ms, outcome| {
            let started = &started;
            let asked = tokio::time::Instant::now();
            move || {
                started.set(Some(asked.elapsed()));
                answer(after_ms, outcome)
            }
        };

        // An answer in time: the second is never started.
        let asked = tokio::time::Instant::now();
        assert_eq!(first_then_both(answer(200, Ok("relay")), second(0, Ok("direct")), after).await, Ok("relay"));
        assert_eq!((asked.elapsed(), started.take()), (Duration::from_millis(200), None));

        // A slow first: the second starts at the mark and the earlier answer wins.
        let asked = tokio::time::Instant::now();
        assert_eq!(first_then_both(answer(5_000, Ok("relay")), second(50, Ok("direct")), after).await, Ok("direct"));
        assert_eq!((asked.elapsed(), started.take()), (Duration::from_millis(650), Some(after)));
        let asked = tokio::time::Instant::now();
        assert_eq!(first_then_both(answer(700, Ok("relay")), second(5_000, Ok("direct")), after).await, Ok("relay"));
        assert_eq!((asked.elapsed(), started.take()), (Duration::from_millis(700), Some(after)));

        // A first that fails at once does not wait for the mark.
        let asked = tokio::time::Instant::now();
        assert_eq!(first_then_both(answer(10, Err("no relay")), second(40, Ok("direct")), after).await, Ok("direct"));
        assert_eq!((asked.elapsed(), started.take()), (Duration::from_millis(50), Some(Duration::from_millis(10))));

        // One failing late leaves the other to finish.
        assert_eq!(first_then_both(answer(900, Err("no relay")), second(1_000, Ok("direct")), after).await, Ok("direct"));
        assert_eq!(first_then_both(answer(2_000, Ok("relay")), second(100, Err("no route")), after).await, Ok("relay"));
        // Both fail: the error of the one that failed last.
        assert_eq!(first_then_both(answer(2_000, Err("no relay")), second(100, Err("no route")), after).await, Err("no relay"));
        assert_eq!(first_then_both(answer(10, Err("no relay")), second(100, Err("no route")), after).await, Err("no route"));
    }
}
