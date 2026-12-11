//! CBOR for the metadata section (`SPEC.md` §6).
//!
//! Two sides, held to different rules.
//!
//! What this crate writes is canonical: the deterministic encoding of RFC
//! 8949 §4.2 — definite lengths, shortest-form heads, map keys sorted by
//! their encoded bytes — and its builders put only unsigned integers, text,
//! arrays and maps into it. Those are all `SPEC.md` §6 asks for, and every
//! other type is one more thing a second writer would have to encode exactly
//! as this one does for a rebuild to be byte-identical (§3.4).
//!
//! What it reads is any well-formed CBOR item, as the other three readers
//! read it. A reader MUST tolerate keys it does not know (§6), and `attrs`
//! is the application's, so a float, a boolean or a null there is not this
//! reader's to refuse: the writer's reasons for its subset say nothing about
//! a value the reader never uses. Nor is canonical form checked on reading;
//! [`decode_canonical`] is that check, and `mokuji verify` makes it.

use crate::format::{Error, Result};

/// A CBOR value, as the metadata section holds it.
///
/// [`Value::Uint`], [`Value::Text`], [`Value::Array`] and [`Value::Map`] are
/// what a writer here puts in metadata. The others are what a reader may meet
/// under a key it does not use: they are decoded rather than refused, and
/// written back in deterministic form, maps sorted and a key written twice
/// kept once, when `Meta::encode` writes a value read again (`mokuji
/// compact` carries `attrs` over); but nothing here builds them.
///
/// A tag is read as the value it tags, and `undefined` and the simple values
/// CBOR leaves unassigned as [`Value::Null`], as the other readers read them.
/// Floats compare by their bits, so that a value equals itself even when it
/// is a NaN.
#[derive(Debug, Clone)]
pub enum Value {
    /// An unsigned integer.
    Uint(u64),
    /// A negative integer, held as CBOR holds it: `Negative(n)` is `-1 - n`.
    Negative(u64),
    /// A byte string.
    Bytes(Vec<u8>),
    /// A text string. Bytes that are not UTF-8 are read lossily, as the other
    /// readers read them.
    Text(String),
    /// An array.
    Array(Vec<Value>),
    /// A map, held in the order its entries were written.
    Map(Vec<(Value, Value)>),
    /// `false` or `true`.
    Bool(bool),
    /// `null`, `undefined`, or a simple value CBOR does not assign.
    Null,
    /// A floating-point number of any width.
    Float(f64),
}

impl PartialEq for Value {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Value::Uint(a), Value::Uint(b)) | (Value::Negative(a), Value::Negative(b)) => a == b,
            (Value::Bytes(a), Value::Bytes(b)) => a == b,
            (Value::Text(a), Value::Text(b)) => a == b,
            (Value::Array(a), Value::Array(b)) => a == b,
            (Value::Map(a), Value::Map(b)) => a == b,
            (Value::Bool(a), Value::Bool(b)) => a == b,
            (Value::Null, Value::Null) => true,
            (Value::Float(a), Value::Float(b)) => a.to_bits() == b.to_bits(),
            _ => false,
        }
    }
}

impl Eq for Value {}

impl Value {
    /// Borrows the text, or `None` if this is not a text value.
    pub fn as_text(&self) -> Option<&str> {
        match self {
            Value::Text(s) => Some(s),
            _ => None,
        }
    }

    /// The unsigned integer, or `None` if this is not one.
    pub fn as_uint(&self) -> Option<u64> {
        match self {
            Value::Uint(v) => Some(*v),
            _ => None,
        }
    }

    /// Looks a text key up in a map value. A key written twice is taken at
    /// its last value, as the other readers take it.
    pub fn get(&self, key: &str) -> Option<&Value> {
        match self {
            Value::Map(entries) => entries
                .iter()
                .rev()
                .find(|(k, _)| k.as_text() == Some(key))
                .map(|(_, v)| v),
            _ => None,
        }
    }
}

