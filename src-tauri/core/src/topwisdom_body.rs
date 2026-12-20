//! TL-410C body encoder — record structures.
//!
//! Derived from the decompiled `SendData.dll`:
//!   `FUN_1800072e0`  absolute move (`0x80`), 35-bit pair
//!   `FUN_180007950`  compact move forms (`0x81`/`0x82`/`0x83`) + `0xc1`/`0xc2`
//!   `FUN_180007470`  bounding box (`0xe3 0x08`) as four 35-bit values
//!   `FUN_180007400`  speed (`0xc5`)
//!
//! and confirmed against a real file exported by AutoLaser 3.5.4
//! (`tests/fixtures/topwisdom/rectangle.out`).
//!
//! # Coordinate representation
//!
//! Millimetres multiplied by 1000, rounded away from zero, emitted as 35-bit
//! values in five 7-bit digits (most significant first). Clamped to
//! +/-100000 mm, matching the `100000000.0` constants in `FUN_180007470`.
//!
//! # Record forms
//!
//! | Form | Size | Layout |
//! |---|---|---|
//! | parameter | 4 | `op id vhi vlo` — value is 14 bits |
//! | feed | 7 | `c5 sub v[5]` — value is 35 bits |
//! | offset (`a0`) | 6 | `a0 v[5]` — value is 35 bits |

/// Coordinates are clamped to this magnitude, in millimetres.
pub const COORD_LIMIT_MM: f64 = 100_000.0;

/// Convert millimetres to the on-wire integer (mm × 1000), rounding away from
/// zero as the vendor encoder does.
pub fn mm_to_units(mm: f64) -> i64 {
    let clamped = mm.clamp(-COORD_LIMIT_MM, COORD_LIMIT_MM);
    if clamped < 0.0 {
        (clamped * 1000.0 - 0.5) as i64
    } else {
        (clamped * 1000.0 + 0.5) as i64
    }
}

/// Encode a value as five 7-bit digits, most significant first (35-bit field).
pub fn encode_5x7(value: i64) -> [u8; 5] {
    let v = value as i32; // the vendor code truncates to int
    [
        ((v >> 28) & 0x7F) as u8,
        ((v >> 21) & 0x7F) as u8,
        ((v >> 14) & 0x7F) as u8,
        ((v >> 7) & 0x7F) as u8,
        (v & 0x7F) as u8,
    ]
}

/// Decode five 7-bit digits back into a signed value.
pub fn decode_5x7(b: &[u8]) -> Option<i64> {
    if b.len() < 5 {
        return None;
    }
    let mut v: u32 = 0;
    for &x in &b[..5] {
        v = (v << 7) | (x & 0x7F) as u32;
    }
    // sign-extend from bit 34
    let signed = ((v << 1) as i32) >> 1;
    Some(signed as i64)
}

/// Encode a value as two 7-bit digits (14-bit field).
pub fn encode_2x7(value: i64) -> [u8; 2] {
    let v = value as i32;
    [((v >> 7) & 0x7F) as u8, (v & 0x7F) as u8]
}

/// Decode two 7-bit digits as a signed 14-bit value.
pub fn decode_2x7(b: &[u8]) -> Option<i64> {
    if b.len() < 2 {
        return None;
    }
    let v = (((b[0] & 0x7F) as i32) << 7) | ((b[1] & 0x7F) as i32);
    let signed = (v << 18) >> 18;
    Some(signed as i64)
}

/// Opcodes, with the role each plays in the record stream.
pub mod op {
    /// Absolute move, both axes as 35-bit fields.
    pub const MOVE_FULL: u8 = 0x80;
    /// Absolute move, both axes as 14-bit fields.
    pub const MOVE_XY_SHORT: u8 = 0x81;
    /// Absolute move, X only (14-bit).
    pub const MOVE_X_SHORT: u8 = 0x82;
    /// Absolute move, Y only (14-bit).
    pub const MOVE_Y_SHORT: u8 = 0x83;
    /// Flagged offset record, 35-bit value. Also `0x80 | 0x40`.
    pub const OFFSET: u8 = 0xa0;
    /// Flag bit; a flagged move shares `0xc0` with a parameter record.
    pub const FLAG_BIT: u8 = 0x40;
    /// Path “cut” bit on compact moves in the circle+triangle sample (`0x81`→`0xa1`).
    pub const PATH_FLAG_20: u8 = 0x20;
    /// Parameter record family — 4 bytes: `op id vhi vlo`.
    pub const PARAM: u8 = 0xc0;
    /// Power, 14-bit scale (full scale `0x3fff`).
    pub const POWER: u8 = 0xc1;
    /// Secondary power.
    pub const POWER2: u8 = 0xc2;
    /// Flag / enable parameter.
    pub const FLAG_PARAM: u8 = 0xc3;
    /// Feed record — 7 bytes: `c5 sub v[5]`.
    pub const FEED: u8 = 0xc5;
    /// Indexed machine parameter — 3 bytes: `e0 id lo`.
    pub const E_PARAM: u8 = 0xe0;
    /// Section marker — 2 bytes.
    pub const MARKER: u8 = 0xe2;
    /// Configuration block with a sub-opcode.
    pub const CONFIG: u8 = 0xe3;
    /// Axis extent sub-record under `CONFIG`.
    pub const CONFIG_AXIS: u8 = 0x01;
    /// Axis selector for the extent record.
    pub const AXIS_X: u8 = 0x00;
    /// Axis selector for the extent record.
    pub const AXIS_Y: u8 = 0x01;
}

/// Build a 9-byte axis-extent record: `e3 01 axis 02 value[5]`.
///
/// This is where drawing geometry lives — see `FORMAT-out.md` section 4D.
/// Values use the calibrated 2000 units/mm scale (see `EXTENT_UNITS_PER_MM`).
pub fn axis_extent(axis: u8, mm: f64) -> Vec<u8> {
    let mut out = Vec::with_capacity(9);
    out.push(op::CONFIG);
    out.push(op::CONFIG_AXIS);
    out.push(axis);
    out.push(0x02);
    out.extend_from_slice(&encode_5x7(mm_to_extent_units(mm)));
    out
}

/// One axis extent read back from a file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AxisExtent {
    /// `AXIS_X` or `AXIS_Y`.
    pub axis: u8,
    /// Value in wire units (mm x 1000).
    pub units: i64,
}

/// Wire-unit meaning for the axis-extent records.
///
/// The records hold `+v` and `-v`, where `v = width_mm * 1000`. Calibrated on a
/// square drawn at exactly 69 mm: its records run `-69000 .. +69000`, and
/// `69000 / 69 = 1000`.
///
/// The two readings below produce identical bytes, which is why this is easy to
/// get backwards:
///
/// | Reading | v | span | Result |
/// |---|---|---|---|
/// | v is the width, 1000/mm | 69000 | - | 69 mm |
/// | v is a corner offset, 2000/mm | 69000 | 138000 | 69 mm |
///
/// So `v / 1000` is the **width**, and `v / 2000` is the **half-width** (corner
/// offset from centre). This matches `mm_to_units` (1000/mm) used by the move
/// encoders, so no separate scale is needed.
pub const EXTENT_UNITS_PER_MM: i64 = 1000;

/// Convert an extent value (wire units) to the drawn dimension in millimetres.
pub fn extent_units_to_mm(units: i64) -> f64 {
    units as f64 / EXTENT_UNITS_PER_MM as f64
}

/// Convert a drawn dimension in millimetres to extent wire units.
pub fn mm_to_extent_units(mm: f64) -> i64 {
    let v = mm * EXTENT_UNITS_PER_MM as f64;
    if v < 0.0 {
        (v - 0.5) as i64
    } else {
        (v + 0.5) as i64
    }
}

impl AxisExtent {
    /// The drawn dimension in millimetres.
    ///
    /// For a 69 mm square this returns 69.0, matching what AutoLaser displays.
    pub fn mm(&self) -> f64 {
        extent_units_to_mm(self.units)
    }

    /// The corner offset from centre, in millimetres (half of `mm()`).
    pub fn half_mm(&self) -> f64 {
        self.mm() / 2.0
    }
}

/// Scan a file body for axis-extent records.
///
/// This is a best-effort walk: the body is not fully delimited yet, so records
/// are found by scanning rather than by strict sequential parsing.
pub fn find_axis_extents(body: &[u8]) -> Vec<AxisExtent> {
    let mut out = Vec::new();
    let mut i = 0;
    while i + 9 <= body.len() {
        if body[i] == op::CONFIG && body[i + 1] == op::CONFIG_AXIS {
            if let Some(v) = decode_5x7(&body[i + 4..i + 9]) {
                out.push(AxisExtent { axis: body[i + 2], units: v });
            }
            i += 9;
            continue;
        }
        i += 1;
    }
    out
}

/// One delimited span in an AutoLaser rectangle/square scaffold body.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScaffoldSpan {
    pub at: usize,
    pub kind: ScaffoldKind,
    pub len: usize,
}

/// Sequential record kinds for [`walk_rect_scaffold_body`].
///
/// Lengths are empirical from `rectangle.out` / `square69.out` (identical
/// skeleton). `E303` is an opaque blob until `dd 00 00`. Inner `e0 12` is not
/// a standalone 3-byte `e0`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScaffoldKind {
    E3Axis,
    Pad9,
    E303,
    Dd,
    D1,
    E0(u8),
    E305,
    Cd,
    C3,
    Feed,
    Param,
    /// All-zero `0x80` (11 B) in the scaffold tail — not design geometry.
    MoveFullZero,
    /// All-zero `0x82` (3 B).
    MoveXZero,
    /// `a0` + two 5-byte fields (11 B).
    A0Pair,
    MarkerEnd,
}

fn e0_scaffold_len(id: u8) -> Option<usize> {
    Some(match id {
        0x00 => 3,
        0x04 => 16,
        0x05 => 12,
        0x06 | 0x07 | 0x08 | 0x09 | 0x0C => 7,
        0x0A | 0x0B | 0x0E => 3,
        0x11 => 10,
        0x16 => 23,
        _ => return None,
    })
}

