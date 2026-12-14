use super::{MAX_MANIFEST, RELEASES, Release, decode_hex, verify_release};
use ed25519_dalek::VerifyingKey;
use std::{
    fs::{self, OpenOptions},
    io::{self, Read},
    os::windows::fs::{MetadataExt, OpenOptionsExt},
    path::PathBuf,
    process::Command,
    time::{Duration, SystemTime},
};
use tempfile::TempPath;
use windows::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
};

fn public_key() -> Option<VerifyingKey> {
    VerifyingKey::from_bytes(&decode_hex(option_env!("SDIR_UPDATE_PUBLIC_KEY")?)?).ok()
}

pub fn available() -> bool {
    if public_key().is_none() || std::env::var_os("SDIR_PROFILE_DIR").is_some() {
        return false;
    }
    let Some(base) = std::env::var_os("LOCALAPPDATA") else {
        return false;
    };
    let install = PathBuf::from(base).join("Programs").join("SDIR");
    if install.join("portable.flag").exists() || !install.join("sdir.install-receipt").is_file() {
        return false;
    }
    matches!((std::env::current_exe().and_then(fs::canonicalize), fs::canonicalize(install.join("SDIR.exe"))),
        (Ok(actual), Ok(expected)) if actual == expected)
}

fn client(timeout: Duration) -> ureq::Agent {
    use ureq::tls::{RootCerts, TlsConfig, TlsProvider};
    ureq::Agent::config_builder()
        .tls_config(
            TlsConfig::builder()
                .provider(TlsProvider::NativeTls)
                .root_certs(RootCerts::PlatformVerifier)
                .build(),
        )
        .https_only(true)
        .timeout_global(Some(timeout))
        .max_redirects(4)
        .build()
        .into()
}

fn fetch_manifest(agent: &ureq::Agent, name: &str, limit: usize) -> Result<Vec<u8>, &'static str> {
    let mut bytes = Vec::new();
    agent
        .get(format!("{RELEASES}/latest/download/{name}"))
        .call()
        .map_err(|_| "GitHub에서 업데이트 정보를 가져오지 못했습니다.")?
        .into_body()
        .into_reader()
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "업데이트 정보를 읽지 못했습니다.")?;
    Ok(bytes)
}

pub fn check() -> Result<Option<Release>, &'static str> {
    let key = public_key().ok_or("업데이트 공개 키가 설정되지 않았습니다.")?;
    let agent = client(Duration::from_secs(15));
    let manifest = fetch_manifest(&agent, "latest.json", MAX_MANIFEST)?;
    let signature = fetch_manifest(&agent, "latest.json.sig", 64)?;
    let current =
        semver::Version::parse(env!("CARGO_PKG_VERSION")).expect("Cargo package version is semver");
    verify_release(&current, &key, &manifest, &signature)
}

fn staging() -> io::Result<PathBuf> {
    let path = crate::settings::data_dir().join("updates");
    fs::create_dir_all(&path)?;
    if fs::symlink_metadata(&path)?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "update directory is a reparse point",
        ));
    }
    Ok(path)
}

fn cleanup_staging(path: &std::path::Path) {
    let Ok(entries) = fs::read_dir(path) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !name.starts_with("sdir-update-") || !name.ends_with(".exe") {
            continue;
        }
        if entry.metadata().is_ok_and(|metadata| {
            metadata.is_file()
                && metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 == 0
                && metadata
                    .modified()
                    .ok()
                    .and_then(|time| SystemTime::now().duration_since(time).ok())
                    .is_some_and(|age| age >= Duration::from_secs(24 * 3600))
        }) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

pub struct Prepared {
    release: Release,
    _lock: fs::File,
    path: TempPath,
}

impl Prepared {
    pub fn version(&self) -> &semver::Version {
        &self.release.version
    }

    pub fn start(mut self) -> Result<(), &'static str> {
        let path: &std::path::Path = self.path.as_ref();
        Command::new(path)
            .arg("--update")
            .arg(&self.release.sha256)
            .current_dir(
                path.parent()
                    .ok_or("업데이트 경로를 확인하지 못했습니다.")?,
            )
            .spawn()
            .map_err(|_| "검증한 업데이트 설치 프로그램을 열지 못했습니다.")?;
        // The bootstrapper needs its original path for the elevated service stage.
        self.path.disable_cleanup(true);
        Ok(())
    }
}

pub fn download(release: Release) -> Result<Prepared, &'static str> {
    let path = staging().map_err(|_| "업데이트 임시 폴더를 준비할 수 없습니다.")?;
    cleanup_staging(&path);
    let agent = client(Duration::from_secs(180));
    let response = agent
        .get(release.installer_url())
        .call()
        .map_err(|_| "업데이트 설치 파일을 내려받지 못했습니다.")?;
    let mut file = tempfile::Builder::new()
        .prefix("sdir-update-")
        .suffix(".exe")
        .tempfile_in(path)
        .map_err(|_| "업데이트 파일을 저장할 수 없습니다.")?;
    release
        .verify_copy(response.into_body().into_reader(), &mut file)
        .map_err(|_| "업데이트 파일의 크기 또는 SHA-256이 일치하지 않습니다.")?;
    file.as_file()
        .sync_all()
        .map_err(|_| "업데이트 파일을 저장하지 못했습니다.")?;
    let path = file.into_temp_path();
    let mut lock = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ.0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
        .open(&path)
        .map_err(|_| "업데이트 파일을 고정하지 못했습니다.")?;
    if lock
        .metadata()
        .map_err(|_| "업데이트 파일을 읽지 못했습니다.")?
        .file_attributes()
        & FILE_ATTRIBUTE_REPARSE_POINT.0
        != 0
    {
        return Err("업데이트 파일이 올바른 위치에 있지 않습니다.");
    }
    release
        .verify_copy(&mut lock, io::sink())
        .map_err(|_| "저장된 업데이트 파일이 검증한 내용과 다릅니다.")?;
    Ok(Prepared {
        release,
        path,
        _lock: lock,
    })
}
