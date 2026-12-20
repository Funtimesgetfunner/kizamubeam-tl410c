//! Ground-truth tests for the TopWisdom `.out` container.
//!
//! The fixture is a real rectangle exported from AutoLaser 3.5.4. If these
//! tests pass, our reading of the container matches the vendor's writer exactly.
//!
//! SHA-256 of `fixtures/topwisdom/rectangle.out`:
//!   BE869317BA7141EB0FBD9E7D93782E471913F7472F8976BF7694EE9B3B42FB4B
//! (430 bytes)

use kizamubeam_core::topwisdom::{self, OutError, OutFile};

fn fixture() -> Vec<u8> {
    let p = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/topwisdom/rectangle.out");
    std::fs::read(p).expect("ground-truth fixture missing")
}

#[test]
fn decodes_the_real_rectangle() {
    let data = fixture();
    assert_eq!(data.len(), 430, "fixture size changed");

    let f = topwisdom::decode(&data).expect("decode failed");
    assert_eq!(f.filename(), "Tzoutput");
    assert_eq!(f.header.len(), topwisdom::HEADER_SIZE);
    assert_eq!(f.trailer, topwisdom::TRAILER);
    // body runs from the header to the trailer
    assert_eq!(f.body.len(), 430 - topwisdom::HEADER_SIZE - 4);
}

#[test]
fn round_trip_is_byte_identical() {
    let data = fixture();
    let f = topwisdom::decode(&data).unwrap();
    let rebuilt = f.to_bytes().unwrap();
    assert_eq!(rebuilt.len(), data.len(), "length changed");
    assert_eq!(rebuilt, data, "re-encoding did not reproduce the original bytes");
}

#[test]
fn checksum_is_reproduced() {
    let data = fixture();
    let plain = topwisdom::xor_all(&data, topwisdom::XOR_KEY);
    let chk = topwisdom::checksum(&plain).unwrap();
    assert_eq!(chk, 0x0073, "checksum value drifted");
    // and it is what the file stores
    let n = plain.len();
    let stored = (((plain[n - 2] & 0x7F) as u16) << 7) | ((plain[n - 1] & 0x7F) as u16);
    assert_eq!(stored, chk);
}

#[test]
fn length_field_matches_file_size() {
    let data = fixture();
    let plain = topwisdom::xor_all(&data, topwisdom::XOR_KEY);
    let field = topwisdom::decode_u28_7bit(&plain[2..6]).unwrap();
    assert_eq!(field + topwisdom::LENGTH_BIAS, data.len());
    assert_eq!(field, 410);
}

#[test]
fn rejects_tampered_body() {
    let mut data = fixture();
    data[0x40] ^= 0x01;
    match topwisdom::decode(&data) {
        Err(OutError::ChecksumMismatch { .. }) => {}
        other => panic!("expected checksum mismatch, got {other:?}"),
    }
}

#[test]
fn rejects_bad_magic() {
    let mut data = fixture();
    data[0] = 0x00;
    match topwisdom::decode(&data) {
        Err(OutError::BadMagic(_)) => {}
        other => panic!("expected bad magic, got {other:?}"),
    }
}

#[test]
fn rejects_truncated_input() {
    let data = fixture();
    match topwisdom::decode(&data[..10]) {
        Err(OutError::TooShort(_)) => {}
        other => panic!("expected too-short, got {other:?}"),
    }
}

#[test]
fn builds_a_new_file_that_round_trips() {
    // A synthesised file: correctness here means our writer and reader agree
    // and the checksum/length invariants hold, not that it matches a vendor file.
    let body = vec![0xE2, 0x02, 0xE0, 0x00, 0xD0];
    let f = OutFile::new("KiZamuTest", body.clone());
    let bytes = f.to_bytes().unwrap();

    let back = topwisdom::decode(&bytes).expect("own output must decode");
    assert_eq!(back.filename(), "KiZamuTest");
    assert_eq!(back.body, body);
    assert_eq!(back.to_bytes().unwrap(), bytes, "not stable under re-encode");
}

#[test]
fn xor_is_an_involution() {
    let data = fixture();
    let once = topwisdom::xor_all(&data, topwisdom::XOR_KEY);
    let twice = topwisdom::xor_all(&once, topwisdom::XOR_KEY);
    assert_eq!(twice, data);
}

#[test]
fn u28_7bit_round_trips() {
    for v in [0usize, 1, 127, 128, 410, 0x1FFF, 100_000, (1 << 28) - 1] {
        let enc = topwisdom::encode_u28_7bit(v).unwrap();
        assert_eq!(topwisdom::decode_u28_7bit(&enc).unwrap(), v, "value {v}");
    }
    assert!(topwisdom::encode_u28_7bit(1 << 28).is_err());
}
