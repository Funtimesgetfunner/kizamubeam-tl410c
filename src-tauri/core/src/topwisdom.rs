//! TopWisdom `.out` job-file container (TL-410C and related DSP controllers).
//!
//! Derived by static analysis of AutoLaser's `SendData.dll`
//! (`TZ_WorkData2File` at `0x1800039a0`) and verified byte-for-byte against a
//! real file produced by AutoLaser 3.5.4 (see `tests/topwisdom_out.rs`).
//!
//! Only the parts confirmed by ground truth are implemented here. Body opcode
//! semantics are largely unknown, so a decoded body is carried through
//! verbatim rather than regenerated.
//!
//! # Layout
//!
//! The whole file is XOR-obfuscated with a single byte. After de-obfuscation:
//!
//! ```text
//! 0x00  1  0xe2                 magic
//! 0x01  1  0x00                 subtype
//! 0x02  4  payload length       28 bits as four 7-bit digits; value = total - 0x14
//! 0x06  1  0xe2                 magic
//! 0x07  1  0x01                 subtype
//! 0x08  24 filename             ASCII, NUL padded
//! 0x20  .. body
//! ...   2  0xe3 0x02            trailer, excluded from the checksum
//! ...   2  checksum             16 bits as two 7-bit digits
//! ```

/// Single-byte XOR applied to the whole file.
pub const XOR_KEY: u8 = 0x63;
/// Record magic seen at offsets 0 and 6.
pub const MAGIC: u8 = 0xE2;
/// Seed for the XOR checksum accumulator (per-build constant).
pub const CHECKSUM_SEED: u8 = 0x2A;
/// Filename slot width in bytes.
pub const FILENAME_SIZE: usize = 24;
/// AutoLaser leaves `c5 00 00` in the last three bytes of the 24-byte name slot
/// (plain `0x1d..0x20`). Panel LCD preview expects this pad (KB NUL-only was blank).
pub const FILENAME_AUTOLASER_PAD: [u8; 3] = [0xC5, 0x00, 0x00];
/// Offset of [`FILENAME_AUTOLASER_PAD`] inside the plaintext header.
pub const FILENAME_AUTOLASER_PAD_AT: usize = 0x1D;

/// Sanitize a controller upload name for the 24-byte `.out` header slot.
///
/// Keeps ASCII letters, digits, `_`, `-`; strips a trailing `.out`; empty → `KIZAMU`.
pub fn sanitize_out_filename(name: &str) -> String {
    let stem = name
        .trim()
        .trim_end_matches(".out")
        .trim_end_matches(".OUT");
    let mut out = String::new();
    for c in stem.chars() {
        if out.len() >= FILENAME_SIZE {
            break;
        }
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
            out.push(c);
        }
    }
    if out.is_empty() {
        "KIZAMU".into()
    } else {
        out
    }
}
/// Header size: 8-byte prefix plus the filename slot.
pub const HEADER_SIZE: usize = 8 + FILENAME_SIZE;
/// The length field encodes `total_len - LENGTH_BIAS`.
pub const LENGTH_BIAS: usize = 0x14;
/// Checksum coverage starts here (inside the filename slot).
const CHECKSUM_START: usize = 0x14;
/// Checksum covers `total_len - CHECKSUM_TRAILER` bytes.
const CHECKSUM_TRAILER: usize = 0x18;
/// Trailer between body and checksum.
pub const TRAILER: [u8; 2] = [0xE3, 0x02];

/// Errors from parsing or building a `.out` file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OutError {
    /// File is shorter than the smallest possible valid file.
    TooShort(usize),
    /// Byte 0 was not the expected magic.
    BadMagic(u8),
    /// Byte 6 was not the expected magic.
    BadSecondMagic(u8),
    /// The length field disagrees with the actual file size.
    LengthMismatch { field: usize, actual: usize },
    /// The stored checksum does not match the computed one.
    ChecksumMismatch { stored: u16, computed: u16 },
    /// The declared length exceeds the 28-bit field.
    LengthOverflow(usize),
}

impl core::fmt::Display for OutError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            OutError::TooShort(n) => write!(f, "file too short: {n} bytes"),
            OutError::BadMagic(b) => write!(f, "bad magic 0x{b:02x}, expected 0x{MAGIC:02x}"),
            OutError::BadSecondMagic(b) => write!(f, "bad second magic 0x{b:02x}, expected 0x{MAGIC:02x}"),
            OutError::LengthMismatch { field, actual } => {
                write!(f, "length field says {field}, file is {actual}")
            }
            OutError::ChecksumMismatch { stored, computed } => {
                write!(f, "checksum mismatch: stored 0x{stored:04x}, computed 0x{computed:04x}")
            }
            OutError::LengthOverflow(n) => write!(f, "length {n} exceeds the 28-bit field"),
        }
    }
}

impl std::error::Error for OutError {}

/// XOR every byte with `key`.
pub fn xor_all(data: &[u8], key: u8) -> Vec<u8> {
    data.iter().map(|b| b ^ key).collect()
}

/// Encode a value as four 7-bit digits, most significant first.
pub fn encode_u28_7bit(value: usize) -> Result<[u8; 4], OutError> {
    if value >= (1 << 28) {
        return Err(OutError::LengthOverflow(value));
    }
    Ok([
        ((value >> 21) & 0x7F) as u8,
        ((value >> 14) & 0x7F) as u8,
        ((value >> 7) & 0x7F) as u8,
        (value & 0x7F) as u8,
    ])
}

