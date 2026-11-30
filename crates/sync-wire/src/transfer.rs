use super::{delta::Recipe, hash, validate_hash, Result, WireError};

pub const MAX_BATCH_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_BATCH_OBJECTS: usize = 1024;
/// A full chunk takes about 8.4 seconds at 1 Mbps, leaving room for RTT and
/// verification within request deadlines. The hard wire ceiling stays 8 MiB.
pub const UPLOAD_CHUNK_BYTES: usize = 1024 * 1024;
/// The reply target both sides plan against: one 4 MiB body, its 45 bytes of
/// frame envelope and the eight-byte batch header. The 8 MiB wire ceiling and
/// the object limit above are unchanged.
pub const PREFERRED_BATCH_BYTES: usize = 4 * 1024 * 1024 + 53;
#[derive(Debug)]
pub enum Frame<B = Vec<u8>> {
    Full(B),
    Delta(Recipe),
    FullRequired { hash: String, size: u64 },
}

/// The digest and immutable bytes verified together at an ingress boundary.
#[derive(Debug)]
pub struct VerifiedBody {
    digest: String,
    bytes: Vec<u8>,
}
impl VerifiedBody {
    pub fn check(bytes: Vec<u8>, expected: &str) -> Result<Self> {
        let digest = hash(&bytes);
        if digest != expected {
            return Err(WireError("hash-mismatch"));
        }
        Ok(Self { digest, bytes })
    }
    pub fn digest(&self) -> &str {
        &self.digest
    }
    pub fn as_slice(&self) -> &[u8] {
        &self.bytes
    }
    pub fn into_parts(self) -> (String, Vec<u8>) {
        (self.digest, self.bytes)
    }
}
impl AsRef<[u8]> for VerifiedBody {
    fn as_ref(&self) -> &[u8] {
        self.as_slice()
    }
}
/// Returns the wire length without reading or copying full-frame bodies.
pub fn encoded_len(frames: &[Frame]) -> Result<usize> {
    frame_lengths(frames)
}
pub fn encoded_len_verified(frames: &[Frame<VerifiedBody>]) -> Result<usize> {
    frame_lengths(frames)
}
fn frame_lengths<B: AsRef<[u8]>>(frames: &[Frame<B>]) -> Result<usize> {
    if frames.len() > MAX_BATCH_OBJECTS {
        return Err(WireError("too-many-frames"));
    }
    let mut length = 8usize;
    for frame in frames {
        let payload = match frame {
            Frame::Full(bytes) => 41usize.checked_add(bytes.as_ref().len()),
            Frame::Delta(recipe) => recipe.encoded_len()?.checked_add(1),
            Frame::FullRequired { hash, .. } => {
                validate_hash(hash)?;
                Some(41)
            }
        }
        .ok_or(WireError("batch-too-large"))?;
        length = length
            .checked_add(4)
            .and_then(|n| n.checked_add(payload))
            .filter(|n| *n <= MAX_BATCH_BYTES)
            .ok_or(WireError("batch-too-large"))?;
    }
    Ok(length)
}
pub fn encode(frames: &[Frame]) -> Result<Vec<u8>> {
    encode_frames(frames, |payload, bytes| {
        let digest = hash(bytes);
        #[cfg(any(test, feature = "source-observer"))]
        super::delta::source_test_observer::completed(
            &digest,
            "transfer-full-encode-sha256",
            bytes.len(),
        );
        put_hash(payload, &digest);
    })
}
pub fn encode_verified(frames: &[Frame<VerifiedBody>]) -> Result<Vec<u8>> {
    encode_frames(frames, |payload, body| put_hash(payload, body.digest()))
}
fn encode_frames<B: AsRef<[u8]>>(
    frames: &[Frame<B>],
    put_digest: impl Fn(&mut Vec<u8>, &B),
) -> Result<Vec<u8>> {
    if frames.len() > MAX_BATCH_OBJECTS {
        return Err(WireError("too-many-frames"));
    }
    let mut out = b"RNSB".to_vec();
    out.extend((frames.len() as u32).to_be_bytes());
    for frame in frames {
        let mut payload = Vec::new();
        match frame {
            Frame::Full(body) => {
                payload.push(0);
                put_digest(&mut payload, body);
                let bytes = body.as_ref();
                payload.extend((bytes.len() as u64).to_be_bytes());
                payload.extend(bytes);
            }
            Frame::Delta(recipe) => {
                payload.push(1);
                payload.extend(recipe.encode()?);
            }
            Frame::FullRequired { hash, size } => {
                validate_hash(hash)?;
                payload.push(2);
                put_hash(&mut payload, hash);
                payload.extend(size.to_be_bytes());
            }
        }
        if out.len() + 4 + payload.len() > MAX_BATCH_BYTES {
            return Err(WireError("batch-too-large"));
        }
        out.extend((payload.len() as u32).to_be_bytes());
        out.extend(payload);
    }
    Ok(out)
}
pub fn decode(bytes: &[u8]) -> Result<Vec<Frame>> {
    decode_frames(bytes, |_, bytes| bytes.to_vec())
}
pub fn decode_verified(bytes: &[u8]) -> Result<Vec<Frame<VerifiedBody>>> {
    decode_frames(bytes, |digest, bytes| VerifiedBody {
        digest,
        bytes: bytes.to_vec(),
    })
}
fn decode_frames<B: AsRef<[u8]>>(
    bytes: &[u8],
    full: impl Fn(String, &[u8]) -> B,
) -> Result<Vec<Frame<B>>> {
    if bytes.len() > MAX_BATCH_BYTES {
        return Err(WireError("batch-too-large"));
    }
    let mut input = bytes;
    if take(&mut input, 4)? != b"RNSB" {
        return Err(WireError("invalid-magic"));
    }
    let count = u32::from_be_bytes(take(&mut input, 4)?.try_into().unwrap()) as usize;
    if count > MAX_BATCH_OBJECTS {
        return Err(WireError("too-many-frames"));
    }
    let mut frames = Vec::new();
    let mut restored = 0u64;
    for _ in 0..count {
        let size = u32::from_be_bytes(take(&mut input, 4)?.try_into().unwrap()) as usize;
        let mut payload = take(&mut input, size)?;
        let frame = match take(&mut payload, 1)?[0] {
            codec @ (0 | 2) => {
                let digest = get_hash(&mut payload)?;
                let size = u64::from_be_bytes(take(&mut payload, 8)?.try_into().unwrap());
                if codec == 2 {
                    Frame::FullRequired { hash: digest, size }
                } else {
                    if size > MAX_BATCH_BYTES as u64 {
                        return Err(WireError("frame-too-large"));
                    }
                    let bytes = take(&mut payload, size as usize)?;
                    let actual = hash(bytes);
                    #[cfg(any(test, feature = "source-observer"))]
                    super::delta::source_test_observer::completed(
                        &digest,
                        "transfer-full-decode-sha256",
                        bytes.len(),
                    );
                    if actual != digest {
                        #[cfg(any(test, feature = "source-observer"))]
                        super::delta::source_test_observer::failed(
                            &digest,
                            "transfer-full-decode-sha256",
                        );
                        return Err(WireError("hash-mismatch"));
                    }
                    Frame::Full(full(actual, bytes))
                }
            }
            1 => {
                let recipe = Recipe::decode(payload)?;
                payload = &[];
                Frame::Delta(recipe)
            }
            _ => return Err(WireError("unsupported-codec")),
        };
        if !payload.is_empty() {
            return Err(WireError("trailing-bytes"));
        }
        restored += match &frame {
            Frame::Full(bytes) => bytes.as_ref().len() as u64,
            Frame::Delta(recipe) => recipe.target_size,
            Frame::FullRequired { .. } => 0,
        };
        if restored > 32 * 1024 * 1024 {
            return Err(WireError("batch-materialization-limit"));
        }
        frames.push(frame);
    }
    if !input.is_empty() {
        return Err(WireError("trailing-bytes"));
    }
    Ok(frames)
}
fn put_hash(out: &mut Vec<u8>, digest: &str) {
    for i in (0..64).step_by(2) {
        out.push(u8::from_str_radix(&digest[i..i + 2], 16).unwrap());
    }
}
fn get_hash(input: &mut &[u8]) -> Result<String> {
    Ok(take(input, 32)?
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}
fn take<'a>(input: &mut &'a [u8], count: usize) -> Result<&'a [u8]> {
    if count > input.len() {
        return Err(WireError("truncated-frame"));
    }
    let (head, tail) = input.split_at(count);
    *input = tail;
    Ok(head)
}
