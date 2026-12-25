//! Links made in a checkout or a copied folder. A junction, unlike a symlink, needs no privilege on Windows, so one is always
//! made and copied as a junction.

#![allow(clippy::disallowed_methods, clippy::disallowed_types, reason = "every blocking std::fs call in this module is the body of a lane job")]

use std::io;
use std::path::Path;

/// Makes `to` the link `from` is, leading where it leads.
pub fn copy_link(from: &Path, to: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(std::fs::read_link(from)?, to)
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileTypeExt;
        if let Some(data) = reparse::mount_point(from)? {
            return reparse::make_mount_point(to, &data);
        }
        let target = std::fs::read_link(from)?;
        if std::fs::symlink_metadata(from)?.file_type().is_symlink_dir() {
            std::os::windows::fs::symlink_dir(target, to)
        } else {
            std::os::windows::fs::symlink_file(target, to)
        }
    }
}

#[cfg(windows)]
pub use reparse::junction;
#[cfg(all(test, windows))]
pub(crate) use reparse::mount_point;

#[cfg(windows)]
mod reparse {
    use std::fs::File;
    use std::fs::OpenOptions;
    use std::io;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use std::path::Path;
    use std::ptr::null;
    use std::ptr::null_mut;

    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS;
    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
    use windows_sys::Win32::System::IO::DeviceIoControl;
    use windows_sys::Win32::System::Ioctl::FSCTL_GET_REPARSE_POINT;
    use windows_sys::Win32::System::Ioctl::FSCTL_SET_REPARSE_POINT;

    const IO_REPARSE_TAG_MOUNT_POINT: u32 = 0xA000_0003;
    const MAXIMUM_REPARSE_DATA_BUFFER_SIZE: usize = 16 * 1024;

    fn mount_point_buffer(source: &Path) -> io::Result<Vec<u8>> {
        let invalid = || io::Error::new(io::ErrorKind::InvalidInput, "invalid junction target");
        let source = source.to_str().ok_or_else(invalid)?;
        let target = source.strip_prefix(r"\\?\").unwrap_or(source).replace('/', "\\");
        if !Path::new(&target).is_absolute() || target.starts_with('\\') || target.contains('\0') {
            return Err(invalid());
        }
        let substitute = format!(r"\??\{target}");
        let sub_len = substitute.encode_utf16().count() * 2;
        let print_len = target.encode_utf16().count() * 2;
        // MountPointReparseBuffer has four WORDs, then two NUL-terminated strings; lengths exclude terminators.
        let data_len = 8 + sub_len + 2 + print_len + 2;
        if 8 + data_len > MAXIMUM_REPARSE_DATA_BUFFER_SIZE {
            return Err(invalid());
        }
        let mut data = Vec::with_capacity(8 + data_len);
        data.extend(IO_REPARSE_TAG_MOUNT_POINT.to_le_bytes());
        for field in [data_len, 0, 0, sub_len, sub_len + 2, print_len] {
            data.extend((field as u16).to_le_bytes());
        }
        for name in [substitute, target] {
            data.extend(name.encode_utf16().chain(Some(0)).flat_map(u16::to_le_bytes));
        }
        Ok(data)
    }

    /// A junction at `dest` to the folder `source`.
    pub fn junction(source: &Path, dest: &Path) -> io::Result<()> {
        make_mount_point(dest, &mount_point_buffer(source)?)
    }

    /// The link at `path` itself, not what it leads to.
    fn open_link(options: &mut OpenOptions, path: &Path) -> io::Result<File> {
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS).open(path)
    }

    /// The reparse data of the junction at `path`; `None` for another kind of link.
    pub(crate) fn mount_point(path: &Path) -> io::Result<Option<Vec<u8>>> {
        let link = open_link(OpenOptions::new().access_mode(0), path)?;
        let mut data = vec![0u8; MAXIMUM_REPARSE_DATA_BUFFER_SIZE];
        let mut returned = 0;
        // SAFETY: the handle and the buffer, whose length is the one given, outlive this synchronous call.
        let ok = unsafe {
            DeviceIoControl(link.as_raw_handle(), FSCTL_GET_REPARSE_POINT, null(), 0, data.as_mut_ptr().cast(), data.len() as u32, &mut returned, null_mut())
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        data.truncate(returned as usize);
        Ok(data.starts_with(&IO_REPARSE_TAG_MOUNT_POINT.to_le_bytes()).then_some(data))
    }

    pub(super) fn make_mount_point(dest: &Path, data: &[u8]) -> io::Result<()> {
        std::fs::create_dir(dest)?;
        let made = open_link(OpenOptions::new().write(true), dest).and_then(|folder| {
            let mut returned = 0;
            // SAFETY: the handle and `data` outlive this synchronous call, which has no output buffer.
            let ok = unsafe {
                DeviceIoControl(
                    folder.as_raw_handle(),
                    FSCTL_SET_REPARSE_POINT,
                    data.as_ptr().cast(),
                    data.len() as u32,
                    null_mut(),
                    0,
                    &mut returned,
                    null_mut(),
                )
            };
            if ok == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
        });
        if made.is_err() {
            let _ = std::fs::remove_dir(dest);
        }
        made
    }
}