/// Strict sequential walk of a 394-byte AutoLaser rect/square body.
///
/// Returns `Err` if the skeleton does not match (e.g. incomplete generated
/// files). Both vendor fixtures yield the same [`ScaffoldKind`] sequence.
pub fn walk_rect_scaffold_body(body: &[u8]) -> Result<Vec<ScaffoldSpan>, String> {
    let mut out = Vec::new();
    let mut i = 0;
    let n = body.len();
    let take = |i: &mut usize, kind: ScaffoldKind, len: usize, out: &mut Vec<ScaffoldSpan>| -> Result<(), String> {
        if *i + len > n {
            return Err(format!(
                "short {kind:?} at 0x{:04x} need {len} have {}",
                *i,
                n - *i
            ));
        }
        out.push(ScaffoldSpan {
            at: *i,
            kind,
            len,
        });
        *i += len;
        Ok(())
    };

    for _ in 0..4 {
        if i + 2 > n || body[i] != op::CONFIG || body[i + 1] != op::CONFIG_AXIS {
            return Err(format!("expected e3 01 at 0x{i:04x}"));
        }
        take(&mut i, ScaffoldKind::E3Axis, 9, &mut out)?;
    }
    if i + 9 > n || body[i..i + 9].iter().any(|&b| b != 0) {
        return Err(format!("expected 9-byte pad at 0x{i:04x}"));
    }
    take(&mut i, ScaffoldKind::Pad9, 9, &mut out)?;
    if i + 2 > n || body[i] != op::CONFIG || body[i + 1] != 0x03 {
        return Err(format!("expected e3 03 at 0x{i:04x}"));
    }
    let dd = body[i..]
        .windows(3)
        .position(|w| w == [0xDD, 0x00, 0x00])
        .ok_or_else(|| "e3 03: no dd 00 00".to_string())?;
    take(&mut i, ScaffoldKind::E303, dd, &mut out)?;

    while i < n && (body[i] == 0xDD || body[i] == 0xD1) {
        if body[i] == 0xDD {
            take(&mut i, ScaffoldKind::Dd, 3, &mut out)?;
        } else {
            take(&mut i, ScaffoldKind::D1, 2, &mut out)?;
        }
    }
    while i + 1 < n && body[i] == op::E_PARAM {
        let id = body[i + 1];
        let len = e0_scaffold_len(id).ok_or_else(|| format!("unknown e0 0x{id:02X} at 0x{i:04x}"))?;
        take(&mut i, ScaffoldKind::E0(id), len, &mut out)?;
        if id == 0x0B {
            break;
        }
    }
    while i + 8 <= n && body[i] == op::CONFIG && body[i + 1] == 0x05 {
        take(&mut i, ScaffoldKind::E305, 8, &mut out)?;
    }
    if i < n && body[i] == 0xCD {
        take(&mut i, ScaffoldKind::Cd, 3, &mut out)?;
    }
    while i + 1 < n && body[i] == op::E_PARAM {
        let id = body[i + 1];
        let len = e0_scaffold_len(id).ok_or_else(|| format!("unknown e0 0x{id:02X} at 0x{i:04x}"))?;
        take(&mut i, ScaffoldKind::E0(id), len, &mut out)?;
    }
    if i < n && body[i] == op::FLAG_PARAM {
        take(&mut i, ScaffoldKind::C3, 3, &mut out)?;
    }
    while i + 7 <= n && body[i] == op::FEED {
        take(&mut i, ScaffoldKind::Feed, 7, &mut out)?;
    }
    while i + 4 <= n && body[i] == op::PARAM {
        take(&mut i, ScaffoldKind::Param, 4, &mut out)?;
    }
    if i + 11 <= n && body[i] == op::MOVE_FULL {
        take(&mut i, ScaffoldKind::MoveFullZero, 11, &mut out)?;
    }
    if i + 3 <= n && body[i] == op::MOVE_X_SHORT {
        take(&mut i, ScaffoldKind::MoveXZero, 3, &mut out)?;
    }
    while i + 11 <= n && body[i] == op::OFFSET {
        take(&mut i, ScaffoldKind::A0Pair, 11, &mut out)?;
    }
    if i + 2 <= n && body[i] == op::MARKER && body[i + 1] == 0x02 {
        take(&mut i, ScaffoldKind::MarkerEnd, 2, &mut out)?;
    }
    if i + 1 < n && body[i] == op::E_PARAM {
        let id = body[i + 1];
        let len = e0_scaffold_len(id).ok_or_else(|| format!("unknown e0 0x{id:02X} at 0x{i:04x}"))?;
        take(&mut i, ScaffoldKind::E0(id), len, &mut out)?;
    }
    if i != n {
        return Err(format!(
            "scaffold walk leftover at 0x{i:04x} of {n} (next {:02x?})",
            body.get(i..i.saturating_add(8).min(n))
        ));
    }
    Ok(out)
}

/// Error from scaffold reskin helpers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScaffoldError {
    /// Body shorter than the four leading `e3 01` extent records.
    TooShort,
    /// Leading extents are not a ±symmetric square (X abs ≠ Y abs).
    NotSquareScaffold,
    /// Leading extents missing ±X/±Y pair.
    BadExtents,
}

impl std::fmt::Display for ScaffoldError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ScaffoldError::TooShort => write!(f, "scaffold body too short for e3 01 extents"),
            ScaffoldError::NotSquareScaffold => {
                write!(f, "scaffold leading extents are not a ±symmetric square")
            }
            ScaffoldError::BadExtents => {
                write!(f, "scaffold leading extents are not a ±X/±Y pair")
            }
        }
    }
}

/// On-disk AutoLaser rectangle fixture (XOR'd) — preferred job scaffold (distinct X/Y).
pub const EMBEDDED_RECTANGLE_OUT: &[u8] =
    include_bytes!("../tests/fixtures/topwisdom/rectangle.out");

/// On-disk AutoLaser 69 mm square fixture (XOR'd).
pub const EMBEDDED_SQUARE69_OUT: &[u8] =
    include_bytes!("../tests/fixtures/topwisdom/square69.out");

/// Rebuild a panel-ready centred square from a known AutoLaser body scaffold.
///
/// Live panel preview ignores our minimal `e3 08` + one-sided `e3 01` + `0x81`
/// move files (SMOKE blank). Real AutoLaser drawings start with four ±`e3 01`
/// extents, then a large `e3`/`e0`/`c5`/`c0`/`a0` config block — no path moves
/// required for the preview. This clones that scaffold and rewrites every copy
/// of the old ±extent 5-byte fields to the new size.
///
/// `size_mm` is the full drawn width (= height). Use a square fixture such as
/// `square69.out` as `scaffold_body`.
pub fn reskin_square_scaffold(scaffold_body: &[u8], size_mm: f64) -> Result<Vec<u8>, ScaffoldError> {
    if scaffold_body.len() < 36 {
        return Err(ScaffoldError::TooShort);
    }
    let extents = find_axis_extents(&scaffold_body[..36]);
    if extents.len() < 4 {
        return Err(ScaffoldError::TooShort);
    }
    let x_abs = extents
        .iter()
        .find(|e| e.axis == op::AXIS_X)
        .map(|e| e.units.unsigned_abs());
    let y_abs = extents
        .iter()
        .find(|e| e.axis == op::AXIS_Y)
        .map(|e| e.units.unsigned_abs());
    match (x_abs, y_abs) {
        (Some(x), Some(y)) if x == y && x > 0 => {}
        _ => return Err(ScaffoldError::NotSquareScaffold),
    }
    reskin_rect_scaffold(scaffold_body, size_mm, size_mm)
}

/// Rebuild a panel-ready centred rectangle from an AutoLaser body scaffold.
///
/// Prefer [`EMBEDDED_RECTANGLE_OUT`] (distinct X/Y extent blobs). Rewrites the
/// four leading ±`e3 01` records, then every remaining copy of the old ±extent
/// 5-byte fields (a0 / e0 duplicates).
pub fn reskin_rect_scaffold(
    scaffold_body: &[u8],
    width_mm: f64,
    height_mm: f64,
) -> Result<Vec<u8>, ScaffoldError> {
    if scaffold_body.len() < 36 {
        return Err(ScaffoldError::TooShort);
    }
    let head = &scaffold_body[..36];
    let extents = find_axis_extents(head);
    if extents.len() < 4 {
        return Err(ScaffoldError::TooShort);
    }
    let mut old_x: Option<u64> = None;
    let mut old_y: Option<u64> = None;
    for e in extents.iter().take(4) {
        let abs = e.units.unsigned_abs();
        if abs == 0 {
            return Err(ScaffoldError::BadExtents);
        }
        match e.axis {
            op::AXIS_X => {
                if let Some(v) = old_x {
                    if v != abs {
                        return Err(ScaffoldError::BadExtents);
                    }
                } else {
                    old_x = Some(abs);
                }
            }
            op::AXIS_Y => {
                if let Some(v) = old_y {
                    if v != abs {
                        return Err(ScaffoldError::BadExtents);
                    }
                } else {
                    old_y = Some(abs);
                }
            }
            _ => return Err(ScaffoldError::BadExtents),
        }
    }
    let (old_x, old_y) = match (old_x, old_y) {
        (Some(x), Some(y)) => (x as i64, y as i64),
        _ => return Err(ScaffoldError::BadExtents),
    };

    let new_x = mm_to_extent_units(width_mm).unsigned_abs() as i64;
    let new_y = mm_to_extent_units(height_mm).unsigned_abs() as i64;
    let mut out = scaffold_body.to_vec();

    // Leading four records: +X +Y -X -Y (AutoLaser order).
    patch_extent_record(&mut out, 0, op::AXIS_X, new_x)?;
    patch_extent_record(&mut out, 9, op::AXIS_Y, new_y)?;
    patch_extent_record(&mut out, 18, op::AXIS_X, -new_x)?;
    patch_extent_record(&mut out, 27, op::AXIS_Y, -new_y)?;

    // Remaining body: replace old ±extent blobs (a0 / duplicated geometry).
    // When old_x == old_y, one replace covers both axes — fine if new_x == new_y;
    // if new sizes differ, prefer a rectangle scaffold (old_x != old_y).
    if old_x == old_y && new_x != new_y {
        return Err(ScaffoldError::BadExtents);
    }
    if old_x == old_y {
        replace_5byte_blob(&mut out[36..], &encode_5x7(old_x), &encode_5x7(new_x));
        replace_5byte_blob(&mut out[36..], &encode_5x7(-old_x), &encode_5x7(-new_x));
    } else {
        replace_5byte_blob(&mut out[36..], &encode_5x7(old_x), &encode_5x7(new_x));
        replace_5byte_blob(&mut out[36..], &encode_5x7(-old_x), &encode_5x7(-new_x));
        replace_5byte_blob(&mut out[36..], &encode_5x7(old_y), &encode_5x7(new_y));
        replace_5byte_blob(&mut out[36..], &encode_5x7(-old_y), &encode_5x7(-new_y));
    }
    Ok(out)
}

fn patch_extent_record(
    body: &mut [u8],
    at: usize,
    axis: u8,
    units: i64,
) -> Result<(), ScaffoldError> {
    if at + 9 > body.len() {
        return Err(ScaffoldError::TooShort);
    }
    if body[at] != op::CONFIG || body[at + 1] != op::CONFIG_AXIS || body[at + 2] != axis {
        return Err(ScaffoldError::BadExtents);
    }
    body[at + 4..at + 9].copy_from_slice(&encode_5x7(units));
    Ok(())
}

fn replace_5byte_blob(haystack: &mut [u8], from: &[u8; 5], to: &[u8; 5]) {
    let mut i = 0;
    while i + 5 <= haystack.len() {
        if &haystack[i..i + 5] == from.as_slice() {
            haystack[i..i + 5].copy_from_slice(to);
            i += 5;
        } else {
            i += 1;
        }
    }
}

/// Zero cut-power `c0` table entries known to carry ~20 % scale in AutoLaser exports.
///
/// Ids `1`, `2`, `0x15`..=`0x18` read `3276` (~20 % of `0x3FFF`) in the fixtures.
/// Leaves structural params (e.g. id `4`) untouched. Also zeros both `c5` feed
/// values so panel Speed/Power default safe until the job path learns real feeds.
pub fn sanitize_scaffold_cut_params(body: &mut [u8]) {
    let mut i = 0;
    while i < body.len() {
        if body[i] == op::PARAM && i + 4 <= body.len() {
            let id = body[i + 1];
            if matches!(id, 0x01 | 0x02 | 0x15 | 0x16 | 0x17 | 0x18) {
                body[i + 2] = 0;
                body[i + 3] = 0;
            }
            i += 4;
            continue;
        }
        if body[i] == op::FEED && i + 7 <= body.len() {
            body[i + 2..i + 7].copy_from_slice(&encode_5x7(0));
            i += 7;
            continue;
        }
        i += 1;
    }
}

/// Optional cut params after [`sanitize_scaffold_cut_params`].
///
/// Default job path keeps these at zero (safe). Pass non-zero only when the
/// caller intentionally maps layer S/F into the scaffold `c0`/`c5` slots.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ScaffoldCutParams {
    /// 14-bit power written into `c0` ids 1/2/0x15..=0x18 (0 = off).
    /// Non-zero values match AutoLaser scale; **untested with tube on** (no chiller).
    /// Ids 1 / 0x15 / 0x17 use this value; ids 2 / 0x16 / 0x18 use
    /// [`Self::power_14bit_ch2`] when `Some`.
    pub power_14bit: i64,
    /// Alternate 14-bit power for `c0` ids 2 / 0x16 / 0x18 (`None` → same as
    /// [`Self::power_14bit`]). Tzoutput layer A is 3276 / 4915 (20 % / 30 %).
    pub power_14bit_ch2: Option<i64>,
    /// `c5` sub=2 value (0 = idle-ish / unset).
    pub feed_sub2: i64,
    /// `c5` sub=4 value (fixtures use 100000 ≈ 100 mm scale).
    pub feed_sub4: i64,
}

