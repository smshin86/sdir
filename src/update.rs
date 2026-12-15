//! Signed release metadata for the Windows application updater.

use ed25519_dalek::{Signature, VerifyingKey};
use semver::Version;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::io::{self, Read, Write};

const MAX_MANIFEST: usize = 16 * 1024;
const MAX_INSTALLER: u64 = 64 * 1024 * 1024;
const RELEASES: &str = "https://github.com/smshin86/sdir-releases/releases";

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Release {
    schema: u32,
    platform: String,
    pub version: Version,
    bytes: u64,
    sha256: String,
}

fn decode_hex<const N: usize>(text: &str) -> Option<[u8; N]> {
    let text = text.as_bytes();
    if text.len() != N * 2 || !text.iter().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let mut result = [0; N];
    for (target, pair) in result.iter_mut().zip(text.chunks_exact(2)) {
        let pair = std::str::from_utf8(pair).ok()?;
        *target = u8::from_str_radix(pair, 16).ok()?;
    }
    Some(result)
}

fn verify_release(
    current: &Version,
    key: &VerifyingKey,
    manifest: &[u8],
    signature: &[u8],
) -> Result<Option<Release>, &'static str> {
    if manifest.len() > MAX_MANIFEST
        || !Signature::from_slice(signature)
            .is_ok_and(|signature| key.verify_strict(manifest, &signature).is_ok())
    {
        return Err("업데이트 정보의 서명이 올바르지 않습니다.");
    }
    let release: Release = serde_json::from_slice(manifest)
        .map_err(|_| "업데이트 정보의 형식이 올바르지 않습니다.")?;
    if release.schema != 1
        || release.platform != "windows-x64-setup"
        || !release.version.pre.is_empty()
        || !release.version.build.is_empty()
        || !(1..=MAX_INSTALLER).contains(&release.bytes)
        || decode_hex::<32>(&release.sha256).is_none()
    {
        return Err("이 SDIR에서 지원하는 업데이트 정보가 아닙니다.");
    }
    Ok((release.version > *current).then_some(release))
}

impl Release {
    fn installer_url(&self) -> String {
        let version = &self.version;
        format!("{RELEASES}/download/v{version}/SDIR-windows-x64-setup-{version}.exe")
    }

    fn verify_copy(&self, reader: impl Read, mut output: impl Write) -> io::Result<()> {
        let mut reader = reader.take(self.bytes + 1);
        let mut digest = Sha256::new();
        let mut size = 0;
        let mut buffer = [0; 64 * 1024];
        loop {
            let count = reader.read(&mut buffer)?;
            if count == 0 {
                break;
            }
            size += count as u64;
            if size > self.bytes {
                break;
            }
            digest.update(&buffer[..count]);
            output.write_all(&buffer[..count])?;
        }
        let hash: [u8; 32] = digest.finalize().into();
        if size != self.bytes || Some(hash) != decode_hex(&self.sha256) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "installer hash or size mismatch",
            ));
        }
        Ok(())
    }
}

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::{Prepared, available, check, download};

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    fn manifest(version: &str, platform: &str, hash: &str, bytes: u64) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({
            "schema":1, "platform":platform, "version":version, "sha256":hash, "bytes":bytes,
        }))
        .unwrap()
    }

    #[test]
    fn only_signed_newer_stable_windows_releases_are_accepted() {
        let key = SigningKey::from_bytes(&[0x65; 32]);
        let current = Version::parse("0.6.5").unwrap();
        let hash = format!("{:x}", Sha256::digest(b"installer"));
        let payload = manifest("0.6.10", "windows-x64-setup", &hash, 9);
        let signature = key.sign(&payload).to_bytes();
        let release = verify_release(&current, &key.verifying_key(), &payload, &signature)
            .unwrap()
            .unwrap();
        assert!(
            release
                .installer_url()
                .ends_with("/v0.6.10/SDIR-windows-x64-setup-0.6.10.exe")
        );
        let altered = manifest("0.6.11", "windows-x64-setup", &hash, 9);
        assert!(verify_release(&current, &key.verifying_key(), &altered, &signature).is_err());
        for (version, platform, bytes) in [
            ("0.6.6-beta.1", "windows-x64-setup", 9),
            ("0.6.6+build", "windows-x64-setup", 9),
            ("0.6.6", "macos", 9),
            ("0.6.6", "windows-x64-setup", MAX_INSTALLER + 1),
        ] {
            let payload = manifest(version, platform, &hash, bytes);
            assert!(
                verify_release(
                    &current,
                    &key.verifying_key(),
                    &payload,
                    &key.sign(&payload).to_bytes()
                )
                .is_err()
            );
        }
        let older = manifest("0.6.4", "windows-x64-setup", &hash, 9);
        assert!(
            verify_release(
                &current,
                &key.verifying_key(),
                &older,
                &key.sign(&older).to_bytes()
            )
            .unwrap()
            .is_none()
        );
    }

    #[test]
    fn size_and_digest_must_both_match() {
        let bytes = b"example installer";
        let release: Release = serde_json::from_slice(&manifest(
            "0.6.6",
            "windows-x64-setup",
            &format!("{:x}", Sha256::digest(bytes)),
            bytes.len() as u64,
        ))
        .unwrap();
        let mut installed = Vec::new();
        release
            .verify_copy(bytes.as_slice(), &mut installed)
            .unwrap();
        assert_eq!(installed, bytes);
        for bad in [
            b"example installe".as_slice(),
            b"example installar",
            b"example installer!",
        ] {
            assert!(release.verify_copy(bad, io::sink()).is_err());
        }
    }
}
