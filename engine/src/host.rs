use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::Write,
    os::unix::{
        fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
        io::AsRawFd,
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::Command,
};
include!(concat!(env!("OUT_DIR"), "/host.rs"));

fn private(dir: &Path) -> crate::Result<()> {
    fs::DirBuilder::new()
        .mode(0o700)
        .recursive(true)
        .create(dir)?;
    let m = dir.symlink_metadata()?;
    if !m.is_dir() || m.uid() != unsafe { libc::geteuid() } || m.mode() & 0o077 != 0 {
        return Err("unsafe runtime directory".into());
    }
    Ok(())
}
fn lease(base: &Path) -> crate::Result<fs::File> {
    let lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(base.join("books.sqlite.lock"))?;
    let m = lock.metadata()?;
    if !m.is_file()
        || m.nlink() != 1
        || m.uid() != unsafe { libc::geteuid() }
        || m.mode() & 0o077 != 0
    {
        return Err("unsafe server lock".into());
    }
    let fd = lock.as_raw_fd();
    if unsafe { libc::flock(fd, libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err("another server holds the books".into());
    }
    if unsafe { libc::fcntl(fd, libc::F_SETFD, 0) } < 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(lock)
}
fn manifest(h: &mut Sha256, name: &str, bytes: &[u8]) {
    h.update((name.len() as u64).to_le_bytes());
    h.update(name);
    h.update(Sha256::digest(bytes));
}
pub fn run(args: &[String]) -> crate::Result<()> {
    if unsafe { libc::geteuid() } == 0 {
        return Err("run as the product service user".into());
    }
    let base = env::var_os("OPENDYNAMICS_DATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env::var_os("HOME").unwrap_or_default()).join(
                if cfg!(target_os = "macos") {
                    "Library/Application Support/ac.zeo.opendynamics"
                } else {
                    ".local/share/ac.zeo/opendynamics"
                },
            )
        });
    let server = args[0] == "server";
    let lock = if server {
        if !base.try_exists()? {
            private(&base)?
        }
        if base.is_symlink() {
            return Err("linked data directory".into());
        }
        Some(lease(&base)?)
    } else {
        None
    };
    let runtime = if server {
        let parent = env::var_os("RUNTIME_DIRECTORY")
            .map(PathBuf::from)
            .unwrap_or_else(|| base.join("runtime"));
        private(&parent)?;
        // Only a process holding this book's lease may remove its previous generation.
        let dir = parent.join(format!(
            "server-{}",
            crate::hash(fs::canonicalize(&base)?.as_os_str().as_encoded_bytes())
        ));
        if dir.try_exists()? {
            private(&dir)?;
            fs::remove_dir_all(&dir)?
        }
        dir
    } else if matches!(args[0].as_str(), "backup" | "migrate-paths" | "upgrade") {
        PathBuf::from(env::var("HOME")?).join(".config/ac.zeo/opendynamics/runtime")
    } else {
        base.join("runtime")
    };
    private(&runtime)?;
    let tmp = tempfile::Builder::new()
        .prefix("host-")
        .tempdir_in(runtime)?;
    let mut expected = Sha256::new();
    let mut actual = Sha256::new();
    for (name, bytes) in HOST {
        let p = tmp.path().join(name);
        fs::create_dir_all(p.parent().unwrap())?;
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&p)?
            .write_all(bytes)?;
        manifest(&mut expected, name, bytes);
    }
    for (name, _) in HOST {
        manifest(&mut actual, name, &fs::read(tmp.path().join(name))?)
    }
    if expected.finalize() != actual.finalize() {
        return Err("embedded application digest mismatch".into());
    }
    let mut cmd = Command::new("node");
    cmd.env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .env("OD_EXECUTABLE", env::current_exe()?)
        .env(
            "OD_BUILD",
            option_env!("OD_COMMIT").unwrap_or("000000000000"),
        )
        .env("OD_TIME", option_env!("OD_RELEASED_AT").unwrap_or(""))
        .arg(tmp.path().join("apps/api/src/cli.ts"))
        .args(args);
    if let Some(held) = lock {
        cmd.env("OD_SERVER_FD", held.as_raw_fd().to_string());
        // Same PID, same lock, same signal target. exec returns only on error.
        return Err(cmd.exec().into());
    }
    let status = cmd.status()?;
    drop(tmp);
    if !status.success() {
        std::process::exit(status.code().unwrap_or(1))
    }
    Ok(())
}
