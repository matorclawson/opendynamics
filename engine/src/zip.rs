use crate::Result;
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
    path::Path,
};
struct Entry<'a> {
    file: &'a mut File,
    sha: Sha256,
    crc: crc32fast::Hasher,
    size: u64,
    limit: u64,
}
impl Write for Entry<'_> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if bytes.len() as u64 > self.limit - self.size {
            return Err(std::io::Error::other(
                "archive too large; export a shorter period",
            ));
        }
        let n = self.file.write(bytes)?;
        self.crc.update(&bytes[..n]);
        self.sha.update(&bytes[..n]);
        self.size += n as u64;
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.file.flush()
    }
}
pub struct Archive {
    file: File,
    directory: Vec<u8>,
    count: u16,
}
impl Archive {
    pub fn new(dir: &Path) -> Result<Self> {
        Ok(Self {
            file: tempfile::tempfile_in(dir)?,
            directory: vec![],
            count: 0,
        })
    }
    pub fn add(&mut self, name: &str, data: &[u8]) -> Result<()> {
        self.stream(name, data)?;
        Ok(())
    }
    // A private seekable file allows patching STORE headers without a data descriptor.
    pub fn stream(&mut self, name: &str, mut data: impl Read) -> Result<(usize, String)> {
        self.write_entry(name, |out| {
            let mut buf = [0u8; 65536];
            loop {
                let n = data.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                out.write_all(&buf[..n])?
            }
            Ok(())
        })
    }
    pub fn write_entry(
        &mut self,
        name: &str,
        emit: impl FnOnce(&mut dyn Write) -> Result<()>,
    ) -> Result<(usize, String)> {
        if self.count >= 0xfffe {
            return Err("too many files for one archive".into());
        }
        let offset = self.file.stream_position()?;
        let mut header = vec![];
        for n in [20u16, 0, 0, 0, 0x21] {
            header.extend(n.to_le_bytes())
        }
        header.extend([0; 12]);
        header.extend(u16::try_from(name.len())?.to_le_bytes());
        header.extend([0; 2]);
        self.file.write_all(&0x04034b50u32.to_le_bytes())?;
        self.file.write_all(&header)?;
        self.file.write_all(name.as_bytes())?;
        let limit = 0x60000000u64
            .checked_sub(offset + 30 + name.len() as u64)
            .ok_or("archive too large")?;
        let mut entry = Entry {
            file: &mut self.file,
            sha: Sha256::new(),
            crc: crc32fast::Hasher::new(),
            size: 0,
            limit,
        };
        emit(&mut entry)?;
        let Entry { crc, sha, size, .. } = entry;
        header[10..14].copy_from_slice(&crc.finalize().to_le_bytes());
        header[14..22].copy_from_slice(&(size as u32).to_le_bytes().repeat(2));
        self.file.seek(SeekFrom::Start(offset + 14))?;
        self.file.write_all(&header[10..22])?;
        self.file.seek(SeekFrom::End(0))?;
        self.directory.extend(0x02014b50u32.to_le_bytes());
        self.directory.extend(20u16.to_le_bytes());
        self.directory.extend(header);
        self.directory.extend([0; 10]);
        self.directory.extend((offset as u32).to_le_bytes());
        self.directory.extend(name.as_bytes());
        self.count += 1;
        Ok((size as usize, format!("{:x}", sha.finalize())))
    }
    pub fn finish(mut self) -> Result<File> {
        let offset = self.file.stream_position()? as u32;
        self.file.write_all(&self.directory)?;
        self.file.write_all(&0x06054b50u32.to_le_bytes())?;
        self.file.write_all(&[0; 4])?;
        self.file.write_all(&self.count.to_le_bytes().repeat(2))?;
        self.file
            .write_all(&(self.directory.len() as u32).to_le_bytes())?;
        self.file.write_all(&offset.to_le_bytes())?;
        self.file.write_all(&[0; 2])?;
        self.file.sync_all()?;
        self.file.rewind()?;
        Ok(self.file)
    }
}