impl ScaffoldCutParams {
    fn power_ch1(self) -> i64 {
        self.power_14bit.clamp(0, 0x3FFF)
    }

    fn power_ch2(self) -> i64 {
        self.power_14bit_ch2.unwrap_or(self.power_14bit).clamp(0, 0x3FFF)
    }
}

/// Write cut params into existing `c0`/`c5` slots (structure must already exist).
pub fn apply_scaffold_cut_params(body: &mut [u8], cut: ScaffoldCutParams) {
    let pow_a = encode_2x7(cut.power_ch1());
    let pow_b = encode_2x7(cut.power_ch2());
    let f2 = encode_5x7(cut.feed_sub2);
    let f4 = encode_5x7(cut.feed_sub4);
    let mut i = 0;
    while i < body.len() {
        if body[i] == op::PARAM && i + 4 <= body.len() {
            let id = body[i + 1];
            if matches!(id, 0x01 | 0x15 | 0x17) {
                body[i + 2..i + 4].copy_from_slice(&pow_a);
            } else if matches!(id, 0x02 | 0x16 | 0x18) {
                body[i + 2..i + 4].copy_from_slice(&pow_b);
            }
            i += 4;
            continue;
        }
        if body[i] == op::FEED && i + 7 <= body.len() {
            let sub = body[i + 1];
            if sub == 0x02 {
                body[i + 2..i + 7].copy_from_slice(&f2);
            } else if sub == 0x04 {
                body[i + 2..i + 7].copy_from_slice(&f4);
            }
            i += 7;
            continue;
        }
        i += 1;
    }
}

/// One path record from AutoLaser circle/triangle `.out` (see FORMAT-out §4F).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathOp {
    /// `0x80` + two 35-bit fields (absolute XY, µm).
    AbsXy { x: i64, y: i64 },
    /// `0x81` / `0xa1` + two 14-bit fields (relative XY). `flag20` → `0xa1`.
    RelXy { dx: i64, dy: i64, flag20: bool },
    /// `0x82` / `0xa2` + 14-bit X (relative).
    RelX { dx: i64, flag20: bool },
    /// `0x83` / `0xa3` + 14-bit Y (relative).
    RelY { dy: i64, flag20: bool },
    /// `0xa0` + two 35-bit fields (11 B hatch/pair form in this sample).
    PairA0 { a: i64, b: i64 },
}

/// Encode one [`PathOp`] (writer sketch; not on the default job path).
pub fn encode_path_op(op: PathOp) -> Vec<u8> {
    match op {
        PathOp::AbsXy { x, y } => {
            let mut o = vec![self::op::MOVE_FULL];
            o.extend_from_slice(&encode_5x7(x));
            o.extend_from_slice(&encode_5x7(y));
            o
        }
        PathOp::RelXy { dx, dy, flag20 } => {
            let mut o = vec![self::op::MOVE_XY_SHORT | if flag20 { self::op::PATH_FLAG_20 } else { 0 }];
            o.extend_from_slice(&encode_2x7(dx));
            o.extend_from_slice(&encode_2x7(dy));
            o
        }
        PathOp::RelX { dx, flag20 } => {
            let mut o = vec![self::op::MOVE_X_SHORT | if flag20 { self::op::PATH_FLAG_20 } else { 0 }];
            o.extend_from_slice(&encode_2x7(dx));
            o
        }
        PathOp::RelY { dy, flag20 } => {
            let mut o = vec![self::op::MOVE_Y_SHORT | if flag20 { self::op::PATH_FLAG_20 } else { 0 }];
            o.extend_from_slice(&encode_2x7(dy));
            o
        }
        PathOp::PairA0 { a, b } => {
            let mut o = vec![self::op::OFFSET];
            o.extend_from_slice(&encode_5x7(a));
            o.extend_from_slice(&encode_5x7(b));
            o
        }
    }
}

/// Decode a contiguous path slice. Must consume `buf` fully.
pub fn decode_path_ops(buf: &[u8]) -> Result<Vec<PathOp>, String> {
    let mut i = 0;
    let mut out = Vec::new();
    while i < buf.len() {
        let code = buf[i];
        let rec = match code {
            self::op::MOVE_FULL if i + 11 <= buf.len() => {
                let x = decode_5x7(&buf[i + 1..i + 6]).ok_or("bad 0x80 x")?;
                let y = decode_5x7(&buf[i + 6..i + 11]).ok_or("bad 0x80 y")?;
                i += 11;
                PathOp::AbsXy { x, y }
            }
            self::op::OFFSET if i + 11 <= buf.len() => {
                let a = decode_5x7(&buf[i + 1..i + 6]).ok_or("bad 0xa0 a")?;
                let b = decode_5x7(&buf[i + 6..i + 11]).ok_or("bad 0xa0 b")?;
                i += 11;
                PathOp::PairA0 { a, b }
            }
            x if x == self::op::MOVE_XY_SHORT || x == (self::op::MOVE_XY_SHORT | self::op::PATH_FLAG_20) => {
                if i + 5 > buf.len() {
                    return Err("short 0x81/a1".into());
                }
                let dx = decode_2x7(&buf[i + 1..i + 3]).ok_or("bad xy dx")?;
                let dy = decode_2x7(&buf[i + 3..i + 5]).ok_or("bad xy dy")?;
                i += 5;
                PathOp::RelXy {
                    dx,
                    dy,
                    flag20: x & self::op::PATH_FLAG_20 != 0,
                }
            }
            x if x == self::op::MOVE_X_SHORT || x == (self::op::MOVE_X_SHORT | self::op::PATH_FLAG_20) => {
                if i + 3 > buf.len() {
                    return Err("short 0x82/a2".into());
                }
                let dx = decode_2x7(&buf[i + 1..i + 3]).ok_or("bad x dx")?;
                i += 3;
                PathOp::RelX {
                    dx,
                    flag20: x & self::op::PATH_FLAG_20 != 0,
                }
            }
            x if x == self::op::MOVE_Y_SHORT || x == (self::op::MOVE_Y_SHORT | self::op::PATH_FLAG_20) => {
                if i + 3 > buf.len() {
                    return Err("short 0x83/a3".into());
                }
                let dy = decode_2x7(&buf[i + 1..i + 3]).ok_or("bad y dy")?;
                i += 3;
                PathOp::RelY {
                    dy,
                    flag20: x & self::op::PATH_FLAG_20 != 0,
                }
            }
            other => {
                return Err(format!(
                    "path decode stop at 0x{i:x} opcode 0x{other:02x} leftover {}",
                    buf.len() - i
                ));
            }
        };
        out.push(rec);
    }
    Ok(out)
}

pub fn encode_path_ops(ops: &[PathOp]) -> Vec<u8> {
    ops.iter().flat_map(|o| encode_path_op(*o)).collect()
}

/// Signed 14-bit compact-move range (`0x81`/`0x82`/`0x83`).
///
/// Longer polyline edges are **subdivided** into Rel14 steps (Tzoutput triangle
/// outline). A mid-path `0x80` Abs jump alone is not cut-flagged — panel Range
/// then falls back to the job extents box (see kizamu.out Range failure).
pub const REL14_LIMIT: i64 = 0x1FFF;

/// Compact-move flag style.
///
/// - **Curve** (circle): every Rel gets `0x20` → `0xa1`/`0xa2`/`0xa3` (Tzoutput layer A).
/// - **Line** (triangle/polyline): pure axis Rel keeps `0x20` (`0xa2`/`0xa3`); diagonal
///   RelXy stays unflagged `0x81` (Tzoutput layer B outline).
fn push_one_compact(ops: &mut Vec<PathOp>, cur: &mut (i64, i64), p: (i64, i64), curve: bool) {
    let dx = p.0 - cur.0;
    let dy = p.1 - cur.1;
    if dx == 0 && dy == 0 {
        return;
    }
    debug_assert!(dx.abs() <= REL14_LIMIT && dy.abs() <= REL14_LIMIT);
    if dy == 0 {
        ops.push(PathOp::RelX {
            dx,
            flag20: true,
        });
    } else if dx == 0 {
        ops.push(PathOp::RelY {
            dy,
            flag20: true,
        });
    } else {
        ops.push(PathOp::RelXy {
            dx,
            dy,
            flag20: curve,
        });
    }
    *cur = p;
}

fn push_compact_or_abs(ops: &mut Vec<PathOp>, cur: &mut (i64, i64), p: (i64, i64), curve: bool) {
    let dx = p.0 - cur.0;
    let dy = p.1 - cur.1;
    if dx == 0 && dy == 0 {
        return;
    }
    let steps_x = if dx.abs() <= REL14_LIMIT {
        1
    } else {
        (dx.abs() + REL14_LIMIT - 1) / REL14_LIMIT
    };
    let steps_y = if dy.abs() <= REL14_LIMIT {
        1
    } else {
        (dy.abs() + REL14_LIMIT - 1) / REL14_LIMIT
    };
    let steps = steps_x.max(steps_y).max(1);
    if steps == 1 {
        push_one_compact(ops, cur, p, curve);
        return;
    }
    let origin = *cur;
    for i in 1..=steps {
        let nx = origin.0 + dx * i / steps;
        let ny = origin.1 + dy * i / steps;
        push_one_compact(ops, cur, (nx, ny), curve);
    }
    // Integer division can leave a 1 µm shortfall — snap to exact endpoint.
    if *cur != p {
        push_one_compact(ops, cur, p, curve);
    }
}

/// Relative polyline after an absolute start (vendor emits `0x82 00 00` next).
///
/// `pts` are absolute µm after the start point (not including start).
/// `curve=true` → circle style (all compact `0x20`); `false` → line style
/// (`0xa2`/`0x81` like Tzoutput triangle outline).
pub fn polyline_path_ops(start: (i64, i64), pts: &[(i64, i64)], curve: bool) -> Vec<PathOp> {
    let mut ops = vec![
        PathOp::AbsXy {
            x: start.0,
            y: start.1,
        },
        PathOp::RelX {
            dx: 0,
            flag20: false,
        },
    ];
    let mut cur = start;
    for &p in pts {
        push_compact_or_abs(&mut ops, &mut cur, p, curve);
    }
    ops
}

/// AutoLaser axis-aligned outline (100×50 rect sweep): `0x80` + pad `0x82 00 00`
/// then `0xa0` absolute corner waypoints — **no** cut-flagged Rel14 `0xa1`/`0xa2`.
pub fn polyline_abs_a0_path_ops(start: (i64, i64), pts: &[(i64, i64)]) -> Vec<PathOp> {
    let mut ops = Vec::with_capacity(2 + pts.len());
    ops.push(PathOp::AbsXy {
        x: start.0,
        y: start.1,
    });
    ops.push(PathOp::RelX {
        dx: 0,
        flag20: false,
    });
    for &(a, b) in pts {
        ops.push(PathOp::PairA0 { a, b });
    }
    ops
}

/// True when every step shares X or Y with the previous point (HV edges only).
pub fn polyline_is_axis_aligned(start: (i64, i64), pts: &[(i64, i64)]) -> bool {
    if pts.is_empty() {
        return false;
    }
    let mut cur = start;
    for &p in pts {
        if p.0 != cur.0 && p.1 != cur.1 {
            return false;
        }
        cur = p;
    }
    true
}

/// Bytes for [`polyline_path_ops`].
pub fn encode_rel_polyline(start: (i64, i64), pts: &[(i64, i64)], flag20: bool) -> Vec<u8> {
    encode_path_ops(&polyline_path_ops(start, pts, flag20))
}

