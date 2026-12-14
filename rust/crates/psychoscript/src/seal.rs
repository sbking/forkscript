//! Authenticated, encrypted continuation envelopes (Encrypt-then-MAC), wire-compatible byte-for-byte
//! with the TypeScript reference implementation in `src/runtime/seal.ts`.
//!
//! Layout:
//! - `MAGIC`: `"FRKSEAL1"` (8 bytes)
//! - `nonce`: 16 random bytes
//! - `tag`: 32-byte `HMAC-SHA256(macKey, MAGIC || domain || "\0" || nonce || ciphertext)`
//! - `ciphertext`: `payload XOR SHA-256-CTR(encKey, nonce)`
//!
//! `encKey = HMAC-SHA256(key, "forkscript-seal-v1 encryption\0")`
//! `macKey = HMAC-SHA256(key, "forkscript-seal-v1 authentication\0")`

use std::hint::black_box;

pub const MAGIC: &[u8; 8] = b"FRKSEAL1";
pub const NONCE_BYTES: usize = 16;
pub const TAG_BYTES: usize = 32;
pub const NONCE_AT: usize = MAGIC.len();
pub const TAG_AT: usize = NONCE_AT + NONCE_BYTES;
pub const HEADER_BYTES: usize = TAG_AT + TAG_BYTES;

/// Domain tag for guest continuations (`k.toBytes()` / `Continuation.fromBytes()`).
pub const GUEST_CONTINUATION_DOMAIN: &str = "forkscript-continuation-v2";
/// Domain tag for host continuations (`HostContinuation::to_bytes()` / `Runtime::resume_continuation()`).
pub const HOST_CONTINUATION_DOMAIN: &str = "forkscript-host-continuation-v2";

const ENC_LABEL: &[u8] = b"forkscript-seal-v1 encryption\0";
const MAC_LABEL: &[u8] = b"forkscript-seal-v1 authentication\0";

#[rustfmt::skip]
const K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const IV: [u32; 8] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

fn compress(h: &mut [u32; 8], block: &[u8; 64]) {
    let mut w = [0u32; 64];
    for i in 0..16 {
        w[i] = u32::from_be_bytes([
            block[i * 4],
            block[i * 4 + 1],
            block[i * 4 + 2],
            block[i * 4 + 3],
        ]);
    }
    for i in 16..64 {
        let a = w[i - 15];
        let b = w[i - 2];
        let s0 = a.rotate_right(7) ^ a.rotate_right(18) ^ (a >> 3);
        let s1 = b.rotate_right(17) ^ b.rotate_right(19) ^ (b >> 10);
        w[i] = w[i - 16]
            .wrapping_add(s0)
            .wrapping_add(w[i - 7])
            .wrapping_add(s1);
    }
    let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = *h;
    for i in 0..64 {
        let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
        let ch = (e & f) ^ ((!e) & g);
        let t1 = hh
            .wrapping_add(s1)
            .wrapping_add(ch)
            .wrapping_add(K[i])
            .wrapping_add(w[i]);
        let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
        let maj = (a & b) ^ (a & c) ^ (b & c);
        let t2 = s0.wrapping_add(maj);
        hh = g;
        g = f;
        f = e;
        e = d.wrapping_add(t1);
        d = c;
        c = b;
        b = a;
        a = t1.wrapping_add(t2);
    }
    h[0] = h[0].wrapping_add(a);
    h[1] = h[1].wrapping_add(b);
    h[2] = h[2].wrapping_add(c);
    h[3] = h[3].wrapping_add(d);
    h[4] = h[4].wrapping_add(e);
    h[5] = h[5].wrapping_add(f);
    h[6] = h[6].wrapping_add(g);
    h[7] = h[7].wrapping_add(hh);
}

