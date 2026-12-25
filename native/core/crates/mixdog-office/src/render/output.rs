//! Where the PDF of a render lands: at the name asked for, unless a file is there that is not this very render's own from before and
//! unchanged. That one stays as it is, and the PDF takes the next free of `name_2.pdf`, `name_3.pdf`, …, as the page images beside it
//! do (`mixdog_office_pdf::render`). What tells a render's own file is a mark in it.

use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use mixdog_fsio::{ReadProof, WriteProof};
use mixdog_office_base::values::sha256;
use mixdog_office_base::working_copy::{Replace, build_name, is_working_copy, land};
use mixdog_office_base::write_note::WriteNote;

/// The mark: a comment line right before the last `startxref`, with a hash over the name asked for, the name the file took and all
/// the rest of the file. So a render that was changed, moved or copied to another name is no render's own file any more.
const MARK: &[u8] = b"%Mixdog PDF render ";
const STARTXREF: &[u8] = b"startxref";
/// The entry of a signature that names the bytes it covers.
const BYTE_RANGE: &[u8] = b"/ByteRange";
/// The hash of a mark, in hexadecimal digits.
const HASH_LENGTH: usize = 64;

fn last_startxref(pdf: &[u8]) -> Option<usize> {
    pdf.windows(STARTXREF.len()).rposition(|window| window == STARTXREF)
}

/// The mark of `pdf`, a file without one, as the render asked for at `asked` and written at `path`.
fn mark_of(pdf: &[u8], asked: &Path, path: &Path) -> Vec<u8> {
    let name = |path: &Path| {
        let name = path.to_string_lossy().replace('\\', "/");
        if cfg!(windows) { name.to_lowercase() } else { name }
    };
    let hash = sha256([name(asked).as_bytes(), b"\0", name(path).as_bytes(), b"\0", pdf].concat());
    [MARK, hash.as_bytes(), b"\n"].concat()
}

/// Whether the file at `path` is, unchanged, what a render asked for at `asked` wrote there.
fn is_own(held: &[u8], asked: &Path, path: &Path) -> bool {
    let length = MARK.len() + HASH_LENGTH + 1;
    let Some(start) = last_startxref(held).and_then(|end| end.checked_sub(length)) else { return false };
    held[start..].starts_with(MARK) && held[start..start + length] == mark_of(&[&held[..start], &held[start + length..]].concat(), asked, path)
}

/// `pdf` with the mark. A signed one is left alone: a byte more would break its signature.
fn marked(mut pdf: Vec<u8>, asked: &Path, path: &Path) -> Vec<u8> {
    let signed = pdf.windows(BYTE_RANGE.len()).any(|window| window == BYTE_RANGE);
    if !signed && let Some(at) = last_startxref(&pdf).filter(|at| pdf[..*at].ends_with(b"\n") || pdf[..*at].ends_with(b"\r")) {
        let mark = mark_of(&pdf, asked, path);
        drop(pdf.splice(at..at, mark));
    }
    pdf
}

/// What is at a name a render may take.
#[derive(PartialEq, Eq)]
enum Place {
    /// Nothing.
    Free,
    /// The render's own file, or one that is the document byte for byte (a signed one carries no mark), with its fingerprint.
    Own(String),
    Taken,
}

fn place<P: ReadProof>(proof: &P, document: &Path, asked: &Path, path: &Path) -> Result<Place, String> {
    match mixdog_fsio::read(proof, path) {
        // A link that leads nowhere has the name.
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(if mixdog_fsio::is_symlink(proof, path) { Place::Taken } else { Place::Free }),
        Err(error) if !mixdog_fsio::exists(proof, path).unwrap_or(false) => Err(format!("{}: {error}", path.display())),
        Ok(held) if !is_working_copy(path) && (is_own(&held, asked, path) || mixdog_fsio::read(proof, document).is_ok_and(|bytes| bytes == held)) => {
            Ok(Place::Own(sha256(held)))
        }
        _ => Ok(Place::Taken),
    }
}