/// One hatch scanline: `0x80` start + `0xa0` end (absolute µm).
pub fn hatch_segment_ops(x0: i64, y0: i64, x1: i64, y1: i64) -> [PathOp; 2] {
    [
        PathOp::AbsXy { x: x0, y: y0 },
        PathOp::PairA0 { a: x1, b: y1 },
    ]
}

/// Engrave / fill hatch (`base-rectnagle-engrave` + Tzoutput layer B).
///
/// First scanline: `80` + pad `82 00 00` + `a0`. Later lines: `80` + `a0` only.
/// Horizontal segs are stored L→R (AutoLaser X-unidirectional).
pub fn hatch_path_ops(segs: &[(i64, i64, i64, i64)]) -> Vec<PathOp> {
    let mut out = Vec::with_capacity(segs.len() * 3);
    for (i, &(mut x0, y0, mut x1, y1)) in segs.iter().enumerate() {
        if y0 == y1 && x0 > x1 {
            std::mem::swap(&mut x0, &mut x1);
        }
        out.push(PathOp::AbsXy { x: x0, y: y0 });
        if i == 0 {
            out.push(PathOp::RelX {
                dx: 0,
                flag20: false,
            });
        }
        out.push(PathOp::PairA0 { a: x1, b: y1 });
    }
    out
}

/// Walk Abs/Rel/`0xa0` ops into absolute µm.
///
/// `PairA0` is treated as an absolute waypoint (vendor rect outlines and hatch
/// segment ends both store absolute µm in the two 35-bit fields).
pub fn reconstruct_path_xy(ops: &[PathOp]) -> Vec<(i64, i64)> {
    let mut x = 0i64;
    let mut y = 0i64;
    let mut out = Vec::new();
    for op in ops {
        match *op {
            PathOp::AbsXy { x: ax, y: ay } => {
                x = ax;
                y = ay;
                out.push((x, y));
            }
            PathOp::RelXy { dx, dy, .. } => {
                x += dx;
                y += dy;
                out.push((x, y));
            }
            PathOp::RelX { dx, .. } => {
                x += dx;
                out.push((x, y));
            }
            PathOp::RelY { dy, .. } => {
                y += dy;
                out.push((x, y));
            }
            PathOp::PairA0 { a, b } => {
                x = a;
                y = b;
                out.push((x, y));
            }
        }
    }
    out
}

/// Insert absolute path moves just before the body `e2 02` section end (if present).
///
/// **Not used by the default job path.** Prefer [`encode_rel_polyline`] / [`PathOp`]
/// against the circle-triangle fixture. Keep this helper for experiments only.
pub fn insert_path_moves_before_section_end(body: &mut Vec<u8>, pts_mm: &[(f64, f64)]) {
    if pts_mm.is_empty() {
        return;
    }
    let mut path = Vec::new();
    for &(x, y) in pts_mm {
        path.extend(absolute_move(x, y, false));
    }
    if let Some(at) = body.windows(2).position(|w| w == [op::MARKER, 0x02]) {
        body.splice(at..at, path);
    } else {
        body.extend(path);
    }
}

/// Body terminator after the last layer path (`e2 02 e0 00 d0` in Tzoutput).
pub const BODY_SECTION_END: [u8; 5] = [0xE2, 0x02, 0xE0, 0x00, 0xD0];

/// Per-layer `cd` / `e0 11` / `c5` / `c0` table (see FORMAT-out §4F).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LayerHeaderSpec {
    /// `cd 01 <sub>` — Cut `0`, Engrave `2` (Tzoutput / Tzoutput-v2).
    pub cd_sub: u8,
    /// Eight bytes after `e0 11`.
    pub e0_11: [u8; 8],
    pub cut: ScaffoldCutParams,
}

/// Tzoutput layer A (circle outline): 100000 / 100000 feed, 20 % / 30 % power.
pub fn tzoutput_layer_a_header() -> LayerHeaderSpec {
    LayerHeaderSpec {
        cd_sub: 0,
        e0_11: [0x00, 0x01, 0x00, 0x7F, 0x00, 0x00, 0x00, 0x00],
        cut: ScaffoldCutParams {
            power_14bit: 3276,
            power_14bit_ch2: Some(4915),
            feed_sub2: 100_000,
            feed_sub4: 100_000,
        },
    }
}

/// Tzoutput-v2 orange follow-on (AutoLaser Layer 9 Cut, Work tab 69 % / 50).
/// `e0 11` includes vendor `0x66` at byte 5 (not produced by [`crate::topwisdom_geom::e0_11_for_layer`]).
pub fn tzoutput_v2_orange_header() -> LayerHeaderSpec {
    LayerHeaderSpec {
        cd_sub: 0,
        e0_11: [0x00, 0x08, 0x00, 0x00, 0x00, 0x66, 0x00, 0x7F],
        cut: ScaffoldCutParams {
            power_14bit: 6881,
            power_14bit_ch2: Some(11304),
            feed_sub2: 50_000,
            feed_sub4: 100_000,
        },
    }
}

/// Tzoutput layer B (triangle + fill): 300000 / 300000 feed, 0 % / 20 % power.
pub fn tzoutput_layer_b_header() -> LayerHeaderSpec {
    LayerHeaderSpec {
        cd_sub: 2,
        e0_11: [0x00, 0x03, 0x00, 0x00, 0x00, 0x7F, 0x00, 0x00],
        cut: ScaffoldCutParams {
            power_14bit: 0,
            power_14bit_ch2: Some(3276),
            feed_sub2: 300_000,
            feed_sub4: 300_000,
        },
    }
}

/// `c0` id order matching AutoLaser rect / Tzoutput tables.
pub fn encode_c0_power_table(cut: ScaffoldCutParams) -> Vec<u8> {
    let a = encode_2x7(cut.power_ch1());
    let b = encode_2x7(cut.power_ch2());
    let z = encode_2x7(0);
    let id4 = encode_2x7(128);
    let mut o = Vec::with_capacity(12 * 4);
    for (id, val) in [
        (0x01u8, a),
        (0x02, b),
        (0x08, z),
        (0x03, z),
        (0x15, a),
        (0x16, b),
        (0x17, a),
        (0x18, b),
        (0x04, id4),
        (0x05, z),
        (0x06, z),
        (0x09, z),
    ] {
        o.push(op::PARAM);
        o.push(id);
        o.extend_from_slice(&val);
    }
    o
}

/// Follow-on layer header: `e2 02` + `cd 01 <sub>` + `e0 11` + `c3 01 00` + feeds + `c0` table.
pub fn encode_follow_on_layer_header(spec: &LayerHeaderSpec) -> Vec<u8> {
    let mut o = vec![op::MARKER, 0x02, 0xCD, 0x01, spec.cd_sub, op::E_PARAM, 0x11];
    o.extend_from_slice(&spec.e0_11);
    o.extend_from_slice(&[op::FLAG_PARAM, 0x01, 0x00]);
    o.extend(feed(0x02, spec.cut.feed_sub2));
    o.extend(feed(0x04, spec.cut.feed_sub4));
    o.extend(encode_c0_power_table(spec.cut));
    o
}

fn patch_cd_sub(body: &mut [u8], sub: u8) -> Result<(), String> {
    let at = body
        .windows(2)
        .position(|w| w == [0xCD, 0x01])
        .ok_or_else(|| "no cd 01 in scaffold prefix".to_string())?;
    if at + 3 > body.len() {
        return Err("truncated cd 01".into());
    }
    body[at + 2] = sub;
    Ok(())
}

fn patch_e0_11_payload(body: &mut [u8], payload: &[u8; 8]) -> Result<(), String> {
    let at = body
        .windows(2)
        .position(|w| w == [op::E_PARAM, 0x11])
        .ok_or_else(|| "no e0 11 in scaffold prefix".to_string())?;
    if at + 10 > body.len() {
        return Err("truncated e0 11".into());
    }
    body[at + 2..at + 10].copy_from_slice(payload);
    Ok(())
}

fn patch_y_copy_before_e016(body: &mut [u8], y: i64) -> Result<(), String> {
    // First `e0 16` is `e0 16 00` (keep reskinned +Y). Tzoutput's 28 µm
    // mid-copy sits immediately before `e0 16 01`.
    let at = body
        .windows(3)
        .position(|w| w == [op::E_PARAM, 0x16, 0x01])
        .ok_or_else(|| "no e0 16 01 in scaffold prefix".to_string())?;
    if at < 5 {
        return Err("e0 16 01 too early".into());
    }
    body[at - 5..at].copy_from_slice(&encode_5x7(y));
    Ok(())
}

/// Offset just after the first `c0 09 00 00` (end of layer-A cut table / start of path).
pub fn first_path_offset(body: &[u8]) -> Option<usize> {
    let mut i = 0;
    while i + 4 <= body.len() {
        if body[i] == op::PARAM && body[i + 1] == 0x09 && body[i + 2] == 0 && body[i + 3] == 0 {
            return Some(i + 4);
        }
        i += 1;
    }
    None
}

/// Reskin + layer-A params, truncated before the first path opcode.
pub fn build_two_layer_prefix(
    width_mm: f64,
    height_mm: f64,
    layer_a: &LayerHeaderSpec,
    y_extent_copy: Option<i64>,
) -> Result<Vec<u8>, String> {
    let fixture = crate::topwisdom::decode(EMBEDDED_RECTANGLE_OUT).map_err(|e| e.to_string())?;
    let mut body = reskin_rect_scaffold(&fixture.body, width_mm, height_mm)
        .map_err(|e| e.to_string())?;
    if let Some(y) = y_extent_copy {
        patch_y_copy_before_e016(&mut body, y)?;
    }
    sanitize_scaffold_cut_params(&mut body);
    apply_scaffold_cut_params(&mut body, layer_a.cut);
    patch_e0_11_payload(&mut body, &layer_a.e0_11)?;
    patch_cd_sub(&mut body, layer_a.cd_sub)?;
    let end = first_path_offset(&body).ok_or_else(|| "no c0 09 cut-table end".to_string())?;
    body.truncate(end);
    Ok(body)
}

/// One path-bearing layer (header table + [`PathOp`] stream).
#[derive(Debug, Clone, Copy)]
pub struct PathLayer<'a> {
    pub header: LayerHeaderSpec,
    pub ops: &'a [PathOp],
}

/// Concatenate prefix + first path + optional follow-on headers/paths + section end.
pub fn assemble_layered_body(prefix: &[u8], first_path: &[u8], rest: &[(LayerHeaderSpec, Vec<u8>)]) -> Vec<u8> {
    let rest_len: usize = rest
        .iter()
        .map(|(h, p)| encode_follow_on_layer_header(h).len() + p.len())
        .sum();
    let mut body = Vec::with_capacity(prefix.len() + first_path.len() + rest_len + BODY_SECTION_END.len());
    body.extend_from_slice(prefix);
    body.extend_from_slice(first_path);
    for (header, path) in rest {
        body.extend(encode_follow_on_layer_header(header));
        body.extend_from_slice(path);
    }
    body.extend_from_slice(&BODY_SECTION_END);
    body
}

/// Concatenate prefix + layer-A path + layer-B header + layer-B path + section end.
pub fn assemble_two_layer_body(
    prefix: &[u8],
    layer_a_path: &[u8],
    layer_b_header: &[u8],
    layer_b_path: &[u8],
) -> Vec<u8> {
    let mut body = Vec::with_capacity(
        prefix.len()
            + layer_a_path.len()
            + layer_b_header.len()
            + layer_b_path.len()
            + BODY_SECTION_END.len(),
    );
    body.extend_from_slice(prefix);
    body.extend_from_slice(layer_a_path);
    body.extend_from_slice(layer_b_header);
    body.extend_from_slice(layer_b_path);
    body.extend_from_slice(&BODY_SECTION_END);
    body
}

