//! Compression of an addressed unit (`SPEC.md` §5.6).
//!
//! Compression is applied per unit a reader addresses — one block of a
//! block-addressed section, or the whole of a section that is read in one go —
//! never across the file. Compressing more than the reader can address would
//! force it to fetch bytes it does not want, which is the one thing the format
//! exists to avoid.
//!
//! A compressed unit carries its decompressed length in front, so that a reader
//! can bound the allocation before performing it rather than trusting a length
//! discovered mid-stream (`SPEC.md` §8).

use std::io::Write;

use crate::format::{Error, Result};
use flate2::write::DeflateEncoder;
use flate2::{Compression, Decompress, FlushDecompress, Status};

use crate::codec::varint;

/// Largest length a unit may declare, 2^30 bytes (`SPEC.md` §5.6).
///
/// A bound is required because the declared length is attacker-controlled.
/// The specification fixes it, rather than leaving it to each reader, so that
/// every reader opens the same files: a unit is a whole section for a section
/// read in one go, and a completions section over a large gazetteer passes
/// tens of megabytes legitimately. A writer does not write a larger unit and a
/// reader refuses one before decompressing any of it.
pub const MAX_UNIT: usize = 1 << 30;

/// How much output is made room for at a time.
///
/// The declared length is not allocated up front: it is attacker-controlled,
/// and a unit that declares a gigabyte and holds a few bytes would otherwise
/// cost a gigabyte to refuse. Room grows as output actually arrives.
const CHUNK: usize = 64 * 1024;

/// Compresses one unit with raw deflate (RFC 1951).
///
/// Raw rather than gzip or zlib framing: at block sizes of one or two
/// kilobytes, a per-block header and checksum is pure overhead, and the
/// integrity of the file is a matter for its content hash rather than for
/// every block to re-answer.
pub fn compress(bytes: &[u8]) -> Result<Vec<u8>> {
    if bytes.len() > MAX_UNIT {
        return Err(Error::Malformed {
            detail: "a unit is larger than a compressed unit may be",
        });
    }
    let mut out = Vec::with_capacity(bytes.len() / 2 + 16);
    varint::encode(bytes.len() as u64, &mut out);

    let mut encoder = DeflateEncoder::new(out, Compression::best());
    encoder.write_all(bytes).map_err(|_| Error::Malformed {
        detail: "deflate failed",
    })?;
    encoder.finish().map_err(|_| Error::Malformed {
        detail: "deflate failed",
    })
}

