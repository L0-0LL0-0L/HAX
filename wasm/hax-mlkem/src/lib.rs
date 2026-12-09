//! HAX bridge: exposes upstream libcrux-ml-kem 0.0.12 portable ML-KEM-768 to JS.
//! All randomness is supplied by the caller (Web Crypto) into the deterministic upstream APIs.
#![no_std]

use libcrux_ml_kem::mlkem768::{portable, MlKem768Ciphertext, MlKem768PrivateKey, MlKem768PublicKey};

pub const PK: usize = 1184;
pub const SK: usize = 2400;
pub const CT: usize = 1088;
pub const SS: usize = 32;

// Single scratch buffer shared with JS. Layout is chosen by JS per call.
static mut SCRATCH: [u8; 8192] = [0u8; 8192];

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

#[inline(always)]
fn scratch() -> &'static mut [u8; 8192] {
    // SAFETY: wasm32 here is single-threaded; JS never calls re-entrantly.
    unsafe { &mut *core::ptr::addr_of_mut!(SCRATCH) }
}

#[no_mangle]
pub extern "C" fn hax_scratch() -> *mut u8 {
    scratch().as_mut_ptr()
}

/// In: scratch[0..64] = seed (d || z). Out: scratch[64..64+PK] = pk, then SK bytes of sk.
#[no_mangle]
pub extern "C" fn hax_keygen() -> i32 {
    let s = scratch();
    let mut seed = [0u8; 64];
    seed.copy_from_slice(&s[0..64]);
    let kp = portable::generate_key_pair(seed);
    s[64..64 + PK].copy_from_slice(kp.public_key().as_slice());
    s[64 + PK..64 + PK + SK].copy_from_slice(kp.private_key().as_slice());
    0
}

/// In: scratch[0..PK] = pk, scratch[PK..PK+32] = randomness.
/// Out: scratch[PK+32..+CT] = ciphertext, then SS bytes of shared secret. Returns -1 for an invalid key.
#[no_mangle]
pub extern "C" fn hax_encaps() -> i32 {
    let s = scratch();
    let mut pkb = [0u8; PK];
    pkb.copy_from_slice(&s[0..PK]);
    let pk = MlKem768PublicKey::from(pkb);
    if !portable::validate_public_key(&pk) {
        return -1;
    }
    let mut r = [0u8; 32];
    r.copy_from_slice(&s[PK..PK + 32]);
    let (ct, ss) = portable::encapsulate(&pk, r);
    let o = PK + 32;
    s[o..o + CT].copy_from_slice(ct.as_slice());
    s[o + CT..o + CT + SS].copy_from_slice(&ss);
    0
}

/// In: scratch[0..SK] = sk, scratch[SK..SK+CT] = ciphertext. Out: scratch[SK+CT..+SS] = shared secret.
/// Implicit rejection: an altered ciphertext yields a pseudorandom secret, as FIPS 203 specifies.
#[no_mangle]
pub extern "C" fn hax_decaps() -> i32 {
    let s = scratch();
    let mut skb = [0u8; SK];
    skb.copy_from_slice(&s[0..SK]);
    let sk = MlKem768PrivateKey::from(skb);
    let mut ctb = [0u8; CT];
    ctb.copy_from_slice(&s[SK..SK + CT]);
    let ct = MlKem768Ciphertext::from(ctb);
    let ss = portable::decapsulate(&sk, &ct);
    let o = SK + CT;
    s[o..o + SS].copy_from_slice(&ss);
    0
}