/// On-disk XOR `.out` from one or more path layers. Start still uses
/// [`build_centred_job_out`]. Power/feed come only from each layer's
/// [`LayerHeaderSpec`] — pass zeros unless matching a vendor file.
pub fn build_layered_job_out(
    filename: &str,
    width_mm: f64,
    height_mm: f64,
    layers: &[PathLayer<'_>],
    y_extent_copy: Option<i64>,
) -> Result<Vec<u8>, String> {
    if layers.is_empty() {
        return Err("need at least one path layer".into());
    }
    let prefix = build_two_layer_prefix(width_mm, height_mm, &layers[0].header, y_extent_copy)?;
    let rest: Vec<(LayerHeaderSpec, Vec<u8>)> = layers
        .iter()
        .skip(1)
        .map(|l| (l.header, encode_path_ops(l.ops)))
        .collect();
    let body = assemble_layered_body(&prefix, &encode_path_ops(layers[0].ops), &rest);
    let name = crate::topwisdom::sanitize_out_filename(filename);
    crate::topwisdom::OutFile::new(&name, body)
        .to_bytes()
        .map_err(|e| e.to_string())
}

/// Full two-layer on-disk `.out` (XOR). Wrapper over [`build_layered_job_out`].
/// Default job path still uses [`build_centred_job_out`]; Start stays gated.
pub fn build_two_layer_job_out(
    filename: &str,
    width_mm: f64,
    height_mm: f64,
    layer_a: LayerHeaderSpec,
    layer_a_path: &[PathOp],
    layer_b: LayerHeaderSpec,
    layer_b_path: &[PathOp],
    y_extent_copy: Option<i64>,
) -> Result<Vec<u8>, String> {
    build_layered_job_out(
        filename,
        width_mm,
        height_mm,
        &[
            PathLayer {
                header: layer_a,
                ops: layer_a_path,
            },
            PathLayer {
                header: layer_b,
                ops: layer_b_path,
            },
        ],
        y_extent_copy,
    )
}

/// Build an on-disk (XOR'd) centred job from the embedded AutoLaser rectangle scaffold.
///
/// Geometry = ±extents for `width_mm` × `height_mm` (panel Range / preview —
/// live-validated on TL-410C with scaffold SMOKE). Power/feed start at zero;
/// optional [`ScaffoldCutParams`] overlay layer S/F. No path-move injection
/// (rect Range uses extents; two-layer emit is [`build_two_layer_job_out`]).
pub fn build_centred_job_out(
    filename: &str,
    width_mm: f64,
    height_mm: f64,
) -> Result<Vec<u8>, String> {
    build_centred_job_out_ex(filename, width_mm, height_mm, ScaffoldCutParams::default())
}

/// Like [`build_centred_job_out`] with explicit cut-param overlay.
pub fn build_centred_job_out_ex(
    filename: &str,
    width_mm: f64,
    height_mm: f64,
    cut: ScaffoldCutParams,
) -> Result<Vec<u8>, String> {
    let name = crate::topwisdom::sanitize_out_filename(filename);
    let w = width_mm.abs().max(1.0);
    let h = height_mm.abs().max(1.0);
    let fixture = crate::topwisdom::decode(EMBEDDED_RECTANGLE_OUT).map_err(|e| e.to_string())?;
    let mut body = reskin_rect_scaffold(&fixture.body, w, h).map_err(|e| e.to_string())?;
    sanitize_scaffold_cut_params(&mut body);
    if cut.power_14bit != 0
        || cut.power_14bit_ch2.is_some()
        || cut.feed_sub2 != 0
        || cut.feed_sub4 != 0
    {
        apply_scaffold_cut_params(&mut body, cut);
    }
    let file = crate::topwisdom::OutFile::new(&name, body);
    file.to_bytes().map_err(|e| e.to_string())
}

/// Build an absolute move, choosing the most compact form the vendor encoder uses.
///
/// `flag` sets the `0x40` bit.
pub fn absolute_move(x_mm: f64, y_mm: f64, flag: bool) -> Vec<u8> {
    let x = mm_to_units(x_mm);
    let y = mm_to_units(y_mm);
    let mut out = Vec::with_capacity(11);
    let base = if flag { op::MOVE_FULL | op::FLAG_BIT } else { op::MOVE_FULL };

    let short_ok = x.unsigned_abs() < 0x2000 && y.unsigned_abs() < 0x2000;
    if short_ok {
        if y == 0 {
            out.push(base | 2);
            out.extend_from_slice(&encode_2x7(x));
        } else if x == 0 {
            out.push(base | 3);
            out.extend_from_slice(&encode_2x7(y));
        } else {
            out.push(base | 1);
            out.extend_from_slice(&encode_2x7(x));
            out.extend_from_slice(&encode_2x7(y));
        }
    } else {
        out.push(base);
        out.extend_from_slice(&encode_5x7(x));
        out.extend_from_slice(&encode_5x7(y));
    }
    out
}

/// Build a 4-byte parameter record.
pub fn parameter(opcode: u8, id: u8, value: i64) -> Vec<u8> {
    let mut out = Vec::with_capacity(4);
    out.push(opcode);
    out.push(id);
    out.extend_from_slice(&encode_2x7(value));
    out
}

/// Build a 7-byte feed record.
pub fn feed(sub: u8, value: i64) -> Vec<u8> {
    let mut out = Vec::with_capacity(7);
    out.push(op::FEED);
    out.push(sub);
    out.extend_from_slice(&encode_5x7(value));
    out
}

/// Build a 6-byte offset record.
pub fn offset(value: i64) -> Vec<u8> {
    let mut out = Vec::with_capacity(6);
    out.push(op::OFFSET);
    out.extend_from_slice(&encode_5x7(value));
    out
}

/// Build a bounding-box record (`0xe3 0x08` + min/max X/Y as 35-bit fields).
pub fn bounding_box(x0_mm: f64, y0_mm: f64, x1_mm: f64, y1_mm: f64) -> Vec<u8> {
    let mut out = Vec::with_capacity(0x16);
    out.push(op::CONFIG);
    out.push(8);
    out.extend_from_slice(&encode_5x7(mm_to_units(x0_mm)));
    out.extend_from_slice(&encode_5x7(mm_to_units(y0_mm)));
    out.extend_from_slice(&encode_5x7(mm_to_units(x1_mm)));
    out.extend_from_slice(&encode_5x7(mm_to_units(y1_mm)));
    out
}

/// Convert 0..=1000 permille to the 14-bit power scale used by `0xc1`.
pub fn per_mille_to_14bit(permille: u32) -> u32 {
    let p = permille.min(1000) as u64;
    let v = (p * 0x3FFF + 500) / 1000;
    v.min(0x3FFF) as u32
}

/// Filename + drawn width/height (mm) from an on-disk `.out` (import / inspect).
///
/// Width/height are `abs(e3 01)` extents / 1000 — same as AutoLaser Range size.
pub fn inspect_out_file(bytes: &[u8]) -> Result<(String, f64, f64), String> {
    let f = crate::topwisdom::decode(bytes).map_err(|e| e.to_string())?;
    let extents = find_axis_extents(&f.body);
    let mut max_x = 0u64;
    let mut max_y = 0u64;
    for e in extents {
        let abs = e.units.unsigned_abs();
        match e.axis {
            op::AXIS_X => max_x = max_x.max(abs),
            op::AXIS_Y => max_y = max_y.max(abs),
            _ => {}
        }
    }
    if max_x == 0 || max_y == 0 {
        return Err("no e3 01 extents".into());
    }
    Ok((
        f.filename(),
        extent_units_to_mm(max_x as i64).abs(),
        extent_units_to_mm(max_y as i64).abs(),
    ))
}

/// Path/AABB XOR `.out` from G-code: N KizamuBeam layers → [`build_layered_job_out`].
///
/// Used by **Save**, **upload**, and **Start-when-ungated**. Never call
/// [`build_centred_job_out`] for Start — that is the extents-rectangle scaffold hazard.
/// Optional `;KB_OUT=` filename; `;KB_TW_LAYER=` splits UI layers (per-layer S/F).
pub fn build_out_from_gcode_lines(lines: &[String], default_name: &str) -> Result<Vec<u8>, String> {
    crate::topwisdom_geom::build_save_out_from_gcode(lines, default_name)
}

/// Width/height (mm) for a centred scaffold from G-code move points.
///
/// Prefers modal **S>0** moves so GRBL finish/return-to-origin lead-outs do not
/// inflate extents. When every move is S0 (dry geometry), falls back to all G0/G1.
/// Also returns max S / max F seen (for cut overlay).
pub fn gcode_scaffold_extents_mm(lines: &[String]) -> Option<(f64, f64, f64, f64)> {
    #[derive(Default)]
    struct Bounds {
        min_x: f64,
        min_y: f64,
        max_x: f64,
        max_y: f64,
        any: bool,
    }
    impl Bounds {
        fn include(&mut self, x: f64, y: f64) {
            if !self.any {
                self.min_x = x;
                self.max_x = x;
                self.min_y = y;
                self.max_y = y;
                self.any = true;
            } else {
                self.min_x = self.min_x.min(x);
                self.max_x = self.max_x.max(x);
                self.min_y = self.min_y.min(y);
                self.max_y = self.max_y.max(y);
            }
        }
        fn size(&self) -> (f64, f64) {
            (
                (self.max_x - self.min_x).abs().max(1.0),
                (self.max_y - self.min_y).abs().max(1.0),
            )
        }
    }

    let mut cx = 0.0f64;
    let mut cy = 0.0f64;
    let mut s = 0.0f64;
    let mut all = Bounds::default();
    let mut burn = Bounds::default();
    let mut max_s = 0.0f64;
    let mut max_f = 0.0f64;

    for raw in lines {
        let l = raw.trim();
        if l.is_empty() || l.starts_with(';') {
            continue;
        }
        let mut is_move = false;
        for tok in l.split_whitespace() {
            if tok == "G0" || tok == "G1" {
                is_move = true;
            } else if let Some(v) = tok.strip_prefix('X').and_then(|t| t.parse().ok()) {
                cx = v;
                is_move = true;
            } else if let Some(v) = tok.strip_prefix('Y').and_then(|t| t.parse().ok()) {
                cy = v;
                is_move = true;
            } else if let Some(v) = tok.strip_prefix('S').and_then(|t| t.parse().ok()) {
                s = v;
                max_s = max_s.max(v);
            } else if let Some(v) = tok.strip_prefix('F').and_then(|t| t.parse().ok()) {
                max_f = max_f.max(v);
            }
        }
        if is_move {
            all.include(cx, cy);
            if s > 0.0 {
                burn.include(cx, cy);
            }
        }
    }
    let box_ = if burn.any { &burn } else { &all };
    if !box_.any {
        return None;
    }
    let (w, h) = box_.size();
    Some((w, h, max_s, max_f))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mm_matches_vendor_rounding() {
        assert_eq!(mm_to_units(10.0), 10_000);
        assert_eq!(mm_to_units(-10.0), -10_000);
        assert_eq!(mm_to_units(0.5), 500);
        // rounds away from zero, not toward even
        assert_eq!(mm_to_units(0.0004), 0);
        assert_eq!(mm_to_units(1.2345), 1235);
        assert_eq!(mm_to_units(-1.2345), -1235);
    }

    #[test]
    fn mm_is_clamped_to_the_vendor_limit() {
        assert_eq!(mm_to_units(1e9), 100_000_000);
        assert_eq!(mm_to_units(-1e9), -100_000_000);
    }

    #[test]
    fn five_by_seven_round_trips() {
        for v in [0i64, 1, -1, 127, -127, 10_000, -10_000, 100_000_000, -100_000_000] {
            let enc = encode_5x7(v);
            assert_eq!(decode_5x7(&enc), Some(v), "value {v}");
        }
    }

    #[test]
    fn two_by_seven_round_trips() {
        for v in [0i64, 1, -1, 63, -63, 1000, -1000, 8191, -8191] {
            let enc = encode_2x7(v);
            assert_eq!(decode_2x7(&enc), Some(v), "value {v}");
        }
    }

    #[test]
    fn absolute_move_uses_short_form_when_it_fits() {
        // 10mm = 10000 units, above the 14-bit window (8191), so full form
        let m = absolute_move(10.0, 20.0, false);
        assert_eq!(m[0], op::MOVE_FULL);
        assert_eq!(m.len(), 11);

        // 1mm and 2mm are inside the 14-bit window
        let m = absolute_move(1.0, 2.0, false);
        assert_eq!(m[0], op::MOVE_XY_SHORT);
        assert_eq!(m.len(), 5);
    }

    #[test]
    fn absolute_move_x_only_and_y_only() {
        let m = absolute_move(1.0, 0.0, false);
        assert_eq!(m[0], op::MOVE_X_SHORT);
        assert_eq!(m.len(), 3);

        let m = absolute_move(0.0, 1.0, false);
        assert_eq!(m[0], op::MOVE_Y_SHORT);
        assert_eq!(m.len(), 3);
    }

    #[test]
    fn flag_sets_the_0x40_bit() {
        let m = absolute_move(1.0, 2.0, true);
        assert_eq!(m[0] & op::FLAG_BIT, op::FLAG_BIT, "flag bit not set");
        assert_eq!(m[0], 0xC1);
    }

    #[test]
    fn parameter_record_matches_the_reference_table() {
        // From the real file: c0 01 19 4c is param 1 = 3276
        let p = parameter(op::PARAM, 1, 3276);
        assert_eq!(p, vec![0xC0, 0x01, 0x19, 0x4C]);
        assert_eq!(decode_2x7(&p[2..4]), Some(3276));
    }

    #[test]
    fn feed_record_matches_the_reference() {
        // From the real file: c5 04 00 00 06 0d 20 = sub 4, value 100000
        let f = feed(4, 100_000);
        assert_eq!(f, vec![0xC5, 0x04, 0x00, 0x00, 0x06, 0x0D, 0x20]);
        assert_eq!(decode_5x7(&f[2..7]), Some(100_000));
    }

    #[test]
    fn offset_record_matches_the_reference() {
        // From the real file: a0 00 00 0c 7e 35 = 212789
        let o = offset(212_789);
        assert_eq!(o, vec![0xA0, 0x00, 0x00, 0x0C, 0x7E, 0x35]);
    }

    #[test]
    fn polyline_subdivides_long_edge_into_rel14() {
        let ops = polyline_path_ops((0, 0), &[(29_201, 0)], true);
        assert!(matches!(ops[0], PathOp::AbsXy { x: 0, y: 0 }));
        assert_eq!(
            ops.iter()
                .filter(|o| matches!(o, PathOp::AbsXy { .. }))
                .count(),
            1
        );
        let rel: Vec<_> = ops
            .iter()
            .filter_map(|o| match *o {
                PathOp::RelX { dx, flag20: true } => Some(dx),
                _ => None,
            })
            .collect();
        assert!(rel.len() >= 2, "29 mm edge needs ≥2 RelX steps, got {rel:?}");
        assert!(rel.iter().all(|d| d.abs() <= REL14_LIMIT));
        assert_eq!(rel.iter().sum::<i64>(), 29_201);
        let xy = reconstruct_path_xy(&ops);
        assert_eq!(*xy.last().unwrap(), (29_201, 0));
    }

    #[test]
    fn bounding_box_has_the_expected_shape() {
        let b = bounding_box(0.0, 0.0, 100.0, 50.0);
        assert_eq!(b[0], op::CONFIG);
        assert_eq!(b[1], 8);
        assert_eq!(b.len(), 2 + 4 * 5);
        assert_eq!(decode_5x7(&b[2..7]), Some(0));
        assert_eq!(decode_5x7(&b[7..12]), Some(0));
        assert_eq!(decode_5x7(&b[12..17]), Some(100_000));
        assert_eq!(decode_5x7(&b[17..22]), Some(50_000));
    }

    #[test]
    fn power_scales_to_14_bits() {
        assert_eq!(per_mille_to_14bit(0), 0);
        assert_eq!(per_mille_to_14bit(1000), 0x3FFF);
        assert_eq!(per_mille_to_14bit(500), 0x2000);
        assert_eq!(per_mille_to_14bit(5000), 0x3FFF);
    }

    #[test]
    fn axis_extent_matches_the_reference_bytes() {
        // From the real file: e3 01 00 02 00 00 0c 7e 35 = X +212.789 mm
        let e = axis_extent(op::AXIS_X, 212.789);
        assert_eq!(e, vec![0xE3, 0x01, 0x00, 0x02, 0x00, 0x00, 0x0C, 0x7E, 0x35]);

        // and the negative one: e3 01 00 02 7f 7f 73 01 4b
        let e = axis_extent(op::AXIS_X, -212.789);
        assert_eq!(e, vec![0xE3, 0x01, 0x00, 0x02, 0x7F, 0x7F, 0x73, 0x01, 0x4B]);

        // Y max: e3 01 01 02 00 00 07 2b 77
        let e = axis_extent(op::AXIS_Y, 120.311);
        assert_eq!(e, vec![0xE3, 0x01, 0x01, 0x02, 0x00, 0x00, 0x07, 0x2B, 0x77]);
    }

    /// The decisive scale calibration.
    ///
    /// A square known to be exactly 69 x 69 mm was drawn in AutoLaser and
    /// exported. Its `e3 01` records carry ±69000 units. Interpreting units as
    /// mm x 1000 gives 69.000 mm on both axes, which matches the drawn size
    /// exactly. A mm x 2000 reading would give 34.5 mm and is refuted.
    #[test]
    fn coordinate_scale_is_mm_times_1000() {
        let p = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/topwisdom/square69.out"
        );
        let data = std::fs::read(p).expect("fixture missing");
        let f = crate::topwisdom::decode(&data).expect("decode failed");
        let extents = find_axis_extents(&f.body);

        assert_eq!(extents.len(), 4, "expected four axis records");

        for e in &extents {
            assert_eq!(
                e.units.unsigned_abs(),
                69_000,
                "expected 69000 units for a 69 mm square, got {}",
                e.units
            );
            assert!(
                (e.mm().abs() - 69.0).abs() < 0.001,
                "mm interpretation wrong: {}",
                e.mm()
            );
        }

        let xs: Vec<i64> = extents.iter().filter(|e| e.axis == op::AXIS_X).map(|e| e.units).collect();
        let ys: Vec<i64> = extents.iter().filter(|e| e.axis == op::AXIS_Y).map(|e| e.units).collect();
        let x_span = (xs[0] - xs[1]).abs();
        let y_span = (ys[0] - ys[1]).abs();
        assert_eq!(x_span, 138_000, "X span should be 2 x 69 mm");
        assert_eq!(y_span, 138_000, "Y span should be 2 x 69 mm");
    }

    /// Geometry records carry the drawing *size*, and are symmetric about zero.
    ///
    /// The calibration square was placed at 20,20 yet its records are +-69, so
    /// these four records describe extents around a local origin rather than an
    /// absolute placement on the bed. Absolute position must come from elsewhere
    /// in the body.
    #[test]
    fn geometry_records_are_symmetric_about_zero() {
        for fixture in ["square69.out", "rectangle.out"] {
            let p = format!("{}/tests/fixtures/topwisdom/{}", env!("CARGO_MANIFEST_DIR"), fixture);
            let data = std::fs::read(&p).expect("fixture missing");
            let f = crate::topwisdom::decode(&data).expect("decode failed");
            let extents = find_axis_extents(&f.body);

            for axis in [op::AXIS_X, op::AXIS_Y] {
                let vals: Vec<i64> = extents.iter().filter(|e| e.axis == axis).map(|e| e.units).collect();
                assert_eq!(vals.len(), 2, "{fixture}: expected two records per axis");
                assert_eq!(
                    vals[0], -vals[1],
                    "{fixture}: axis {axis} not symmetric about zero: {vals:?}"
                );
            }
        }
    }

    #[test]
    fn geometry_is_recovered_from_the_real_file() {
        // The rectangle fixture. Record values are +-212789 / +-120311, and
        // `value / 1000` is the drawn dimension: 212.789 x 120.311 mm.
        let p = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/topwisdom/rectangle.out"
        );
        let data = std::fs::read(p).expect("fixture missing");
        let f = crate::topwisdom::decode(&data).expect("decode failed");
        let extents = find_axis_extents(&f.body);

        assert_eq!(extents.len(), 4, "expected four axis-extent records");

        let xv = extents.iter().find(|e| e.axis == op::AXIS_X).expect("X record").units;
        let yv = extents.iter().find(|e| e.axis == op::AXIS_Y).expect("Y record").units;

        assert_eq!(xv.unsigned_abs(), 212_789, "X record value");
        assert_eq!(yv.unsigned_abs(), 120_311, "Y record value");

        // v / 1000 is the drawn dimension.
        assert!((extent_units_to_mm(xv) - 212.789).abs() < 0.001);
        assert!((extent_units_to_mm(yv) - 120.311).abs() < 0.001);

        // v / 2000 is the corner offset from centre, i.e. half the dimension.
        assert!((extent_units_to_mm(xv) / 2.0 - 106.3945).abs() < 0.001);
    }

    #[test]
    fn reskin_square_scaffold_keeps_config_and_rewrites_extents() {
        let f = crate::topwisdom::decode(EMBEDDED_SQUARE69_OUT).expect("decode failed");
        let body = reskin_square_scaffold(&f.body, 10.0).expect("reskin");
        assert_eq!(body.len(), f.body.len());
        assert!(body.windows(2).any(|w| w == [0xC5, 0x02]), "feed scaffold kept");
        assert!(body.windows(2).any(|w| w == [0xC0, 0x01]), "param scaffold kept");
        assert!(!body.windows(2).any(|w| w == [0xE3, 0x08]), "no e3 08 bbox");
        let extents = find_axis_extents(&body);
        assert_eq!(extents.len(), 4);
        for e in &extents {
            assert_eq!(e.units.unsigned_abs(), 10_000);
        }
    }

    #[test]
    fn reskin_rect_scaffold_rewrites_distinct_axes() {
        let f = crate::topwisdom::decode(EMBEDDED_RECTANGLE_OUT).expect("decode");
        let body = reskin_rect_scaffold(&f.body, 20.0, 10.0).expect("reskin");
        let extents = find_axis_extents(&body);
        let xs: Vec<_> = extents
            .iter()
            .filter(|e| e.axis == op::AXIS_X)
            .map(|e| e.units)
            .collect();
        let ys: Vec<_> = extents
            .iter()
            .filter(|e| e.axis == op::AXIS_Y)
            .map(|e| e.units)
            .collect();
        assert_eq!(xs.iter().map(|v| v.unsigned_abs()).max(), Some(20_000));
        assert_eq!(ys.iter().map(|v| v.unsigned_abs()).max(), Some(10_000));
        assert_eq!(xs[0], -xs[1]);
        assert_eq!(ys[0], -ys[1]);
    }

    #[test]
    fn sanitize_zeros_power_and_feed() {
        let f = crate::topwisdom::decode(EMBEDDED_RECTANGLE_OUT).expect("decode");
        let mut body = f.body;
        sanitize_scaffold_cut_params(&mut body);
        let mut i = 0;
        while i < body.len() {
            if body[i] == op::PARAM && i + 4 <= body.len() {
                let id = body[i + 1];
                if matches!(id, 0x01 | 0x02 | 0x15 | 0x16 | 0x17 | 0x18) {
                    assert_eq!(&body[i + 2..i + 4], &[0, 0]);
                }
                i += 4;
                continue;
            }
            if body[i] == op::FEED && i + 7 <= body.len() {
                assert_eq!(decode_5x7(&body[i + 2..i + 7]), Some(0));
                i += 7;
                continue;
            }
            i += 1;
        }
    }

    #[test]
    fn build_centred_job_out_round_trips() {
        let bytes = build_centred_job_out("KIZAMU", 10.0, 10.0).expect("build");
        assert_eq!(bytes.len(), EMBEDDED_RECTANGLE_OUT.len());
        let f = crate::topwisdom::decode(&bytes).expect("decode");
        assert_eq!(f.filename(), "KIZAMU");
        let extents = find_axis_extents(&f.body);
        assert!(extents.iter().all(|e| e.units.unsigned_abs() == 10_000));
    }

    #[test]
    fn default_job_body_stays_fixture_sized_no_path_moves() {
        let bytes = build_centred_job_out("SMOKE", 10.0, 10.0).expect("build");
        assert_eq!(bytes.len(), EMBEDDED_RECTANGLE_OUT.len());
        let f = crate::topwisdom::decode(&bytes).expect("decode");
        // Experimental helper still works, but default path must not use it.
        let mut experimental = f.body.clone();
        insert_path_moves_before_section_end(
            &mut experimental,
            &[(-5.0, -5.0), (5.0, -5.0), (5.0, 5.0)],
        );
        assert!(experimental.len() > f.body.len());
    }

    #[test]
    fn fixture_has_no_standalone_move_opcodes_before_section_end() {
        // Scaffold tail has all-zero 0x80/0x82 records (walk_rect_scaffold_body);
        // they are not immediately before e2 02 and are not a design polyline.
        let f = crate::topwisdom::decode(EMBEDDED_SQUARE69_OUT).expect("decode");
        let end = f
            .body
            .windows(2)
            .position(|w| w == [op::MARKER, 0x02])
            .expect("e2 02");
        let ahead = &f.body[end.saturating_sub(8)..end];
        assert!(
            !ahead.iter().any(|&b| matches!(b, 0x80..=0x83)),
            "unexpected move opcode immediately before e2 02: {:02x?}",
            ahead
        );
    }

    #[test]
    fn reskin_same_dims_keeps_fixture_extents_and_length() {
        let f = crate::topwisdom::decode(EMBEDDED_RECTANGLE_OUT).expect("decode");
        let body = reskin_rect_scaffold(&f.body, 212.789, 120.311).expect("reskin");
        assert_eq!(body.len(), f.body.len());
        assert_eq!(find_axis_extents(&body), find_axis_extents(&f.body));
        let e2_a = f.body.windows(2).position(|w| w == [op::MARKER, 0x02]);
        let e2_b = body.windows(2).position(|w| w == [op::MARKER, 0x02]);
        assert_eq!(e2_a, e2_b);
    }

    /// AutoLaser square69 is extents-only: reskin(rectangle → 69×69) matches its body
    /// byte-for-byte. Rectangle "path encoding" == ±`e3 01` extents (no `0x80`–`0x83`).
    #[test]
    fn reskin_rectangle_to_69_matches_autolaser_square69_body() {
        let rect = crate::topwisdom::decode(EMBEDDED_RECTANGLE_OUT).expect("rect");
        let square = crate::topwisdom::decode(EMBEDDED_SQUARE69_OUT).expect("square");
        let body = reskin_rect_scaffold(&rect.body, 69.0, 69.0).expect("reskin");
        assert_eq!(
            body, square.body,
            "AutoLaser square export must equal reskinned rectangle scaffold"
        );
        let end = body
            .windows(2)
            .position(|w| w == [op::MARKER, 0x02])
            .expect("e2 02");
        let ahead = &body[end.saturating_sub(12)..end];
        assert!(
            !ahead.iter().any(|&b| matches!(b, 0x80..=0x83)),
            "square69 has no path moves before e2 02: {:02x?}",
            ahead
        );
    }

    /// Size 100 mm encodes as the same 5-byte field as scaffold `c5 sub=4` (100000).
    /// Reskin must replace only *old* extent blobs so that constant stays intact.
    #[test]
    fn reskin_to_100mm_preserves_c5_feed_constants() {
        let rect = crate::topwisdom::decode(EMBEDDED_RECTANGLE_OUT).expect("rect");
        let body = reskin_rect_scaffold(&rect.body, 100.0, 100.0).expect("reskin");
        let mut i = 0;
        let mut saw_sub4 = false;
        let mut saw_sub2 = false;
        while i + 7 <= body.len() {
            if body[i] == op::FEED {
                let sub = body[i + 1];
                let v = decode_5x7(&body[i + 2..i + 7]).expect("c5 value");
                if sub == 4 {
                    assert_eq!(v, 100_000, "c5 sub=4 must stay 100 mm constant");
                    saw_sub4 = true;
                }
                if sub == 2 {
                    assert_eq!(v, 7_000, "c5 sub=2 must stay 7000");
                    saw_sub2 = true;
                }
            }
            i += 1;
        }
        assert!(saw_sub2 && saw_sub4, "expected both c5 feed records");
        let extents = find_axis_extents(&body);
        assert!(extents.iter().all(|e| e.units.unsigned_abs() == 100_000));
    }

    /// Mid-body / tail copies of ±extents must all be rewritten (not only the leading quartet).
    #[test]
    fn reskin_rewrites_all_old_extent_blobs() {
        let rect = crate::topwisdom::decode(EMBEDDED_RECTANGLE_OUT).expect("rect");
        let old_x = encode_5x7(212_789);
        let old_y = encode_5x7(120_311);
        let old_nx = encode_5x7(-212_789);
        let old_ny = encode_5x7(-120_311);
        assert!(
            rect.body.windows(5).any(|w| w == old_x.as_slice()),
            "fixture must contain +X extent blob"
        );
        assert!(
            rect.body.windows(5).any(|w| w == old_y.as_slice()),
            "fixture must contain +Y extent blob"
        );
        let body = reskin_rect_scaffold(&rect.body, 50.0, 25.0).expect("reskin");
        for (label, blob) in [
            ("+X", old_x),
            ("+Y", old_y),
            ("-X", old_nx),
            ("-Y", old_ny),
        ] {
            assert!(
                !body.windows(5).any(|w| w == blob.as_slice()),
                "old {label} extent blob must be gone after reskin"
            );
        }
        let new_x = encode_5x7(50_000);
        let new_y = encode_5x7(25_000);
        assert!(body.windows(5).filter(|w| *w == new_x.as_slice()).count() >= 2);
        assert!(body.windows(5).filter(|w| *w == new_y.as_slice()).count() >= 2);
        let extents = find_axis_extents(&body[..36]);
        assert_eq!(extents.len(), 4);
        assert_eq!(extents[0].units.unsigned_abs(), 50_000);
        assert_eq!(extents[1].units.unsigned_abs(), 25_000);
    }

    /// Zeroing extent fields leaves rect and square structurally identical.
    #[test]
    fn rect_and_square_differ_only_in_extent_blobs() {
        let rect = crate::topwisdom::decode(EMBEDDED_RECTANGLE_OUT).expect("rect");
        let square = crate::topwisdom::decode(EMBEDDED_SQUARE69_OUT).expect("square");
        assert_eq!(rect.body.len(), square.body.len());
        let mut a = rect.body.clone();
        let mut b = square.body.clone();
        for (body, x, y) in [
            (&mut a, 212_789_i64, 120_311_i64),
            (&mut b, 69_000_i64, 69_000_i64),
        ] {
            for v in [x, y, -x, -y] {
                let from = encode_5x7(v);
                let z = [0u8; 5];
                replace_5byte_blob(body, &from, &z);
            }
        }
        assert_eq!(a, b, "after clearing extents, bodies must match");
    }

    #[test]
    fn built_job_matches_fixture_container_size_and_scaffold_ops() {
        let bytes = build_centred_job_out("PARITY", 69.0, 69.0).expect("build");
        assert_eq!(bytes.len(), EMBEDDED_RECTANGLE_OUT.len());
        let f = crate::topwisdom::decode(&bytes).expect("decode");
        assert_eq!(f.filename(), "PARITY");
        assert!(f.body.windows(2).any(|w| w == [0xC5, 0x02]));
        assert!(f.body.windows(2).any(|w| w == [0xC0, 0x01]));
        assert!(f.body.windows(2).any(|w| w == [op::MARKER, 0x02]));
        assert!(!f.body.windows(2).any(|w| w == [op::CONFIG, 0x08]));
        let extents = find_axis_extents(&f.body);
        assert_eq!(extents.len(), 4);
        assert!(extents.iter().all(|e| e.units.unsigned_abs() == 69_000));
    }

    #[test]
    fn apply_cut_params_sets_power_slots() {
        let f = crate::topwisdom::decode(EMBEDDED_RECTANGLE_OUT).expect("decode");
        let mut body = f.body;
        sanitize_scaffold_cut_params(&mut body);
        apply_scaffold_cut_params(
            &mut body,
            ScaffoldCutParams {
                power_14bit: 3276,
                power_14bit_ch2: None,
                feed_sub2: 7000,
                feed_sub4: 100_000,
            },
        );
        let mut saw_pow = false;
        let mut i = 0;
        while i + 4 <= body.len() {
            if body[i] == op::PARAM && body[i + 1] == 0x01 {
                assert_eq!(decode_2x7(&body[i + 2..i + 4]), Some(3276));
                saw_pow = true;
                break;
            }
            i += 1;
        }
        assert!(saw_pow);
    }

    #[test]
    fn scaffold_extents_prefer_burn_over_return_home() {
        let lines = [
            "G0 X100 Y100",
            "G1 X110 Y100 S10",
            "G1 X110 Y110 S10",
            "G1 X100 Y110 S10",
            "G1 X100 Y100 S10",
            "G0 X0 Y0 S0",
        ]
        .map(str::to_string);
        let (w, h, max_s, _) = gcode_scaffold_extents_mm(&lines).expect("extents");
        assert!((w - 10.0).abs() < 1e-9, "w={w}");
        assert!((h - 10.0).abs() < 1e-9, "h={h}");
        assert!((max_s - 10.0).abs() < 1e-9);
    }

    #[test]
    fn autolaser_rect_and_square_share_full_scaffold_walk() {
        let rect = crate::topwisdom::decode(EMBEDDED_RECTANGLE_OUT).expect("rect");
        let square = crate::topwisdom::decode(EMBEDDED_SQUARE69_OUT).expect("square");
        let a = walk_rect_scaffold_body(&rect.body).expect("rect walk");
        let b = walk_rect_scaffold_body(&square.body).expect("square walk");
        assert_eq!(a.len(), 48);
        assert_eq!(
            a.iter().map(|s| (s.at, s.kind, s.len)).collect::<Vec<_>>(),
            b.iter().map(|s| (s.at, s.kind, s.len)).collect::<Vec<_>>()
        );
        assert_eq!(a.iter().map(|s| s.len).sum::<usize>(), rect.body.len());
        let zeros80 = a.iter().find(|s| s.kind == ScaffoldKind::MoveFullZero).unwrap();
        assert!(rect.body[zeros80.at..zeros80.at + zeros80.len]
            .iter()
            .skip(1)
            .all(|&x| x == 0));
        let z82 = a.iter().find(|s| s.kind == ScaffoldKind::MoveXZero).unwrap();
        assert_eq!(&rect.body[z82.at..z82.at + z82.len], &[0x82, 0, 0]);
    }

    #[test]
    fn generated_100mm_all_walks_same_skeleton() {
        let p = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../tl410-protocol/ground-truth/generated_100mm_all.out"
        );
        let Ok(data) = std::fs::read(p) else {
            eprintln!("skip: missing vendor fixture {p}");
            return;
        };
        let f = crate::topwisdom::decode(&data).expect("decode");
        let w = walk_rect_scaffold_body(&f.body).expect("walk");
        let rect = crate::topwisdom::decode(EMBEDDED_RECTANGLE_OUT).expect("rect");
        let r = walk_rect_scaffold_body(&rect.body).expect("rect walk");
        assert_eq!(
            w.iter().map(|s| s.kind).collect::<Vec<_>>(),
            r.iter().map(|s| s.kind).collect::<Vec<_>>()
        );
    }

    #[test]
    fn circle_triangle_out_has_paths_and_two_layer_params() {
        let p = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../tl410-protocol/ground-truth/circle-triangle/Tzoutput.out"
        );
        let Ok(data) = std::fs::read(p) else {
            eprintln!("skip: missing vendor fixture {p}");
            return;
        };
        assert_eq!(data.len(), 21697);
        let f = crate::topwisdom::decode(&data).expect("decode");
        assert_eq!(f.filename(), "Tzoutput");
        assert_eq!(f.body.len(), 21661);
        let extents = find_axis_extents(&f.body[..36]);
        assert_eq!(extents.len(), 4);
        assert_eq!(extents[0].units.unsigned_abs(), 72_612);
        assert_eq!(extents[1].units.unsigned_abs(), 128_791);
        let mut c5 = Vec::new();
        let mut i = 0;
        while i + 7 <= f.body.len() {
            if f.body[i] == op::FEED {
                c5.push((
                    f.body[i + 1],
                    decode_5x7(&f.body[i + 2..i + 7]).expect("c5"),
                ));
                i += 7;
                continue;
            }
            i += 1;
        }
        assert!(c5.iter().any(|&(sub, v)| sub == 2 && v == 100_000));
        assert!(c5.iter().any(|&(sub, v)| sub == 2 && v == 300_000));
        let a1 = f.body[0x14B..0x519].iter().filter(|&&b| b == 0xA1).count();
        assert!(a1 >= 180, "circle 0xa1 count {a1}");
        assert_ne!(
            walk_rect_scaffold_body(&f.body).ok().map(|w| w.len()),
            Some(48),
            "must not look like extents-only rect scaffold"
        );
    }

    fn circle_triangle_body() -> Option<Vec<u8>> {
        let p = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../tl410-protocol/ground-truth/circle-triangle/Tzoutput.out"
        );
        let Ok(data) = std::fs::read(p) else {
            eprintln!("skip: missing vendor fixture {p}");
            return None;
        };
        Some(crate::topwisdom::decode(&data).expect("decode").body)
    }

    #[test]
    fn path_writer_roundtrips_vendor_circle_slice() {
        let Some(body) = circle_triangle_body() else { return }; 
        let slice = &body[0x14B..0x519];
        let ops = decode_path_ops(slice).expect("decode circle");
        assert_eq!(encode_path_ops(&ops), slice);
        let pts = reconstruct_path_xy(&ops);
        assert_eq!(pts[0], (72_612, 36_306));
        assert_eq!(pts.last().copied(), Some((72_612, 36_306)));
        let after_lead: Vec<_> = pts.iter().skip(2).copied().collect();
        let mx: i64 = after_lead.iter().map(|p| p.0).sum::<i64>() / after_lead.len() as i64;
        let my: i64 = after_lead.iter().map(|p| p.1).sum::<i64>() / after_lead.len() as i64;
        assert!((mx - 36_306).abs() < 5);
        assert!((my - 36_306).abs() < 5);
        let dry = encode_rel_polyline(pts[0], &after_lead, true);
        assert_eq!(dry, slice, "dry circle encode must match vendor bytes");
    }

    #[test]
    fn path_writer_roundtrips_vendor_triangle_layer() {
        let Some(body) = circle_triangle_body() else { return }; 
        let slice = &body[0x569..0x5498];
        let ops = decode_path_ops(slice).expect("decode layer2");
        assert_eq!(encode_path_ops(&ops), slice);
        assert!(ops.iter().any(|o| matches!(
            o,
            PathOp::RelX {
                flag20: true,
                ..
            }
        )));
        assert!(ops.iter().any(|o| matches!(o, PathOp::PairA0 { .. })));
        let n80 = ops
            .iter()
            .filter(|o| matches!(o, PathOp::AbsXy { .. }))
            .count();
        let na0 = ops
            .iter()
            .filter(|o| matches!(o, PathOp::PairA0 { .. }))
            .count();
        assert_eq!(n80, 870);
        assert_eq!(na0, 870);
    }

    fn assert_bytes_eq(got: &[u8], want: &[u8], label: &str) {
        if got == want {
            return;
        }
        let n = got.len().min(want.len());
        let at = (0..n).find(|&i| got[i] != want[i]).unwrap_or(n);
        panic!(
            "{label}: len got={} want={} first mismatch 0x{at:x} got={:02x?} want={:02x?}",
            got.len(),
            want.len(),
            &got[at.saturating_sub(2)..(at + 8).min(got.len())],
            &want[at.saturating_sub(2)..(at + 8).min(want.len())],
        );
    }

    fn tzoutput_on_disk() -> Option<Vec<u8>> {
        let p = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../tl410-protocol/ground-truth/circle-triangle/Tzoutput.out"
        );
        match std::fs::read(p) {
            Ok(b) => Some(b),
            Err(_) => {
                eprintln!("skip: missing vendor fixture {p}");
                None
            }
        }
    }

    #[test]
    fn two_layer_prefix_and_layer_b_header_match_tzoutput() {
        let Some(body) = circle_triangle_body() else { return }; 
        let prefix = build_two_layer_prefix(
            72.612,
            128.791,
            &tzoutput_layer_a_header(),
            Some(128_763),
        )
        .expect("prefix");
        assert_bytes_eq(&prefix, &body[..0x14B], "layer-A header prefix");
        let hdr = encode_follow_on_layer_header(&tzoutput_layer_b_header());
        assert_bytes_eq(&hdr, &body[0x519..0x569], "layer-B header");
        assert_eq!(hdr.len(), 80);
    }

    #[test]
    fn tzoutput_v2_orange_follow_on_header_and_ids() {
        let p = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../tl410-protocol/ground-truth/circle-triangle/Tzoutput-v2.out"
        );
        let Ok(data) = std::fs::read(p) else {
            eprintln!("skip: missing vendor fixture {p}");
            return;
        };
        assert_eq!(data.len(), 21835);
        let f = crate::topwisdom::decode(&data).expect("decode");
        assert_eq!(f.filename(), "Tzoutput-v2");
        assert_eq!(f.body.len(), 21799);
        // Prefix e0 11 = AL layer 2 (id 1); follow-on 0x519 = layer 9; 0x5a3 = layer 4
        assert_eq!(&f.body[0x100..0x10A], &[0xE0, 0x11, 0x00, 0x01, 0x00, 0x7F, 0x00, 0x00, 0x00, 0x00]);
        let orange = encode_follow_on_layer_header(&tzoutput_v2_orange_header());
        assert_bytes_eq(&orange, &f.body[0x519..0x569], "v2 orange header");
        assert_eq!(&f.body[0x5A5..0x5A8], &[0xCD, 0x01, 0x02]);
        assert_eq!(&f.body[0x5A8..0x5B2], &[0xE0, 0x11, 0x00, 0x03, 0x00, 0x00, 0x00, 0x7F, 0x00, 0x00]);
        // +X extent grew for the orange rectangle; Y still 128.791 mm
        let extents = find_axis_extents(&f.body[..36]);
        assert_eq!(extents[0].units.unsigned_abs(), 141_277);
        assert_eq!(extents[1].units.unsigned_abs(), 128_791);
        // unsigned 14-bit 69 % (bit 13 set) — not signed decode
        assert_eq!(encode_2x7(11304), [0x58, 0x28]);
        assert_eq!(&f.body[0x53D..0x541], &[0xC0, 0x02, 0x58, 0x28]);
        let Some(old) = circle_triangle_body() else { return }; 
        assert_eq!(&f.body[0x5A3..], &old[0x519..], "v2 suffix is Tzoutput from first follow-on");
    }

    #[test]
    fn two_layer_job_body_matches_tzoutput() {
        let Some(vendor) = tzoutput_on_disk() else { return }; 
        assert_eq!(vendor.len(), 21697);
        let v = crate::topwisdom::decode(&vendor).expect("decode vendor");
        let layer_a_ops = decode_path_ops(&v.body[0x14B..0x519]).expect("layer A");
        let layer_b_ops = decode_path_ops(&v.body[0x569..0x5498]).expect("layer B");
        let pts = reconstruct_path_xy(&layer_a_ops);
        let after_lead: Vec<_> = pts.iter().skip(2).copied().collect();
        let circle = encode_rel_polyline(pts[0], &after_lead, true);
        assert_eq!(circle, encode_path_ops(&layer_a_ops));

        let bytes = build_two_layer_job_out(
            "Tzoutput",
            72.612,
            128.791,
            tzoutput_layer_a_header(),
            &layer_a_ops,
            tzoutput_layer_b_header(),
            &layer_b_ops,
            Some(128_763),
        )
        .expect("emit");
        let got = crate::topwisdom::decode(&bytes).expect("decode emit");
        assert_bytes_eq(&got.body, &v.body, "two-layer body must match vendor");
        assert_eq!(got.filename(), "Tzoutput");

        // AutoLaser `c5 00 00` filename pad is now stamped by `OutFile::new`.
        // Vendor header may still differ in unused name-slot NULs / trailer; body matches.
        assert_eq!(&got.header[0x1d..0x20], &[0xc5, 0x00, 0x00]);
        let mut file = crate::topwisdom::OutFile::new("Tzoutput", got.body.clone());
        file.header = v.header.clone();
        file.trailer = v.trailer;
        let stamped = file.to_bytes().expect("stamp");
        assert_eq!(stamped, vendor, "XOR file with vendor header");
    }

    #[test]
    fn scaffold_extents_fallback_when_all_s0() {
        let lines = ["G0 X0 Y0", "G1 X10 Y0", "G1 X10 Y5", "G1 X0 Y5"].map(str::to_string);
        let (w, h, max_s, _) = gcode_scaffold_extents_mm(&lines).expect("extents");
        assert!((w - 10.0).abs() < 1e-9);
        assert!((h - 5.0).abs() < 1e-9);
        assert_eq!(max_s, 0.0);
    }

    #[test]
    fn build_out_from_gcode_is_path_job_not_centred_scaffold() {
        let lines = [
            "G0 X0 Y0",
            "G1 X10 Y0 S20 F1000",
            "G1 X10 Y10 S20 F1000",
            "G1 X0 Y10 S20 F1000",
        ]
        .map(str::to_string);
        let got = build_out_from_gcode_lines(&lines, "SAVE").expect("build");
        let want = build_centred_job_out("SAVE", 10.0, 10.0).expect("bbox");
        assert_ne!(got, want, "Save/Start-when-ungated must not be extents-only scaffold");
        let (name, w, h) = inspect_out_file(&got).expect("inspect");
        assert_eq!(name, "SAVE");
        assert!((w - 10.0).abs() < 0.02, "w={w}");
        assert!((h - 10.0).abs() < 0.02, "h={h}");
        let f = crate::topwisdom::decode(&got).expect("decode");
        assert!(f.body.iter().any(|&b| b == op::MOVE_FULL));
        // AABB outline: 80 + 82 pad + a0 corners (same bytes Start would send).
        let path0 = first_path_offset(&f.body).expect("path");
        let end = f.body.len() - BODY_SECTION_END.len();
        let ops = decode_path_ops(&f.body[path0..end]).expect("ops");
        assert!(matches!(ops[0], PathOp::AbsXy { .. }));
        assert!(ops.iter().any(|o| matches!(o, PathOp::PairA0 { .. })));
    }

    #[test]
    fn inspect_out_round_trips_scaffold_size() {
        let bytes = build_centred_job_out("IMP", 12.5, 8.0).expect("build");
        let (name, w, h) = inspect_out_file(&bytes).expect("inspect");
        assert_eq!(name, "IMP");
        assert!((w - 12.5).abs() < 1e-6, "w={w}");
        assert!((h - 8.0).abs() < 1e-6, "h={h}");
    }
}