/// Decompresses one unit.
///
/// Every way a unit can disagree with itself is refused, the same way in every
/// reader (`SPEC.md` §5.6): a declared length over [`MAX_UNIT`], before any
/// decompressing; output that does not match the declared length, noticed one
/// byte past it, so that what a unit makes is bounded by what it declares; a
/// stream cut short; and bytes after the stream's end.
pub fn decompress(unit: &[u8]) -> Result<Vec<u8>> {
    let (len, pos) = varint::decode(unit)?;
    let len = usize::try_from(len)
        .ok()
        .filter(|&len| len <= MAX_UNIT)
        .ok_or(Error::Malformed {
            detail: "a unit declares more than 2^30 bytes",
        })?;
    let input = &unit[pos..];
    let invalid = || Error::Malformed {
        detail: "unit is not valid deflate",
    };
    let mismatch = || Error::Malformed {
        detail: "unit does not decompress to its declared length",
    };

    // `false`: no zlib header, the stream is raw deflate.
    let mut inflater = Decompress::new(false);
    // Sized for the declared length and the one byte past it that would show
    // it to be a lie, so that a unit of up to a chunk never grows the buffer
    // by one at its last pass.
    let mut out: Vec<u8> = Vec::with_capacity((len + 1).min(CHUNK + 1));
    loop {
        // Room for at most one byte past the declared length, which is all it
        // takes to know the unit lied about it.
        let start = out.len();
        let room = (len + 1 - start).min(CHUNK);
        // Grown by doubling, as `resize` would, but never past the declared
        // length and a byte: a unit near 2^30 bytes would otherwise briefly
        // hold twice that. A doubling that would land within a chunk of the
        // end goes to the end, so that the end is reached in one step.
        if out.capacity() < start + room {
            let doubled = (out.capacity() * 2).max(start + room);
            let target = if doubled + CHUNK > len {
                len + 1
            } else {
                doubled
            };
            out.reserve_exact(target - start);
        }
        out.resize(start + room, 0);
        let (in_before, out_before) = (inflater.total_in(), inflater.total_out());
        // `None` rather than `Finish`: the output arrives a piece at a time,
        // and a finishing call that runs out of room cannot be resumed.
        let status = inflater
            .decompress(
                &input[in_before as usize..],
                &mut out[start..],
                FlushDecompress::None,
            )
            .map_err(|_| invalid())?;
        let produced = (inflater.total_out() - out_before) as usize;
        out.truncate(start + produced);
        if out.len() > len {
            return Err(mismatch());
        }
        match status {
            Status::StreamEnd => break,
            // No progress with room to spare: the input ran out before the
            // stream ended.
            _ if produced == 0 && inflater.total_in() == in_before => {
                return Err(Error::Malformed {
                    detail: "unit's deflate stream is cut short",
                });
            }
            _ => {}
        }
    }
    if inflater.total_in() as usize != input.len() {
        return Err(Error::Malformed {
            detail: "bytes after the end of a unit's deflate stream",
        });
    }
    // The declared length is checked against the result rather than trusted:
    // they disagree only if the file is corrupt, and a reader that carried on
    // would hand its caller a block of the wrong size.
    if out.len() != len {
        return Err(mismatch());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn round_trip(bytes: &[u8]) {
        assert_eq!(decompress(&compress(bytes).unwrap()).unwrap(), bytes);
    }

    #[test]
    fn round_trips() {
        round_trip(b"");
        round_trip(b"a");
        round_trip(&[0u8; 4096]);
        round_trip("東京都千代田区丸の内一丁目1番地".repeat(64).as_bytes());
    }

    #[test]
    fn round_trips_incompressible_bytes() {
        // A linear congruential sequence: no structure to find, so the output
        // is larger than the input. A writer stores such a unit raw instead.
        let noise: Vec<u8> = (0..4096u32)
            .scan(1u32, |s, _| {
                *s = s.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                Some((*s >> 24) as u8)
            })
            .collect();
        round_trip(&noise);
    }

    #[test]
    fn compression_is_deterministic() {
        let bytes = "東京都".repeat(500);
        assert_eq!(
            compress(bytes.as_bytes()).unwrap(),
            compress(bytes.as_bytes()).unwrap()
        );
    }

    #[test]
    fn rejects_a_length_over_2_30_before_decompressing() {
        // A valid stream behind the length, so only the length can refuse it.
        let mut unit = Vec::new();
        varint::encode(MAX_UNIT as u64 + 1, &mut unit);
        unit.extend_from_slice(&compress(b"tokyo").unwrap()[1..]);
        assert!(matches!(
            decompress(&unit),
            Err(Error::Malformed {
                detail: "a unit declares more than 2^30 bytes"
            })
        ));
    }

    #[test]
    fn a_length_of_2_30_is_not_refused_for_its_size() {
        // Refused, but for disagreeing with its stream, and without making
        // room for the gigabyte it declares.
        let mut unit = Vec::new();
        varint::encode(MAX_UNIT as u64, &mut unit);
        unit.extend_from_slice(&compress(b"tokyo").unwrap()[1..]);
        assert!(matches!(
            decompress(&unit),
            Err(Error::Malformed {
                detail: "unit does not decompress to its declared length"
            })
        ));
    }

    #[test]
    fn stops_a_byte_past_the_declared_length() {
        // A megabyte of zeros, which deflate makes a kilobyte of, declared as
        // ten bytes.
        let mut unit = compress(&vec![0u8; 1 << 20]).unwrap();
        let (_, n) = varint::decode(&unit).unwrap();
        let mut short = Vec::new();
        varint::encode(10, &mut short);
        short.extend_from_slice(&unit.split_off(n));
        assert!(matches!(
            decompress(&short),
            Err(Error::Malformed {
                detail: "unit does not decompress to its declared length"
            })
        ));
    }

    #[test]
    fn rejects_bytes_after_the_stream() {
        let mut unit = compress(b"tokyo").unwrap();
        unit.push(0);
        assert!(matches!(
            decompress(&unit),
            Err(Error::Malformed {
                detail: "bytes after the end of a unit's deflate stream"
            })
        ));
    }

    #[test]
    fn rejects_a_stream_cut_short() {
        let text = "東京都千代田区丸の内一丁目1番地".repeat(64);
        let unit = compress(text.as_bytes()).unwrap();
        for cut in [unit.len() - 1, unit.len() / 2, 3] {
            assert!(
                matches!(decompress(&unit[..cut]), Err(Error::Malformed { .. })),
                "cut at {cut}"
            );
        }
    }

    #[test]
    fn round_trips_a_unit_larger_than_the_room_made_at_a_time() {
        let bytes: Vec<u8> = (0..CHUNK * 3 + 17).map(|i| (i % 251) as u8).collect();
        round_trip(&bytes);
    }

    #[test]
    fn rejects_a_wrong_declared_length() {
        let mut unit = compress(b"tokyo").unwrap();
        unit[0] = 4;
        assert!(matches!(decompress(&unit), Err(Error::Malformed { .. })));
    }

    #[test]
    fn rejects_corrupt_input() {
        let mut unit = compress(&[7u8; 512]).unwrap();
        let last = unit.len() - 1;
        unit[last] ^= 0xff;
        assert!(decompress(&unit).is_err());
    }
}
