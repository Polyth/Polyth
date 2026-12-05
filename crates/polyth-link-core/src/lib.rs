//! Polyth Link v1 protocol core.
//!
//! Security-sensitive pairing, identity, ticket parsing, and stream framing
//! live here. Language bindings must stay thin and must never return private
//! key material to JavaScript.

pub mod diagnostics;
pub mod errors;
pub mod http_io;
pub mod identity;
pub mod limits;
pub mod local_proxy;
pub mod net;
pub mod numeric_pairing;
pub mod numeric_wire;
pub mod pairing;
pub mod protocol;
pub mod proxy;
pub mod qr;
pub mod ticket;
pub mod ticket_compact;
pub mod timefmt;
pub mod transport;
pub mod wire;
pub mod words;
pub mod ws_local;

pub use errors::{ErrorClass, LinkError};
pub use identity::{HostIdentity, IdentityError};
pub use limits::Limits;
pub use numeric_pairing::{
    normalize_code, NumericClientFinish, NumericClientLogin, NumericClientRequest, NumericPairing,
    NumericPairingCode, NumericPairingRedeemed, NumericServerChallenge,
};
pub use numeric_wire::{NumericWireMessage, POLYTH_NUMERIC_ALPN};
pub use pairing::{HostPairing, PairingEvent};
pub use ticket::{
    clean_label, decode_invite_secret, parse_pairing_ticket, share_link, PairingTicket,
    POLYTH_LINK_ALPN, SHARE_LINK_PREFIX,
};
pub use ticket_compact::{compact_pairing_link, pairing_id_for_secret};
pub use transport::TransportPolicy;

pub const PROTOCOL_VERSION: u16 = 1;
pub const IROH_CRATE_VERSION: &str = "1.1.0";