/// Builds a map value, sorting its entries into canonical order.
pub fn map<K: Into<String>>(entries: impl IntoIterator<Item = (K, Value)>) -> Value {
    let mut entries: Vec<(Value, Value)> = entries
        .into_iter()
        .map(|(k, v)| (Value::Text(k.into()), v))
        .collect();
    entries.sort_by_cached_key(|(k, _)| encode(k));
    Value::Map(entries)
}

/// The value with every map in it in canonical order, a key written twice
/// kept at its last value as [`Value::get`] reads it: what a value read from
/// a file, which need not be canonical, is turned into before it is written.
pub(super) fn canonical(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(canonical).collect()),
        Value::Map(entries) => {
            let mut keyed: Vec<(Vec<u8>, Value, Value)> = Vec::with_capacity(entries.len());
            for (key, value) in entries {
                let key = canonical(key);
                let encoded = encode(&key);
                keyed.retain(|(k, _, _)| k != &encoded);
                keyed.push((encoded, key, canonical(value)));
            }
            keyed.sort_by(|a, b| a.0.cmp(&b.0));
            Value::Map(keyed.into_iter().map(|(_, k, v)| (k, v)).collect())
        }
        other => other.clone(),
    }
}

/// Encodes a value in deterministic form (RFC 8949 §4.2.1).
///
/// A map is written in the order it holds; [`map`] builds one in canonical
/// order.
pub fn encode(value: &Value) -> Vec<u8> {
    let mut out = Vec::new();
    write(value, &mut out);
    out
}

fn write(value: &Value, out: &mut Vec<u8>) {
    match value {
        Value::Uint(v) => head(0, *v, out),
        Value::Negative(v) => head(1, *v, out),
        Value::Bytes(b) => {
            head(2, b.len() as u64, out);
            out.extend_from_slice(b);
        }
        Value::Text(s) => {
            head(3, s.len() as u64, out);
            out.extend_from_slice(s.as_bytes());
        }
        Value::Array(items) => {
            head(4, items.len() as u64, out);
            items.iter().for_each(|item| write(item, out));
        }
        Value::Map(entries) => {
            head(5, entries.len() as u64, out);
            for (k, v) in entries {
                write(k, out);
                write(v, out);
            }
        }
        Value::Bool(false) => out.push(0xf4),
        Value::Bool(true) => out.push(0xf5),
        Value::Null => out.push(0xf6),
        Value::Float(f) => float(*f, out),
    }
}

/// Writes a major type and argument in the shortest form that fits.
fn head(major: u8, value: u64, out: &mut Vec<u8>) {
    let major = major << 5;
    match value {
        0..=23 => out.push(major | value as u8),
        24..=0xff => {
            out.push(major | 24);
            out.push(value as u8);
        }
        0x100..=0xffff => {
            out.push(major | 25);
            out.extend_from_slice(&(value as u16).to_be_bytes());
        }
        0x1_0000..=0xffff_ffff => {
            out.push(major | 26);
            out.extend_from_slice(&(value as u32).to_be_bytes());
        }
        _ => {
            out.push(major | 27);
            out.extend_from_slice(&value.to_be_bytes());
        }
    }
}

/// Writes a float in the narrowest width that holds it exactly, and a NaN as
/// `0xf97e00` (RFC 8949 §4.2.1, §4.2.2).
fn float(value: f64, out: &mut Vec<u8>) {
    if let Some(half) = half_of(value) {
        out.push(0xf9);
        out.extend_from_slice(&half.to_be_bytes());
    } else if f64::from(value as f32) == value {
        out.push(0xfa);
        out.extend_from_slice(&(value as f32).to_bits().to_be_bytes());
    } else {
        out.push(0xfb);
        out.extend_from_slice(&value.to_bits().to_be_bytes());
    }
}