/// SHA-256 of the concatenation of `parts`.
pub fn sha256(parts: &[&[u8]]) -> [u8; 32] {
    let mut h = IV;
    let mut buf = [0u8; 64];
    let mut fill = 0usize;
    let mut total: u64 = 0;

    for &part in parts {
        total = total.wrapping_add(part.len() as u64);
        let mut src = part;
        if fill > 0 {
            let take = (64 - fill).min(src.len());
            buf[fill..fill + take].copy_from_slice(&src[..take]);
            fill += take;
            src = &src[take..];
            if fill == 64 {
                compress(&mut h, &buf);
                fill = 0;
            }
        }
        while src.len() >= 64 {
            let block: &[u8; 64] = src[..64].try_into().unwrap();
            compress(&mut h, block);
            src = &src[64..];
        }
        if !src.is_empty() {
            buf[..src.len()].copy_from_slice(src);
            fill = src.len();
        }
    }

    buf[fill] = 0x80;
    fill += 1;
    if fill > 56 {
        buf[fill..64].fill(0);
        compress(&mut h, &buf);
        fill = 0;
    }
    buf[fill..56].fill(0);
    buf[56..64].copy_from_slice(&(total.wrapping_mul(8)).to_be_bytes());
    compress(&mut h, &buf);

    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

/// HMAC-SHA256 (RFC 2104) of the concatenation of `parts` under `key`.
pub fn hmac_sha256(key: &[u8], parts: &[&[u8]]) -> [u8; 32] {
    let mut block = [0u8; 64];
    if key.len() > 64 {
        let hashed = sha256(&[key]);
        block[..32].copy_from_slice(&hashed);
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut inner = [0u8; 64];
    let mut outer = [0u8; 64];
    for i in 0..64 {
        inner[i] = block[i] ^ 0x36;
        outer[i] = block[i] ^ 0x5c;
    }
    let mut inner_parts: Vec<&[u8]> = Vec::with_capacity(1 + parts.len());
    inner_parts.push(&inner);
    inner_parts.extend_from_slice(parts);
    let inner_hash = sha256(&inner_parts);
    sha256(&[&outer, &inner_hash])
}

/// `n` cryptographically secure random bytes from the OS CSPRNG, which this reads only on Unix (`/dev/urandom`).
/// Fails closed rather than falling back to predictable entropy, so default continuation keys and CTR nonces are never
/// silently weakened: on any other target (`wasm32-unknown-unknown`, Windows) it is an error, so every seal fails there
/// whatever key the runtime has, and the fallible sealing APIs report it instead of panicking.
pub fn random_bytes(n: usize) -> Result<Vec<u8>, String> {
    if n == 0 {
        return Ok(Vec::new());
    }
    #[cfg(unix)]
    {
        use std::io::Read;
        let mut buf = vec![0u8; n];
        let mut f = std::fs::File::open("/dev/urandom")
            .map_err(|e| format!("the OS CSPRNG (/dev/urandom) is unavailable ({e})."))?;
        f.read_exact(&mut buf).map_err(|e| {
            format!("the OS CSPRNG (/dev/urandom) failed to provide entropy ({e}).")
        })?;
        Ok(buf)
    }
    #[cfg(not(unix))]
    {
        Err("this target has no OS CSPRNG the runtime can read.".to_owned())
    }
}

/// Why a runtime without its own key can't seal or open a continuation.
const NO_KEY: &str = "no continuation key: this target has no OS CSPRNG to make one, so set one with Runtime::continuation_key.";

fn derive_keys(key: &[u8]) -> ([u8; 32], [u8; 32]) {
    (
        hmac_sha256(key, &[ENC_LABEL]),
        hmac_sha256(key, &[MAC_LABEL]),
    )
}

fn ctr_xor(enc_key: &[u8; 32], nonce: &[u8; NONCE_BYTES], input: &[u8]) -> Vec<u8> {
    let mut out = vec![0u8; input.len()];
    let mut block = [0u8; 64];
    block[0..32].copy_from_slice(enc_key);
    block[32..48].copy_from_slice(nonce);
    block[52] = 0x80;
    block[60..64].copy_from_slice(&((52u32 * 8).to_be_bytes()));

    let mut at = 0usize;
    let mut counter: u32 = 0;
    while at < input.len() {
        block[48..52].copy_from_slice(&counter.to_be_bytes());
        let mut h = IV;
        compress(&mut h, &block);
        let end = (input.len() - at).min(32);
        for i in 0..end {
            let ks = ((h[i >> 2] >> (24 - 8 * (i & 3))) & 0xff) as u8;
            out[at + i] = input[at + i] ^ ks;
        }
        at += 32;
        counter = counter.wrapping_add(1);
    }
    out
}

fn tag_of(
    mac_key: &[u8; 32],
    domain: &str,
    nonce: &[u8; NONCE_BYTES],
    ciphertext: &[u8],
) -> [u8; TAG_BYTES] {
    hmac_sha256(
        mac_key,
        &[MAGIC, domain.as_bytes(), b"\0", nonce, ciphertext],
    )
}

/// Encrypts and authenticates `payload` for `domain` with a fresh random 16-byte nonce. Fails with an empty key (a
/// runtime that could not make one) or without a CSPRNG for the nonce.
pub fn seal(key: &[u8], domain: &str, payload: &[u8]) -> Result<Vec<u8>, String> {
    seal_with_entropy(key, domain, payload, random_bytes)
}

fn seal_with_entropy(
    key: &[u8],
    domain: &str,
    payload: &[u8],
    entropy: impl FnOnce(usize) -> Result<Vec<u8>, String>,
) -> Result<Vec<u8>, String> {
    if key.is_empty() {
        return Err(NO_KEY.to_owned());
    }
    let nonce: [u8; NONCE_BYTES] = entropy(NONCE_BYTES)?
        .try_into()
        .map_err(|_| "the nonce is the wrong size.".to_owned())?;
    Ok(seal_with_nonce(key, domain, payload, &nonce))
}

/// Deterministic `FRKSEAL1` seal with an explicit 16-byte nonce (for wire-format conformance vectors).
pub fn seal_with_nonce(
    key: &[u8],
    domain: &str,
    payload: &[u8],
    nonce: &[u8; NONCE_BYTES],
) -> Vec<u8> {
    let (enc_key, mac_key) = derive_keys(key);
    let ciphertext = ctr_xor(&enc_key, nonce, payload);
    let tag = tag_of(&mac_key, domain, nonce, &ciphertext);
    let mut out = Vec::with_capacity(HEADER_BYTES + ciphertext.len());
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(nonce);
    out.extend_from_slice(&tag);
    out.extend_from_slice(&ciphertext);
    out
}

/// Authenticates (in constant time over a private copy) and decrypts a continuation envelope for `domain`.
pub fn open_sealed(key: &[u8], domain: &str, bytes: &[u8]) -> Result<Vec<u8>, String> {
    if key.is_empty() {
        return Err(NO_KEY.to_owned());
    }
    let own = bytes.to_vec();
    if own.len() < HEADER_BYTES || &own[..MAGIC.len()] != MAGIC {
        return Err("not a sealed continuation envelope.".to_owned());
    }
    let (enc_key, mac_key) = derive_keys(key);
    let nonce: [u8; NONCE_BYTES] = own[NONCE_AT..TAG_AT].try_into().unwrap();
    let tag = &own[TAG_AT..HEADER_BYTES];
    let ciphertext = &own[HEADER_BYTES..];
    let expected = tag_of(&mac_key, domain, &nonce, ciphertext);
    let mut diff = 0u8;
    for i in 0..TAG_BYTES {
        diff |= black_box(expected[i] ^ tag[i]);
    }
    if black_box(diff) != 0 {
        return Err(
            "authentication failed (the bytes were tampered with, or sealed by a runtime with another continuation key)."
                .to_owned(),
        );
    }
    Ok(ctr_xor(&enc_key, &nonce, ciphertext))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn v2_domains_require_fresh_entropy_and_do_not_cross_open() {
        let (guest, host) = (GUEST_CONTINUATION_DOMAIN, HOST_CONTINUATION_DOMAIN);
        assert_ne!(guest, host);
        for (own, other) in [(guest, host), (host, guest)] {
            let key = [19; 32];
            let body = b"payload";
            assert!(seal(&[], own, body).is_err());
            let unavailable = seal_with_entropy(&key, own, body, |n| {
                assert_eq!(n, NONCE_BYTES);
                Err("entropy unavailable".into())
            });
            assert_eq!(unavailable.unwrap_err(), "entropy unavailable");
            assert!(seal_with_entropy(&key, own, body, |n| Ok(vec![1; n - 1])).is_err());
            let data = seal_with_nonce(&key, own, body, &[7; NONCE_BYTES]);
            assert!(open_sealed(&[], own, &data).is_err());
            assert!(open_sealed(&key, other, &data).is_err());
            assert_eq!(open_sealed(&key, own, &data).unwrap(), body);
            for end in 0..data.len() {
                assert!(open_sealed(&key, own, &data[..end]).is_err());
            }
        }
    }

    fn to_hex(bytes: &[u8]) -> String {
        let mut s = String::with_capacity(bytes.len() * 2);
        for b in bytes {
            use std::fmt::Write;
            let _ = write!(&mut s, "{b:02x}");
        }
        s
    }

    #[test]
    fn rfc4231_hmac_sha256_vectors() {
        // Test Case 1: key = 0x0b * 20, data = "Hi There"
        let key1 = [0x0bu8; 20];
        assert_eq!(
            to_hex(&hmac_sha256(&key1, &[b"Hi There"])),
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );
        // Test Case 2: key = "Jefe", data = "what do ya want for nothing?"
        assert_eq!(
            to_hex(&hmac_sha256(b"Jefe", &[b"what do ya want for nothing?"])),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        // Test Case 6 (long key > 64 bytes): key = 0xaa * 131
        let key6 = [0xaau8; 131];
        assert_eq!(
            to_hex(&hmac_sha256(
                &key6,
                &[b"Test Using Larger Than Block-Size Key - Hash Key First"]
            )),
            "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
        );
    }

    #[test]
    fn frkseal1_wire_conformance_vector_matches_typescript_byte_for_byte() {
        let key: Vec<u8> = (0u8..32).collect();
        let nonce: [u8; 16] = std::array::from_fn(|i| 0xa0 + i as u8);
        // A fixed vector of the seal construction, shared with `test/effects-security.test.ts`:
        // its domain is the v1 string the vector was computed with, whatever the continuation
        // format is now.
        let domain = "forkscript-continuation-v1";
        let plaintext =
            br#"{"format":"forkscript-continuation-v1","vector":"FRKSEAL1 wire conformance"}"#;
        let expected = concat!(
            "46524b5345414c31",
            "a0a1a2a3a4a5a6a7a8a9aaabacadaeaf",
            "f1cda2d567ad09526b06776658fa22b7e05eb1a5dd1fd68f9cbda36335a4b2cd",
            "7cfcc3ca714e2bbc7c511b97c51be0d000dd0aab87d4b287a5c04a5dcf7ccd44",
            "74541d1857e80293cab0335847bd5edc77fc6f42cedd377dde292ffc610ab608",
            "c4b4beb88b445053255583f0"
        );

        let sealed = seal_with_nonce(&key, domain, plaintext, &nonce);
        assert_eq!(to_hex(&sealed), expected);

        let opened = open_sealed(&key, domain, &sealed).unwrap();
        assert_eq!(opened, plaintext);

        // Domain separation, wrong key, 1-bit tamper, truncation must all fail.
        assert!(open_sealed(&key, HOST_CONTINUATION_DOMAIN, &sealed).is_err());
        assert!(open_sealed(&key, GUEST_CONTINUATION_DOMAIN, &sealed).is_err());
        let mut wrong_key = key.clone();
        wrong_key[0] ^= 1;
        assert!(open_sealed(&wrong_key, domain, &sealed).is_err());

        for flip_at in [0, NONCE_AT, TAG_AT, HEADER_BYTES, sealed.len() - 1] {
            let mut tampered = sealed.clone();
            tampered[flip_at] ^= 0x01;
            assert!(
                open_sealed(&key, domain, &tampered).is_err(),
                "tamper at byte {flip_at} must fail"
            );
        }
        assert!(open_sealed(&key, domain, &sealed[..HEADER_BYTES - 1]).is_err());
    }
}