/// `name.pdf`, `name_2.pdf`, `name_3.pdf`, …
fn numbered(asked: &Path, number: u32) -> PathBuf {
    if number == 1 {
        return asked.to_path_buf();
    }
    let stem = asked.file_stem().map(|stem| stem.to_string_lossy().into_owned()).unwrap_or_default();
    asked.with_file_name(format!("{stem}_{number}.pdf"))
}

/// The file a render of `document` writes when `asked` is wanted, as things are now.
pub(super) fn render_target<P: ReadProof>(proof: &P, document: &Path, asked: &Path) -> Result<PathBuf, String> {
    let mut number = 1;
    loop {
        let path = numbered(asked, number);
        if path == document || place(proof, document, asked, &path)? != Place::Taken {
            return Ok(path);
        }
        number += 1;
    }
}

/// Puts the PDF `drawn` of `document` where a render that asks for `asked` goes, and answers that file. It is written beside and
/// moved to a name nothing took meanwhile, or over the render's own earlier file.
pub(super) fn land_render<P: WriteProof>(proof: &P, note: &dyn WriteNote, document: &Path, drawn: &[u8], asked: &Path) -> Result<PathBuf, String> {
    let told = |error: std::io::Error| error.to_string();
    if let Some(folder) = asked.parent().filter(|folder| !folder.as_os_str().is_empty()) {
        mixdog_fsio::create_dir_all(proof, folder).map_err(told)?;
    }
    loop {
        let path = render_target(proof, document, asked)?;
        if path == document {
            return Ok(path);
        }
        let replace = match place(proof, document, asked, &path)? {
            Place::Own(held) if held == sha256(drawn) => return Ok(path),
            Place::Own(held) => Replace::Own(held),
            Place::Free => Replace::Nothing,
            // Somebody took the name since.
            Place::Taken => continue,
        };
        note.note_write(&path);
        let built = build_name(&path);
        let landed = mixdog_fsio::write(proof, &built, marked(drawn.to_vec(), asked, &path)).and_then(|()| land(proof, &built, &path, &replace));
        match landed {
            Ok(earlier) => {
                if let Some(earlier) = earlier {
                    earlier.let_go(proof);
                }
                return Ok(path);
            }
            Err(error) => {
                let _ = mixdog_fsio::remove_file(proof, &built);
                if error.kind() != ErrorKind::AlreadyExists {
                    return Err(told(error));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use mixdog_fsio::Unlaned;
    use mixdog_office_base::write_note::NoWriteNote;

    use super::*;

    const PDF: &[u8] = b"%PDF-1.7\n1 0 obj\n<<>>\nendobj\nxref\ntrailer\n<<>>\nstartxref\n30\n%%EOF\n";

    fn put(path: &Path, bytes: &[u8]) {
        mixdog_fsio::write(&Unlaned, path, bytes).expect("write");
    }

    fn get(path: &Path) -> Vec<u8> {
        mixdog_fsio::read(&Unlaned, path).expect("read")
    }

    fn land(document: &Path, drawn: &[u8], asked: &Path) -> PathBuf {
        land_render(&Unlaned, &NoWriteNote, document, drawn, asked).expect("landed")
    }

    #[test]
    fn a_render_writes_over_its_own_unchanged_file_and_beside_every_other_one() {
        let dir = tempfile::tempdir().expect("dir");
        let path = |name: &str| dir.path().join(name);
        let (document, asked) = (path("a.docx"), path("print.pdf"));
        put(&document, b"the document");
        let redrawn = [PDF, b"% drawn again\n"].concat();
        assert_eq!(land(&document, PDF, &asked), asked);
        assert_eq!(get(&asked).len(), PDF.len() + MARK.len() + HASH_LENGTH + 1);
        assert_eq!(land(&document, &redrawn, &asked), asked, "its own earlier render");
        let render = get(&asked);
        assert!(render.ends_with(b"% drawn again\n"));
        // An editor saved the PDF, a note was put after its end, or it is no PDF at all.
        let edited = [&render[..], b"2 0 obj\nendobj\nxref\ntrailer\n<<>>\nstartxref\n90\n%%EOF\n"].concat();
        for users in [edited, [&render[..], b"% mine\n"].concat(), b"a note".to_vec()] {
            put(&asked, &users);
            assert_eq!(land(&document, PDF, &asked), path("print_2.pdf"));
            assert_eq!(land(&document, &redrawn, &asked), path("print_2.pdf"), "its own render under the second name");
            assert_eq!(get(&asked), users);
            assert_eq!(land(&document, PDF, &path("print_2.pdf")), path("print_2_2.pdf"), "another call's render is not this one's");
            for made in ["print_2.pdf", "print_2_2.pdf"] {
                mixdog_fsio::remove_file(&Unlaned, path(made)).expect("removed");
            }
        }
        assert_eq!(mixdog_fsio::read_dir(&Unlaned, dir.path()).expect("dir").count(), 2, "nothing is left beside");
    }

    #[test]
    fn a_render_that_was_copied_is_the_users_file() {
        let dir = tempfile::tempdir().expect("dir");
        let path = |name: &str| dir.path().join(name);
        let document = path("a.docx");
        put(&document, b"the document");
        let render = get(&land(&document, PDF, &path("print.pdf")));
        // The user keeps the render as the final paper, or a working copy was made of it, under a name a later render asks for.
        for (kept, next) in [("final.pdf", "final_2.pdf"), ("paper.mixdog-edit.pdf", "paper.mixdog-edit_2.pdf")] {
            put(&path(kept), &render);
            assert_eq!(land(&document, PDF, &path(kept)), path(next));
            assert_eq!(get(&path(kept)), render);
        }
        // A working copy stays even where the render itself wrote it.
        let copy = path("own.mixdog-edit.pdf");
        assert_eq!(land(&document, PDF, &copy), copy);
        assert_eq!(land(&document, PDF, &copy), path("own.mixdog-edit_2.pdf"));
    }

    #[test]
    fn a_name_two_renders_want_goes_to_one_of_them() {
        /// Another program takes the name right when the render is about to write it.
        struct Rival(PathBuf);
        impl WriteNote for Rival {
            fn note_write(&self, path: &Path) {
                if path == self.0 {
                    put(path, b"the other one's");
                }
            }
        }
        let dir = tempfile::tempdir().expect("dir");
        let (document, asked) = (dir.path().join("a.docx"), dir.path().join("print.pdf"));
        put(&document, b"the document");
        let landed = land_render(&Unlaned, &Rival(asked.clone()), &document, PDF, &asked).expect("landed");
        assert_eq!((landed, get(&asked)), (dir.path().join("print_2.pdf"), b"the other one's".to_vec()));
        // The same where the render's own earlier file was.
        mixdog_fsio::remove_file(&Unlaned, &asked).expect("removed");
        assert_eq!(land(&document, PDF, &asked), asked);
        let redrawn = [PDF, b"% drawn again\n"].concat();
        let landed = land_render(&Unlaned, &Rival(asked.clone()), &document, &redrawn, &asked).expect("landed");
        assert_eq!((landed, get(&asked)), (dir.path().join("print_2.pdf"), b"the other one's".to_vec()));
        assert_eq!(mixdog_fsio::read_dir(&Unlaned, dir.path()).expect("dir").count(), 3, "nothing kept is left over");
    }

    #[test]
    fn a_pdf_document_is_copied_and_a_signed_one_byte_for_byte() {
        let dir = tempfile::tempdir().expect("dir");
        let (document, asked) = (dir.path().join("a.pdf"), dir.path().join("print.pdf"));
        let signed = [b"%PDF-1.7\n<</ByteRange [0 1 2 3]>>\n".as_slice(), PDF].concat();
        put(&document, &signed);
        assert_eq!(land(&document, &signed, &document), document, "the document itself needs no copy");
        for _ in 0..2 {
            assert_eq!(land(&document, &signed, &asked), asked);
            assert_eq!(get(&asked), signed);
        }
    }
}