/// The half-precision bits that hold `value` exactly, if any do.
fn half_of(value: f64) -> Option<u16> {
    if value.is_nan() {
        return Some(0x7e00);
    }
    let sign = if value.is_sign_negative() { 0x8000 } else { 0 };
    let magnitude = value.abs();
    if magnitude.is_infinite() {
        return Some(sign | 0x7c00);
    }
    // Below 2^-14 a half is subnormal, a multiple of 2^-24 below 1024 of
    // them; scaling by a power of two is exact.
    let units = magnitude * 2f64.powi(24);
    if units < 1024.0 {
        return (units.fract() == 0.0).then_some(sign | units as u16);
    }
    // Normal, and so normal as a double too: an exponent a half has room
    // for, and no mantissa bits past its ten.
    let bits = magnitude.to_bits();
    let exponent = (bits >> 52) as i32 - 1023;
    let mantissa = bits & ((1 << 52) - 1);
    if exponent > 15 || mantissa & ((1 << 42) - 1) != 0 {
        return None;
    }
    Some(sign | (((exponent + 15) as u16) << 10) | (mantissa >> 42) as u16)
}

/// A half-precision float, widened.
fn half(bits: u16) -> f64 {
    let sign = if bits & 0x8000 != 0 { -1.0 } else { 1.0 };
    let exponent = i32::from((bits >> 10) & 0x1f);
    let fraction = f64::from(bits & 0x3ff);
    match exponent {
        0 => sign * fraction * 2f64.powi(-24),
        0x1f if fraction == 0.0 => sign * f64::INFINITY,
        0x1f => f64::NAN,
        _ => sign * (fraction + 1024.0) * 2f64.powi(exponent - 25),
    }
}

/// Decodes one well-formed CBOR item, which must take the whole buffer.
///
/// What every reader reads: any type, in any form RFC 8949 calls
/// well-formed, canonical or not. What it refuses is what the other readers
/// refuse — a truncated item, bytes after it, an indefinite length, a
/// reserved argument, a simple value in its two-byte form below 32, and
/// nesting more than 64 deep.
pub fn decode(buf: &[u8]) -> Result<Value> {
    let (value, pos) = read(buf, 0, 0)?;
    if pos != buf.len() {
        return Err(Error::Malformed {
            detail: "trailing bytes after the metadata value",
        });
    }
    Ok(value)
}

/// Decodes one item and checks that it is canonical: that [`encode`] writes
/// it back byte for byte, and that every map's keys are in canonical order,
/// each once.
///
/// What `mokuji verify` asks of a file's metadata, and what a reader does
/// not: a file whose metadata a writer could have written differently is a
/// file no rebuild can be compared against (`SPEC.md` §3.4), but it can
/// still be read. Floats are canonical in the narrowest width that holds
/// them; tags, `undefined`, the unassigned simple values and text that is
/// not UTF-8 are not canonical, since reading them loses what they were.
pub fn decode_canonical(buf: &[u8]) -> Result<Value> {
    let value = decode(buf)?;
    if encode(&value) != buf {
        return Err(Error::Malformed {
            detail: "metadata is not in canonical form",
        });
    }
    check_order(&value)?;
    Ok(value)
}

