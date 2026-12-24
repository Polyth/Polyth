use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use iroh::Endpoint;
use polyth_link_core::identity::{self, HostIdentity};
use polyth_link_core::pairing::HostPairing;
use polyth_link_core::protocol::DISABLE_0RTT;
use polyth_link_core::qr::{pack_qr_modules, ticket_qr_modules};
use polyth_link_core::ticket::POLYTH_LINK_ALPN;
use polyth_link_core::transport::TransportPolicy;
use polyth_link_core::wire::read_bounded_line;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncWriteExt, BufReader};
use tokio::sync::{broadcast, Mutex};

mod conn;
mod local_ipc;
mod near_relay;

#[derive(Deserialize)]
struct RpcRequest {
    id: u64,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Serialize)]
struct RpcResponse {
    id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<Value>,
}

#[derive(Clone)]
pub(crate) struct TrustedDevice {
    pub(crate) device_id: String,
    pub(crate) grants: Vec<String>,
    pub(crate) grant_revision: u32,
    pub(crate) revoked: bool,
}

pub(crate) struct LiveConnection {
    pub(crate) connection_id: String,
    pub(crate) device_id: String,
    pub(crate) endpoint_id: String,
    pub(crate) transport: &'static str,
    pub(crate) connection: iroh::endpoint::Connection,
}

pub(crate) struct HostState {
    pub(crate) identity: HostIdentity,
    pub(crate) pairing: HostPairing,
    pub(crate) policy: TransportPolicy,
    pub(crate) policy_path: PathBuf,
    pub(crate) endpoint: Option<Endpoint>,
    pub(crate) near_relay: near_relay::NearRelay,
    pub(crate) trust: HashMap<String, TrustedDevice>,
    pub(crate) connections: HashMap<String, LiveConnection>,
    pub(crate) ingress_socket: Option<PathBuf>,
    pub(crate) ingress_secret: Option<String>,
    /// The server name the owner chose (`host.set_label`), sent to paired
    /// devices when they connect. Pairing tickets carry their own label.
    pub(crate) label: Option<String>,
    pub(crate) events: broadcast::Sender<Value>,
}

impl HostState {
    /// Makes `endpoint` the one devices reach this host by, and returns the one
    /// it replaces.
    fn use_endpoint(&mut self, endpoint: Endpoint) -> Option<Endpoint> {
        self.near_relay = near_relay::hold(
            endpoint.clone(),
            polyth_link_core::net::public_relays(self.policy),
        );
        self.endpoint.replace(endpoint)
    }

    /// The relay a device should dial: the near one while it is held, else
    /// wherever the endpoint is at home.
    fn relay_to_dial(&self) -> Vec<String> {
        if !self.policy.allow_public_relays() {
            return Vec::new();
        }
        match self.near_relay.borrow().as_ref() {
            Some(relay) => vec![relay.to_string()],
            None => self
                .endpoint
                .as_ref()
                .map(polyth_link_core::net::current_relay_urls)
                .unwrap_or_default(),
        }
    }
}

#[cfg(test)]
impl HostState {
    /// A host that has just started, with its files under `dir`.
    pub(crate) fn for_test(dir: &Path) -> Arc<Mutex<Self>> {
        let (events, _) = broadcast::channel(8);
        Arc::new(Mutex::new(Self {
            identity: identity::load_or_create(dir.join("identity")).unwrap(),
            pairing: HostPairing::new(),
            policy: TransportPolicy::DirectPreferred,
            policy_path: dir.join("policy.json"),
            endpoint: None,
            near_relay: near_relay::none(),
            trust: HashMap::new(),
            connections: HashMap::new(),
            ingress_socket: None,
            ingress_secret: None,
            label: None,
            events,
        }))
    }
}

#[tokio::main]
async fn main() {
    let mut args = std::env::args().skip(1);
    let cmd = args.next().unwrap_or_else(|| "serve".into());
    match cmd.as_str() {
        "serve" => {
            let data_dir = args.next().unwrap_or_else(|| ".".into());
            let socket = args
                .next()
                .unwrap_or_else(|| "/tmp/polyth-link.sock".into());
            if let Err(error) = serve(PathBuf::from(data_dir), PathBuf::from(socket)).await {
                eprintln!("polyth-link-host: {error}");
                std::process::exit(1);
            }
        }
        other => {
            eprintln!("unknown command {other}");
            std::process::exit(2);
        }
    }
}

