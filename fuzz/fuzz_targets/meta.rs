//! Metadata is CBOR from an untrusted file, in any well-formed form.
//!
//! Given its own target because it is the one section written in a general
//! encoding, and therefore the one with the most shapes to get wrong.

#![no_main]

use mokuji::meta::{decode_canonical, Meta};
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    if let Ok(meta) = Meta::parse(data) {
        // A parse that succeeded must re-encode without panicking, and what it
        // encodes must be canonical however the file wrote it: otherwise a
        // writer that carries metadata over (`mokuji compact`) writes what
        // `mokuji verify` refuses. The encoder may refuse what the parser
        // reads, an empty generator name, but only with an error.
        if let Ok(encoded) = meta.encode() {
            assert!(decode_canonical(&encoded).is_ok());
        }
    }
});