fn check_order(value: &Value) -> Result<()> {
    match value {
        Value::Array(items) => items.iter().try_for_each(check_order),
        Value::Map(entries) => {
            let mut previous: Option<Vec<u8>> = None;
            for (key, value) in entries {
                let encoded = encode(key);
                if previous.as_ref().is_some_and(|p| &encoded <= p) {
                    return Err(Error::Malformed {
                        detail: "metadata map keys are not in canonical order",
                    });
                }
                previous = Some(encoded);
                check_order(key)?;
                check_order(value)?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

/// How deep arrays, maps and tags may nest. Each level is a frame of
/// recursion, so without a bound a section of nested one-element arrays, a
/// byte each, overflows the stack; the other readers refuse past the same
/// depth.
const MAX_DEPTH: usize = 64;

fn read(buf: &[u8], pos: usize, depth: usize) -> Result<(Value, usize)> {
    if depth > MAX_DEPTH {
        return Err(Error::Malformed {
            detail: "metadata is nested too deeply",
        });
    }
    let initial = *buf.get(pos).ok_or(Error::Truncated {
        expected: pos + 1,
        found: buf.len(),
    })?;
    let major = initial >> 5;
    let small = initial & 0x1f;
    let take = |n: usize| -> Result<&[u8]> {
        buf.get(pos + 1..pos + 1 + n).ok_or(Error::Truncated {
            expected: pos + 1 + n,
            found: buf.len(),
        })
    };

    if major == 7 {
        // Simple values and floats carry their value in the argument's bytes.
        return match small {
            20 => Ok((Value::Bool(false), pos + 1)),
            21 => Ok((Value::Bool(true), pos + 1)),
            // null, undefined, and every simple value CBOR leaves unassigned,
            // so that none of them can pass for anything else.
            0..=23 => Ok((Value::Null, pos + 1)),
            24 => {
                // A two-byte form of a value the one-byte form holds is not
                // well-formed (RFC 8949 §3.3).
                if take(1)?[0] < 32 {
                    return Err(Error::Malformed {
                        detail: "metadata uses a CBOR simple value in a form it may not take",
                    });
                }
                Ok((Value::Null, pos + 2))
            }
            25 => {
                let raw = take(2)?;
                Ok((
                    Value::Float(half(u16::from_be_bytes([raw[0], raw[1]]))),
                    pos + 3,
                ))
            }
            26 => {
                let raw: [u8; 4] = take(4)?.try_into().expect("four bytes");
                Ok((Value::Float(f64::from(f32::from_be_bytes(raw))), pos + 5))
            }
            27 => {
                let raw: [u8; 8] = take(8)?.try_into().expect("eight bytes");
                Ok((Value::Float(f64::from_be_bytes(raw)), pos + 9))
            }
            _ => Err(Error::Malformed {
                detail: "metadata uses a reserved or indefinite CBOR simple value",
            }),
        };
    }

    let (argument, pos) = match small {
        0..=23 => (u64::from(small), pos + 1),
        24..=27 => {
            let width = 1 << (small - 24);
            let raw = take(width)?;
            let value = raw.iter().fold(0u64, |acc, &b| acc << 8 | u64::from(b));
            (value, pos + 1 + width)
        }
        _ => {
            return Err(Error::Malformed {
                detail: "metadata uses an indefinite or reserved length",
            })
        }
    };

    match major {
        0 => Ok((Value::Uint(argument), pos)),
        1 => Ok((Value::Negative(argument), pos)),
        2 | 3 => {
            let raw = usize::try_from(argument)
                .ok()
                .and_then(|len| buf.get(pos..pos.checked_add(len)?))
                .ok_or(Error::Truncated {
                    expected: pos.saturating_add(usize::try_from(argument).unwrap_or(usize::MAX)),
                    found: buf.len(),
                })?;
            let value = if major == 2 {
                Value::Bytes(raw.to_vec())
            } else {
                Value::Text(String::from_utf8_lossy(raw).into_owned())
            };
            Ok((value, pos + raw.len()))
        }
        4 => {
            let mut items = Vec::with_capacity(capacity(argument));
            let mut pos = pos;
            for _ in 0..argument {
                let (item, next) = read(buf, pos, depth + 1)?;
                items.push(item);
                pos = next;
            }
            Ok((Value::Array(items), pos))
        }
        5 => {
            let mut entries = Vec::with_capacity(capacity(argument));
            let mut pos = pos;
            for _ in 0..argument {
                let (key, next) = read(buf, pos, depth + 1)?;
                let (value, next) = read(buf, next, depth + 1)?;
                entries.push((key, value));
                pos = next;
            }
            Ok((Value::Map(entries), pos))
        }
        // 6: a tag, whose meaning this reader does not need; the value it tags.
        _ => read(buf, pos, depth + 1),
    }
}

/// Room reserved for a declared count, which the section is untrusted to
/// state truthfully (`SPEC.md` §8): items past it are pushed as they are
/// read, and a count the bytes cannot hold fails at the first item missing.
fn capacity(count: u64) -> usize {
    usize::try_from(count).map_or(64, |n| n.min(64))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_nesting_deeper_than_the_other_readers_do() {
        // 64 arrays around a value put it at depth 64, which is allowed; one
        // more is not, and a hundred would be stack enough to matter.
        let nested = |levels: usize| {
            let mut bytes = vec![0x81; levels];
            bytes.push(0x00);
            bytes
        };
        assert!(decode(&nested(64)).is_ok());
        for levels in [65, 100, 100_000] {
            assert_eq!(
                decode(&nested(levels)),
                Err(Error::Malformed {
                    detail: "metadata is nested too deeply"
                })
            );
        }
        // A tag is a level, as it is in the other readers.
        let mut tagged = vec![0x81; 64];
        tagged.extend([0xc1, 0x00]);
        assert_eq!(
            decode(&tagged),
            Err(Error::Malformed {
                detail: "metadata is nested too deeply"
            })
        );
    }

    #[test]
    fn round_trips_a_long_string() {
        round_trip(Value::Text("x".repeat(300)));
    }

    fn round_trip(value: Value) {
        let encoded = encode(&value);
        assert_eq!(decode(&encoded).unwrap(), value, "bytes {encoded:02x?}");
        assert_eq!(
            decode_canonical(&encoded).unwrap(),
            value,
            "bytes {encoded:02x?}"
        );
    }

    #[test]
    fn round_trips_the_subset() {
        round_trip(Value::Uint(0));
        round_trip(Value::Uint(23));
        round_trip(Value::Uint(24));
        round_trip(Value::Uint(u64::MAX));
        round_trip(Value::Text(String::new()));
        round_trip(Value::Text("tokyo".into()));
        round_trip(Value::Array(vec![]));
        round_trip(Value::Array(vec![Value::Uint(1), Value::Text("a".into())]));
        round_trip(map::<&str>([]));
        round_trip(map([("b", Value::Uint(2)), ("a", Value::Uint(1))]));
    }

    #[test]
    fn round_trips_what_a_reader_meets_beyond_the_subset() {
        round_trip(Value::Negative(0));
        round_trip(Value::Negative(u64::MAX));
        round_trip(Value::Bytes(vec![0, 0xff]));
        round_trip(Value::Bool(false));
        round_trip(Value::Bool(true));
        round_trip(Value::Null);
        for f in [
            0.0,
            -0.0,
            1.5,
            65504.0,
            5.960_464_477_539_063e-8,
            0.1,
            1e300,
            f64::from(0.1f32),
            f64::INFINITY,
            f64::NEG_INFINITY,
            f64::NAN,
        ] {
            round_trip(Value::Float(f));
        }
    }

    #[test]
    fn writes_a_float_in_the_narrowest_width_that_holds_it() {
        assert_eq!(encode(&Value::Float(1.5)), [0xf9, 0x3e, 0x00]);
        assert_eq!(encode(&Value::Float(-0.0)), [0xf9, 0x80, 0x00]);
        assert_eq!(
            encode(&Value::Float(5.960_464_477_539_063e-8)),
            [0xf9, 0x00, 0x01]
        );
        assert_eq!(encode(&Value::Float(f64::NAN)), [0xf9, 0x7e, 0x00]);
        assert_eq!(
            encode(&Value::Float(100_000.0)),
            [0xfa, 0x47, 0xc3, 0x50, 0x00]
        );
        assert_eq!(encode(&Value::Float(0.1))[0], 0xfb);
    }

    #[test]
    fn reads_every_type_as_the_other_readers_do() {
        // {"f": 0.5 as a double, "t": true, "n": null, "u": undefined,
        //  "s": simple(32), "i": -2, "b": h'01', "g": 1(7), "h": 1.5 as a
        //  half, "x": "\xff"} - keys out of order, and 7 in a wider head
        //  than it needs.
        let buf = [
            0xaa, 0x61, b'f', 0xfb, 0x3f, 0xe0, 0, 0, 0, 0, 0, 0, 0x61, b't', 0xf5, 0x61, b'n',
            0xf6, 0x61, b'u', 0xf7, 0x61, b's', 0xf8, 0x20, 0x61, b'i', 0x21, 0x61, b'b', 0x41,
            0x01, 0x61, b'g', 0xc1, 0x18, 0x07, 0x61, b'h', 0xf9, 0x3e, 0x00, 0x61, b'x', 0x61,
            0xff,
        ];
        let value = decode(&buf).unwrap();
        assert_eq!(value.get("f"), Some(&Value::Float(0.5)));
        assert_eq!(value.get("t"), Some(&Value::Bool(true)));
        assert_eq!(value.get("n"), Some(&Value::Null));
        assert_eq!(value.get("u"), Some(&Value::Null));
        assert_eq!(value.get("s"), Some(&Value::Null));
        assert_eq!(value.get("i"), Some(&Value::Negative(1)));
        assert_eq!(value.get("b"), Some(&Value::Bytes(vec![1])));
        assert_eq!(value.get("g"), Some(&Value::Uint(7)));
        assert_eq!(value.get("h"), Some(&Value::Float(1.5)));
        assert_eq!(value.get("x"), Some(&Value::Text("\u{fffd}".into())));
        // Read, but not canonical.
        assert!(matches!(
            decode_canonical(&buf),
            Err(Error::Malformed { .. })
        ));
    }

    #[test]
    fn map_builds_in_canonical_order() {
        // Shorter keys sort first, because ordering is by encoded bytes and the
        // length is part of the head.
        let value = map([("uri", Value::Uint(1)), ("content_hash", Value::Uint(2))]);
        let Value::Map(entries) = &value else {
            panic!("expected a map")
        };
        assert_eq!(entries[0].0.as_text(), Some("uri"));
        assert_eq!(entries[1].0.as_text(), Some("content_hash"));
    }

    #[test]
    fn reads_keys_out_of_canonical_order_and_verify_does_not() {
        // {"b": 1, "a": 2}, which is valid CBOR but not canonical.
        let buf = [0xa2, 0x61, b'b', 0x01, 0x61, b'a', 0x02];
        assert_eq!(decode(&buf).unwrap().get("a"), Some(&Value::Uint(2)));
        assert!(matches!(
            decode_canonical(&buf),
            Err(Error::Malformed { .. })
        ));
    }

    #[test]
    fn takes_a_key_written_twice_at_its_last_value() {
        let buf = [0xa2, 0x61, b'a', 0x01, 0x61, b'a', 0x02];
        assert_eq!(decode(&buf).unwrap().get("a"), Some(&Value::Uint(2)));
        assert!(matches!(
            decode_canonical(&buf),
            Err(Error::Malformed { .. })
        ));
    }

    #[test]
    fn reads_a_non_shortest_integer_and_verify_does_not() {
        // 1 encoded in a one-byte argument instead of inline.
        assert_eq!(decode(&[0x18, 0x01]), Ok(Value::Uint(1)));
        assert!(matches!(
            decode_canonical(&[0x18, 0x01]),
            Err(Error::Malformed { .. })
        ));
        // 1.0 as a double, which a half holds.
        let wide = [0xfb, 0x3f, 0xf0, 0, 0, 0, 0, 0, 0];
        assert_eq!(decode(&wide), Ok(Value::Float(1.0)));
        assert!(decode_canonical(&wide).is_err());
    }

    #[test]
    fn rejects_an_indefinite_length() {
        assert!(matches!(
            decode(&[0x9f, 0xff]),
            Err(Error::Malformed { .. })
        ));
    }

    #[test]
    fn rejects_what_is_not_well_formed() {
        // A reserved argument, a lone break, a reserved simple value, and a
        // simple value below 32 in its two-byte form.
        for buf in [&[0x1c][..], &[0xff], &[0xfc], &[0xf8, 0x14]] {
            assert!(
                matches!(decode(buf), Err(Error::Malformed { .. })),
                "{buf:02x?}"
            );
        }
    }

    #[test]
    fn rejects_trailing_bytes() {
        assert!(matches!(
            decode(&[0x01, 0x01]),
            Err(Error::Malformed { .. })
        ));
    }

    #[test]
    fn rejects_truncation() {
        assert!(matches!(decode(&[0x61]), Err(Error::Truncated { .. })));
        assert!(matches!(decode(&[]), Err(Error::Truncated { .. })));
        assert!(matches!(
            decode(&[0xf9, 0x00]),
            Err(Error::Truncated { .. })
        ));
        assert!(matches!(decode(&[0xf8]), Err(Error::Truncated { .. })));
        assert!(matches!(
            decode(&[0x5b, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
            Err(Error::Truncated { .. })
        ));
        // A count no bytes follow.
        assert!(matches!(
            decode(&[0x9b, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
            Err(Error::Truncated { .. })
        ));
    }
}
