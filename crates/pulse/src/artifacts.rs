use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use sha2::{Digest, Sha256};

use crate::error::{PulseError, Result};

static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Debug)]
pub struct ArtifactStore {
    root: PathBuf,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StoredArtifact {
    pub hash: String,
    pub rel_path: String,
    pub size_bytes: u64,
}

pub fn sha256_prefixed(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(7 + 64);
    out.push_str("sha256:");
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn validate_hash(hash: &str) -> Result<&str> {
    let Some(hex) = hash.strip_prefix("sha256:") else {
        return Err(PulseError::InvalidArtifactHash(hash.to_owned()));
    };
    if hex.len() != 64
        || !hex
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(PulseError::InvalidArtifactHash(hash.to_owned()));
    }
    Ok(hex)
}

impl ArtifactStore {
    pub fn new(home: impl AsRef<Path>) -> Self {
        Self {
            root: home.as_ref().join("artifacts"),
        }
    }

    pub fn put(&self, bytes: &[u8]) -> Result<StoredArtifact> {
        let hash = sha256_prefixed(bytes);
        let hex = validate_hash(&hash)?;
        let prefix = &hex[..2];
        let rel_path = format!("sha256/{prefix}/{hex}");
        let dir = self.root.join("sha256").join(prefix);
        let final_path = dir.join(hex);

        if final_path.exists() {
            return Ok(StoredArtifact {
                hash,
                rel_path,
                size_bytes: bytes.len() as u64,
            });
        }

        fs::create_dir_all(&dir)?;
        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp_path = dir.join(format!(".tmp-{}-{seq}", std::process::id()));
        {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&tmp_path)?;
            file.write_all(bytes)?;
            file.sync_all()?;
        }
        if let Err(err) = fs::rename(&tmp_path, &final_path) {
            let _ = fs::remove_file(&tmp_path);
            if !final_path.exists() {
                return Err(err.into());
            }
        }

        Ok(StoredArtifact {
            hash,
            rel_path,
            size_bytes: bytes.len() as u64,
        })
    }

    pub fn get(&self, hash: &str) -> Result<Vec<u8>> {
        let hex = validate_hash(hash)?;
        let path = self.root.join("sha256").join(&hex[..2]).join(hex);
        if !path.exists() {
            return Err(PulseError::ArtifactNotFound(hash.to_owned()));
        }
        let bytes = fs::read(&path)?;
        let actual = sha256_prefixed(&bytes);
        if actual != hash {
            return Err(PulseError::ArtifactCorrupt {
                expected: hash.to_owned(),
                actual,
            });
        }
        Ok(bytes)
    }
}