/// Decode four 7-bit digits into a value.
pub fn decode_u28_7bit(b: &[u8]) -> Option<usize> {
    if b.len() < 4 {
        return None;
    }
    Some(
        (((b[0] & 0x7F) as usize) << 21)
            | (((b[1] & 0x7F) as usize) << 14)
            | (((b[2] & 0x7F) as usize) << 7)
            | ((b[3] & 0x7F) as usize),
    )
}

/// XOR-accumulated checksum over the de-obfuscated buffer.
pub fn checksum(plain: &[u8]) -> Result<u16, OutError> {
    let total = plain.len();
    let count = total.checked_sub(CHECKSUM_TRAILER).ok_or(OutError::TooShort(total))?;
    if CHECKSUM_START + count > total {
        return Err(OutError::TooShort(total));
    }
    let mut acc = CHECKSUM_SEED;
    for &b in &plain[CHECKSUM_START..CHECKSUM_START + count] {
        acc ^= b;
    }
    Ok(acc as u16)
}

/// A decoded `.out` file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutFile {
    /// Plaintext header, `HEADER_SIZE` bytes, preserved so unknown fields survive.
    pub header: Vec<u8>,
    /// Body bytes between the header and the trailer.
    pub body: Vec<u8>,
    /// Two trailer bytes (normally `[0xE3, 0x02]`).
    pub trailer: [u8; 2],
}

impl OutFile {
    /// Build a new file with the given filename and body.
    ///
    /// Stamps AutoLaser filename padding [`FILENAME_AUTOLASER_PAD`] at
    /// [`FILENAME_AUTOLASER_PAD_AT`] (does not overwrite name bytes if the stem
    /// reaches that far).
    pub fn new(filename: &str, body: Vec<u8>) -> Self {
        let mut header = vec![0u8; HEADER_SIZE];
        header[0] = MAGIC;
        header[1] = 0x00;
        header[6] = MAGIC;
        header[7] = 0x01;
        let name = filename.as_bytes();
        let n = name.len().min(FILENAME_SIZE);
        header[8..8 + n].copy_from_slice(&name[..n]);
        // Pad only where still NUL (short names). Long 24-char stems keep their bytes.
        for (i, &b) in FILENAME_AUTOLASER_PAD.iter().enumerate() {
            let at = FILENAME_AUTOLASER_PAD_AT + i;
            if header[at] == 0 {
                header[at] = b;
            }
        }
        Self { header, body, trailer: TRAILER }
    }

    /// The filename stored in the header slot.
    pub fn filename(&self) -> String {
        self.header[8..HEADER_SIZE]
            .iter()
            .take_while(|&&b| b != 0)
            .map(|&b| if (0x20..0x7F).contains(&b) { b as char } else { '?' })
            .collect()
    }

    /// Serialise to de-obfuscated bytes.
    pub fn to_plain(&self) -> Result<Vec<u8>, OutError> {
        if self.header.len() != HEADER_SIZE {
            return Err(OutError::TooShort(self.header.len()));
        }
        let total = HEADER_SIZE + self.body.len() + 4;
        let mut buf = Vec::with_capacity(total);
        buf.extend_from_slice(&self.header);
        let len_field = encode_u28_7bit(total - LENGTH_BIAS)?;
        buf[2..6].copy_from_slice(&len_field);
        buf.extend_from_slice(&self.body);
        buf.extend_from_slice(&self.trailer);
        buf.extend_from_slice(&[0, 0]);

        let chk = checksum(&buf)?;
        let n = buf.len();
        buf[n - 2] = ((chk >> 7) & 0x7F) as u8;
        buf[n - 1] = (chk & 0x7F) as u8;
        Ok(buf)
    }

    /// Serialise to the on-disk (obfuscated) form.
    pub fn to_bytes(&self) -> Result<Vec<u8>, OutError> {
        Ok(xor_all(&self.to_plain()?, XOR_KEY))
    }
}

/// Parse an on-disk `.out` file.
pub fn decode(data: &[u8]) -> Result<OutFile, OutError> {
    if data.len() < HEADER_SIZE + 4 {
        return Err(OutError::TooShort(data.len()));
    }
    let plain = xor_all(data, XOR_KEY);
    if plain[0] != MAGIC {
        return Err(OutError::BadMagic(plain[0]));
    }
    if plain[6] != MAGIC {
        return Err(OutError::BadSecondMagic(plain[6]));
    }
    let field = decode_u28_7bit(&plain[2..6]).ok_or(OutError::TooShort(plain.len()))?;
    let expected = field + LENGTH_BIAS;
    if expected != plain.len() {
        return Err(OutError::LengthMismatch { field: expected, actual: plain.len() });
    }
    let n = plain.len();
    let stored = (((plain[n - 2] & 0x7F) as u16) << 7) | ((plain[n - 1] & 0x7F) as u16);
    let computed = checksum(&plain)?;
    if stored != computed {
        return Err(OutError::ChecksumMismatch { stored, computed });
    }
    Ok(OutFile {
        header: plain[..HEADER_SIZE].to_vec(),
        body: plain[HEADER_SIZE..n - 4].to_vec(),
        trailer: [plain[n - 4], plain[n - 3]],
    })
}
