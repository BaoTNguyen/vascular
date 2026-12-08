use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use crate::error::Result;

#[derive(Clone, Debug)]
pub struct Spool {
    dir: PathBuf,
}

impl Spool {
    pub fn new(home: impl AsRef<Path>) -> Self {
        Self {
            dir: home.as_ref().join("spool"),
        }
    }

    pub fn active_path(&self) -> PathBuf {
        self.dir.join("pulse.ndjson")
    }

    pub fn draining_path(&self) -> PathBuf {
        self.dir.join("pulse.draining.ndjson")
    }

    pub fn append_line(&self, json_line: &str) -> Result<()> {
        fs::create_dir_all(&self.dir)?;
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.active_path())?;
        file.write_all(json_line.as_bytes())?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        Ok(())
    }

    /// Returns all pending spooled lines ready to drain, rotating the active spool into
    /// a dedicated draining file so concurrent writers never block or lose writes.
    pub fn take_pending(&self) -> Result<Vec<String>> {
        let draining = self.draining_path();
        let active = self.active_path();

        if !draining.exists() && active.exists() {
            fs::rename(&active, &draining)?;
        }
        if !draining.exists() {
            return Ok(Vec::new());
        }

        let raw = fs::read_to_string(&draining)?;
        Ok(raw
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .map(ToOwned::to_owned)
            .collect())
    }

    pub fn mark_drained(&self) -> Result<()> {
        let draining = self.draining_path();
        if draining.exists() {
            fs::remove_file(draining)?;
        }
        Ok(())
    }

    /// Re-writes only un-drained lines back to the draining file if Postgres drops mid-drain.
    pub fn restore_remaining(&self, remaining: &[String]) -> Result<()> {
        if remaining.is_empty() {
            return self.mark_drained();
        }
        fs::create_dir_all(&self.dir)?;
        let tmp = self.dir.join(format!(".drain-tmp-{}", std::process::id()));
        {
            let mut f = OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .open(&tmp)?;
            for line in remaining {
                f.write_all(line.as_bytes())?;
                f.write_all(b"\n")?;
            }
            f.sync_all()?;
        }
        fs::rename(&tmp, self.draining_path())?;
        Ok(())
    }
}