/// The host is owned by exactly one Node/desktop Polyth process. On Linux,
/// arm the kernel parent-death signal before touching the control socket so a
/// hard-killed owner cannot leave an orphan bound to a path a later process
/// will unlink and replace. Clean shutdown still uses the explicit RPC/close
/// path; this is only the crash boundary. Windows has no such signal; there
/// the host exits when its owner's stdin pipe closes (`local_ipc`).
#[cfg(target_os = "linux")]
fn arm_parent_death_signal() -> Result<(), String> {
    use std::os::raw::{c_int, c_ulong};

    unsafe extern "C" {
        fn prctl(option: c_int, ...) -> c_int;
        fn getppid() -> c_int;
    }

    const PR_SET_PDEATHSIG: c_int = 1;
    const SIGTERM: c_int = 15;

    let parent = unsafe { getppid() };
    if unsafe { prctl(PR_SET_PDEATHSIG, SIGTERM as c_ulong) } != 0 {
        return Err(format!(
            "parent-death signal could not be armed: {}",
            std::io::Error::last_os_error()
        ));
    }
    if unsafe { getppid() } != parent {
        return Err("Polyth Link host parent exited during startup".into());
    }
    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn arm_parent_death_signal() -> Result<(), String> {
    Ok(())
}

async fn serve(data_dir: PathBuf, socket: PathBuf) -> Result<(), String> {
    arm_parent_death_signal()?;
    local_ipc::exit_when_owner_closes_stdin();
    let identity_path = data_dir.join("tunnel").join("identity");
    let identity = identity::load_or_create(&identity_path).map_err(|e| e.to_string())?;
    let mut listener = local_ipc::ControlListener::bind(&socket).map_err(|e| e.to_string())?;
    let policy_path = data_dir.join("tunnel").join("policy.json");
    let policy = load_host_policy(&policy_path);
    save_host_policy(&policy_path, policy);
    let (events, _) = broadcast::channel(128);
    let state = Arc::new(Mutex::new(HostState {
        identity,
        pairing: HostPairing::new(),
        policy,
        policy_path,
        endpoint: None,
        near_relay: near_relay::none(),
        trust: HashMap::new(),
        connections: HashMap::new(),
        ingress_socket: None,
        ingress_secret: None,
        label: None,
        events,
    }));
    loop {
        let stream = listener.accept().await.map_err(|e| e.to_string())?;
        let state = state.clone();
        tokio::spawn(async move {
            let (reader, mut writer) = tokio::io::split(stream);
            let mut reader = BufReader::new(reader);
            let mut control_buf = Vec::new();
            let mut events = state.lock().await.events.subscribe();
            loop {
                tokio::select! {
                    line = read_bounded_line(&mut reader, &mut control_buf, polyth_link_core::limits::Limits::v1().control_message_bytes) => {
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

async fn handle_line(state: Arc<Mutex<HostState>>, line: &str) -> String {
    let request: RpcRequest = match serde_json::from_str(line) {
        Ok(request) => request,
        Err(_) => {
            return serde_json::to_string(&RpcResponse {
                id: 0,
                result: None,
                error: Some(json!({"code": "pairing-invalid"})),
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
    state: Arc<Mutex<HostState>>,
    method: &str,
    params: Value,
) -> Result<Value, &'static str> {
    match method {
        "identity.status" => {
            let state = state.lock().await;
            Ok(json!({
                "endpointId": state.identity.endpoint_id(),
                "fingerprint": state.identity.fingerprint(),
                "endpointBound": state.endpoint.is_some(),
                "activePolicy": state.policy.as_str(),
                "irohVersion": polyth_link_core::IROH_CRATE_VERSION,
            }))
        }
        "identity.rotate" => {
            rotate_identity_with(state, |secret, policy| {
                polyth_link_core::net::bind_link_endpoint(secret, policy)
            })
            .await
        }
        "trust.sync_begin" => {
            state.lock().await.trust.clear();
            Ok(json!({ "ok": true }))
        }
        "trust.sync_finish" => {
            let count = state.lock().await.trust.len();
            Ok(json!({ "ok": true, "count": count }))
        }
        "trust.sync" => {
            let mut state = state.lock().await;
            state.trust.clear();
            if let Some(devices) = params.get("devices").and_then(Value::as_array) {
                for device in devices {
                    let endpoint_id = device
                        .get("endpointId")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if endpoint_id.is_empty() {
                        continue;
                    }
                    state.trust.insert(
                        endpoint_id.to_string(),
                        TrustedDevice {
                            device_id: device
                                .get("deviceId")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string(),
                            grants: device
                                .get("grants")
                                .and_then(Value::as_array)
                                .map(|items| {
                                    items
                                        .iter()
                                        .filter_map(Value::as_str)
                                        .map(str::to_string)
                                        .collect()
                                })
                                .unwrap_or_default(),
                            grant_revision: device
                                .get("grantRevision")
                                .and_then(Value::as_u64)
                                .unwrap_or(0) as u32,
                            revoked: device
                                .get("revoked")
                                .and_then(Value::as_bool)
                                .unwrap_or(false),
                        },
                    );
                }
            }
            Ok(json!({ "ok": true, "count": state.trust.len() }))
        }
        "trust.upsert" => {
            let mut state = state.lock().await;
            let endpoint_id = params
                .get("endpointId")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or("pairing-invalid")?;
            let device_id = params
                .get("deviceId")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or("pairing-invalid")?;
            state.trust.insert(
                endpoint_id.to_string(),
                TrustedDevice {
                    device_id: device_id.to_string(),
                    grants: params
                        .get("grants")
                        .and_then(Value::as_array)
                        .map(|items| {
                            items
                                .iter()
                                .filter_map(Value::as_str)
                                .map(str::to_string)
                                .collect()
                        })
                        .unwrap_or_default(),
                    grant_revision: params
                        .get("grantRevision")
                        .and_then(Value::as_u64)
                        .unwrap_or(0) as u32,
                    revoked: params
                        .get("revoked")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                },
            );
            Ok(json!({ "ok": true }))
        }
        "trust.revoke" => {
            let mut state = state.lock().await;
            let device_id = params
                .get("deviceId")
                .and_then(Value::as_str)
                .ok_or("device-unknown")?;
            let mut found = false;
            for trusted in state.trust.values_mut() {
                if trusted.device_id == device_id {
                    trusted.revoked = true;
                    found = true;
                }
            }
            if !found {
                return Err("device-unknown");
            }
            conn::close_device_connections(&mut state, device_id).await;
            let _ = state.events.send(json!({
                "type": "tunnel/device-revoked",
                "deviceId": device_id,
            }));
            Ok(json!({ "ok": true }))
        }
        "trust.restore" => {
            let mut state = state.lock().await;
            let device_id = params
                .get("deviceId")
                .and_then(Value::as_str)
                .ok_or("device-unknown")?;
            let mut found = false;
            for trusted in state.trust.values_mut() {
                if trusted.device_id == device_id {
                    trusted.revoked = false;
                    found = true;
                }
            }
            if !found {
                return Err("device-unknown");
            }
            Ok(json!({ "ok": true }))
        }
        "trust.update_grants" => {
            let mut state = state.lock().await;
            let device_id = params
                .get("deviceId")
                .and_then(Value::as_str)
                .ok_or("device-unknown")?;
            let grants: Vec<String> = params
                .get("grants")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let revision = params
                .get("grantRevision")
                .and_then(Value::as_u64)
                .unwrap_or(0) as u32;
            let mut found = false;
            for trusted in state.trust.values_mut() {
                if trusted.device_id == device_id {
                    trusted.grants = grants.clone();
                    trusted.grant_revision = revision;
                    found = true;
                }
            }
            if !found {
                return Err("device-unknown");
            }
            let _ = state.events.send(json!({
                "type": "tunnel/grants-updated",
                "deviceId": device_id,
                "grantRevision": revision,
            }));
            Ok(json!({ "ok": true }))
        }
        "host.set_label" => {
            let label = params
                .get("label")
                .and_then(Value::as_str)
                .and_then(polyth_link_core::clean_label);
            state.lock().await.label = label.clone();
            Ok(json!({ "ok": true, "label": label }))
        }
        "ingress.configure" => {
            let mut state = state.lock().await;
            let socket = params
                .get("socket")
                .and_then(Value::as_str)
                .ok_or("pairing-invalid")?;
            let secret = params
                .get("secret")
                .and_then(Value::as_str)
                .ok_or("pairing-invalid")?;
            state.ingress_socket = Some(PathBuf::from(socket));
            state.ingress_secret = Some(secret.to_string());
            Ok(json!({ "ok": true }))
        }
        "pairing.create" => {
            let mut state = state.lock().await;
            let profile = params
                .get("profile")
                .and_then(Value::as_str)
                .unwrap_or("interact");
            let requested = params
                .get("mode")
                .and_then(Value::as_str)
                .unwrap_or("direct-preferred");
            if requested != "direct-preferred" {
                return Err("pairing-invalid");
            }
            let policy = "direct-preferred";
            let label = params
                .get("label")
                .and_then(Value::as_str)
                .and_then(polyth_link_core::clean_label)
                .or_else(|| state.label.clone());
            let grants: Vec<String> = params
                .get("grants")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let mut relays: Vec<String> = params
                .get("relayUrls")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            if relays.is_empty() {
                relays = state.relay_to_dial();
            }
            let direct = state
                .endpoint
                .as_ref()
                .map(polyth_link_core::net::advertised_direct_addresses);
            let host_endpoint = state.identity.endpoint_id();
            let invitation_kind = params
                .get("invitation")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let ttl_ms = params.get("ttlMs").and_then(Value::as_u64);
            let invitation = if invitation_kind {
                state.pairing.create_invitation(
                    &host_endpoint,
                    label.as_deref(),
                    profile,
                    grants,
                    relays,
                    direct,
                    policy,
                    Instant::now(),
                    ttl_ms,
                )
            } else {
                state.pairing.create(
                    &host_endpoint,
                    label.as_deref(),
                    profile,
                    grants,
                    relays,
                    direct,
                    policy,
                    Instant::now(),
                )
            }
            .map_err(|e| e.code())?;
            let numeric = if invitation.invitation {
                None
            } else {
                match conn::create_code(&host_endpoint, &invitation.pairing_id, Instant::now()) {
                    Ok(code) => Some(code),
                    Err(error) => {
                        let _ = state.pairing.cancel(&invitation.pairing_id);
                        return Err(error.code());
                    }
                }
            };
            let share_url = if invitation.invitation {
                match polyth_link_core::share_link(&invitation.ticket) {
                    Ok(url) => Some(url),
                    Err(error) => {
                        let _ = state.pairing.cancel(&invitation.pairing_id);
                        return Err(error.code());
                    }
                }
            } else {
                None
            };
            // The code shows the compact v2 link: about a third of the side
            // (41 modules instead of 125), so old and close-focusing cameras
            // read it. `ticket` and
            // `qrPayload` stay the v1 link, which older apps accept when it
            // is pasted; a ticket that cannot be packed shows the v1 link.
            let qr_link = polyth_link_core::compact_pairing_link(&invitation.ticket)
                .unwrap_or_else(|_| invitation.ticket.clone());
            let qr = ticket_qr_modules(&qr_link).unwrap_or_default();
            // A JSON boolean array costs ~5-6x the raw module count in bytes,
            // which can push an otherwise-legal QR past `control_message_bytes`
            // on the control socket. Pack it to one bit per module for the
            // control-socket hop only; the Node host unpacks it back to
            // `qrModules` before it reaches the HTTP/browser contract.
            let (qr_size, qr_bits) = pack_qr_modules(&qr);
            let _ = state
                .events
                .send(json!({"type":"tunnel/pairing-created","pairingId": invitation.pairing_id}));
            let mut response = json!({
                "pairing": {
                    "id": invitation.pairing_id,
                    "expiresAt": invitation.expires_at,
                    "safetyPhrase": null,
                    "state": "created",
                },
                "ticket": invitation.ticket,
                "qrPayload": invitation.ticket,
                "qrModulesPacked": { "size": qr_size, "bits": qr_bits },
                "numericCode": numeric.as_ref().map(|code| format!("{} {}", &code.code[..3], &code.code[3..])),
                "numericExpiresAt": numeric.as_ref().map(|code| code.expires_at.clone()),
            });
            // A live code's response stays byte-for-byte what it was; only an
            // invitation link adds its kind and its shareable form.
            if let Some(share_url) = share_url {
                response["invitation"] = json!(true);
                response["shareUrl"] = json!(share_url);
            }
            Ok(response)
        }
        "pairing.restore" => {
            let mut state = state.lock().await;
            let entries = params
                .get("invitations")
                .and_then(Value::as_array)
                .ok_or("pairing-invalid")?;
            if entries.len() > polyth_link_core::Limits::v1().active_long_invitations {
                return Err("request-too-large");
            }
            let host_endpoint = state.identity.endpoint_id();
            let mut restored = Vec::new();
            let mut rejected = Vec::new();
            for (index, entry) in entries.iter().enumerate() {
                let Some(ticket) = entry.get("ticket").and_then(Value::as_str) else {
                    rejected.push(json!({"index": index, "code": "pairing-invalid"}));
                    continue;
                };
                let grants: Vec<String> = entry
                    .get("grants")
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(Value::as_str)
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_default();
                let label = entry
                    .get("label")
                    .and_then(Value::as_str)
                    .and_then(polyth_link_core::clean_label);
                match state.pairing.restore(
                    ticket,
                    &host_endpoint,
                    grants,
                    label.as_deref(),
                    Instant::now(),
                ) {
                    Ok(pairing_id) => restored.push(pairing_id),
                    Err(error) => rejected.push(json!({"index": index, "code": error.code()})),
                }
            }
            Ok(json!({ "restored": restored, "rejected": rejected }))
        }
        "pairing.get" => {
            let mut state = state.lock().await;
            let id = params
                .get("id")
                .and_then(Value::as_str)
                .ok_or("pairing-invalid")?;
            state.pairing.expire(Instant::now());
            let invitation = state.pairing.get(id).ok_or("pairing-invalid")?;
            Ok(json!({
                "id": invitation.pairing_id,
                "state": invitation.state.as_str(),
                "issuedAt": invitation.issued_at,
                "expiresAt": invitation.expires_at,
                "endpointId": invitation.claimant,
                "deviceConfirmed": invitation.device_confirmed,
                "hostConfirmed": invitation.host_confirmed,
                "safetyPhrase": invitation.safety_phrase,
                "requestedGrants": invitation.grants,
                "invitation": invitation.invitation,
                "device": invitation.device_label.as_ref().map(|label| json!({
                    "label": label,
                    "platform": invitation.device_platform,
                    "appVersion": invitation.device_app_version,
                    "endpointFingerprint": invitation.claimant.as_deref().map(|id| format!("{}…{}", &id[..id.len().min(4)], &id[id.len().saturating_sub(4)..])).unwrap_or_default(),
                })),
            }))
        }
        "pairing.approve" => {
            let mut state = state.lock().await;
            let id = params
                .get("id")
                .and_then(Value::as_str)
                .ok_or("pairing-invalid")?;
            state
                .pairing
                .confirm_host(id, Instant::now())
                .map_err(|e| e.code())?;
            maybe_emit_committing(&state, id);
            Ok(json!({ "ok": true }))
        }
        "pairing.reject" => {
            let mut state = state.lock().await;
            let id = params
                .get("id")
                .and_then(Value::as_str)
                .ok_or("pairing-invalid")?;
            state.pairing.reject(id).map_err(|e| e.code())?;
            conn::cancel_code(id);
            let _ = state.events.send(
                json!({"type":"tunnel/pairing-finished","pairingId": id, "state":"rejected"}),
            );
            Ok(json!({ "ok": true }))
        }
        "pairing.cancel" => {
            let mut state = state.lock().await;
            let id = params
                .get("id")
                .and_then(Value::as_str)
                .ok_or("pairing-invalid")?;
            state.pairing.cancel(id).map_err(|e| e.code())?;
            conn::cancel_code(id);
            Ok(json!({ "ok": true }))
        }
        "pairing.finish" => {
            let mut state = state.lock().await;
            let id = params
                .get("id")
                .and_then(Value::as_str)
                .ok_or("pairing-invalid")?;
            state.pairing.mark_committed(id).map_err(|e| e.code())?;
            conn::cancel_code(id);
            let _ = state.events.send(
                json!({"type":"tunnel/pairing-finished","pairingId": id, "state":"committed"}),
            );
            Ok(json!({ "ok": true }))
        }
        "pairing.storage_failed" => {
            let mut state = state.lock().await;
            let id = params
                .get("id")
                .and_then(Value::as_str)
                .ok_or("pairing-invalid")?;
            let _ = state.pairing.mark_storage_failed(id);
            conn::cancel_code(id);
            Ok(json!({ "ok": true }))
        }
        "connection.close_device" => {
            let mut state = state.lock().await;
            let device_id = params
                .get("deviceId")
                .and_then(Value::as_str)
                .ok_or("device-unknown")?;
            conn::close_device_connections(&mut state, device_id).await;
            let _ = state.events.send(json!({
                "type": "tunnel/device-revoked",
                "deviceId": device_id,
            }));
            Ok(json!({ "ok": true }))
        }
        "connection.notify_grants" => {
            let state = state.lock().await;
            let device_id = params
                .get("deviceId")
                .and_then(Value::as_str)
                .ok_or("device-unknown")?;
            let revision = params
                .get("grantRevision")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let _ = state.events.send(json!({
                "type": "tunnel/grants-updated",
                "deviceId": device_id,
                "grantRevision": revision,
            }));
            Ok(json!({ "ok": true }))
        }
        "endpoint.set_policy" => {
            let requested = params
                .get("policy")
                .and_then(Value::as_str)
                .unwrap_or("direct-preferred");
            if requested != "direct-preferred" {
                return Err("pairing-invalid");
            }
            let shared = state.clone();
            let (secret, old_endpoint, live, policy_path) = {
                let mut guard = state.lock().await;
                let live: Vec<_> = std::mem::take(&mut guard.connections)
                    .into_values()
                    .collect();
                let old_endpoint = guard.endpoint.take();
                guard.policy = TransportPolicy::DirectPreferred;
                (
                    guard.identity.secret_key(),
                    old_endpoint,
                    live,
                    guard.policy_path.clone(),
                )
            };
            for connection in live {
                connection.connection.close(0u32.into(), b"policy");
            }
            if let Some(endpoint) = old_endpoint {
                endpoint.close().await;
            }
            let endpoint =
                polyth_link_core::net::bind_link_endpoint(secret, TransportPolicy::DirectPreferred)
                    .await
                    .map_err(|_| "transport-unavailable")?;
            let accept = endpoint.clone();
            {
                let mut guard = state.lock().await;
                guard.use_endpoint(endpoint);
            }
            save_host_policy(&policy_path, TransportPolicy::DirectPreferred);
            tokio::spawn(conn::accept_loop(shared, accept));
            Ok(json!({
                "ok": true,
                "activePolicy": "direct-preferred",
                "endpointBound": true,
            }))
        }
        "endpoint.start" => {
            let shared = state.clone();
            let guard = state.lock().await;
            if guard.endpoint.is_some() {
                return Ok(json!({ "ok": true, "zeroRttDisabled": DISABLE_0RTT }));
            }
            let secret = guard.identity.secret_key();
            let policy = guard.policy;
            drop(guard);
            let endpoint = polyth_link_core::net::bind_link_endpoint(secret, policy)
                .await
                .map_err(|_| "transport-unavailable")?;
            let accept = endpoint.clone();
            {
                let mut guard = state.lock().await;
                guard.use_endpoint(endpoint);
            }
            tokio::spawn(conn::accept_loop(shared, accept));
            Ok(json!({ "ok": true, "zeroRttDisabled": DISABLE_0RTT, "alpn": POLYTH_LINK_ALPN }))
        }
        "status" => {
            let state = state.lock().await;
            // Every relay the host answers on, the one devices dial in front.
            let mut relay_urls = state.relay_to_dial();
            for url in state
                .endpoint
                .iter()
                .flat_map(polyth_link_core::net::current_relay_urls)
            {
                if !relay_urls.contains(&url) {
                    relay_urls.push(url);
                }
            }
            let direct_addresses = state
                .endpoint
                .as_ref()
                .map(polyth_link_core::net::current_direct_addresses)
                .unwrap_or_default();
            Ok(json!({
                "fingerprint": state.identity.fingerprint(),
                "endpointId": state.identity.endpoint_id(),
                "mode": state.policy.as_str(),
                "activePolicy": state.policy.as_str(),
                "endpointBound": state.endpoint.is_some(),
                "irohVersion": polyth_link_core::IROH_CRATE_VERSION,
                "zeroRttDisabled": DISABLE_0RTT,
                "activeConnections": state.connections.len(),
                "relayUrls": relay_urls,
                "directAddresses": direct_addresses,
                "transports": state.connections.values().map(|live| live.transport).collect::<Vec<_>>(),
                "peers": state.connections.values().map(|live| {
                    format!("{}…{}", &live.endpoint_id[..live.endpoint_id.len().min(4)], &live.endpoint_id[live.endpoint_id.len().saturating_sub(4)..])
                }).collect::<Vec<_>>(),
            }))
        }
        _ => Err("pairing-invalid"),
    }
}

async fn rotate_identity_with<F, Fut>(
    state: Arc<Mutex<HostState>>,
    bind: F,
) -> Result<Value, &'static str>
where
    F: FnOnce(iroh::SecretKey, TransportPolicy) -> Fut,
    Fut: std::future::Future<Output = Result<Endpoint, polyth_link_core::LinkError>>,
{
    let shared = state.clone();
    let mut guard = state.lock().await;
    let staged =
        identity::stage_rotation(guard.identity.path()).map_err(|_| "host-identity-corrupt")?;
    let endpoint = match bind(staged.secret_key(), guard.policy).await {
        Ok(endpoint) => endpoint,
        Err(_) => {
            identity::discard_staged_rotation(&staged);
            return Err("transport-unavailable");
        }
    };
    if identity::promote_staged_rotation(&staged).is_err() {
        identity::discard_staged_rotation(&staged);
        endpoint.close().await;
        return Err("host-identity-corrupt");
    }

    let accept = endpoint.clone();
    let endpoint_id = staged.endpoint_id();
    let fingerprint = staged.fingerprint();
    let old_endpoint = guard.use_endpoint(endpoint);
    let live: Vec<_> = std::mem::take(&mut guard.connections)
        .into_values()
        .collect();
    guard.identity = staged;
    guard.pairing.invalidate_all();
    conn::invalidate_codes();
    for trusted in guard.trust.values_mut() {
        trusted.revoked = true;
    }
    let _ = guard
        .events
        .send(json!({"type": "tunnel/identity-rotated"}));
    drop(guard);

    for connection in live {
        connection.connection.close(0u32.into(), b"rotated");
    }
    if let Some(endpoint) = old_endpoint {
        endpoint.close().await;
    }
    tokio::spawn(conn::accept_loop(shared, accept));
    Ok(json!({
        "endpointId": endpoint_id,
        "fingerprint": fingerprint,
        "endpointBound": true,
    }))
}

pub(crate) fn maybe_emit_committing(state: &HostState, pairing_id: &str) {
    let Some(invitation) = state.pairing.get(pairing_id) else {
        return;
    };
    if invitation.state.as_str() == "committing" {
        let _ = state.events.send(json!({
            "type": "tunnel/pairing-committing",
            "pairingId": pairing_id,
            "endpointId": invitation.claimant,
            "label": invitation.device_label,
            "platform": invitation.device_platform,
            "grants": invitation.grants,
            "invitation": invitation.invitation,
        }));
    }
    let _ = state.events.send(json!({
        "type": "tunnel/pairing-updated",
        "pairingId": pairing_id,
        "state": invitation.state.as_str(),
    }));
}

fn load_host_policy(path: &Path) -> TransportPolicy {
    let Ok(text) = std::fs::read_to_string(path) else {
        return TransportPolicy::DirectPreferred;
    };
    let Ok(value) = serde_json::from_str::<Value>(&text) else {
        return TransportPolicy::DirectPreferred;
    };
    match value.get("policy").and_then(Value::as_str) {
        Some("direct-preferred") => TransportPolicy::DirectPreferred,
        Some("relay-only") | Some("air-gapped") => {
            eprintln!(
                "polyth-link-host: stored policy is not available in this build; using direct-preferred"
            );
            TransportPolicy::DirectPreferred
        }
        _ => TransportPolicy::DirectPreferred,
    }
}

fn save_host_policy(path: &Path, policy: TransportPolicy) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(
        path,
        serde_json::to_vec(&json!({ "policy": policy.as_str() })).unwrap_or_default(),
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use polyth_link_core::LinkError;
    use tempfile::tempdir;

    #[tokio::test]
    async fn identity_rotation_bind_failure_keeps_disk_and_live_identity_aligned() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("identity");
        let state = HostState::for_test(dir.path());
        let old_id = state.lock().await.identity.endpoint_id();

        let result = rotate_identity_with(state.clone(), |_, _| async {
            Err(LinkError::TransportUnavailable)
        })
        .await;
        assert_eq!(result.unwrap_err(), "transport-unavailable");
        assert_eq!(state.lock().await.identity.endpoint_id(), old_id);
        assert_eq!(
            identity::load_existing(&path).unwrap().endpoint_id(),
            old_id
        );
    }
}
