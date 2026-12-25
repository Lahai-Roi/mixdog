//! What an HTML route keeps beside its document: the HTML it is made of (`<document>.mixdog-source.html`) and, for Word, the browser's
//! print of it (`<document>.mixdog-html.pdf`).
//!
//! They are files somebody may have changed, as the document is. So a run writes them under names of its own in the same folder, where
//! the HTML's relative pictures resolve, and they take their places with the document: over a file there only with `overwrite:true`,
//! or when it is what this app wrote there last. A call that fails gives back what it replaced.

use std::path::{Path, PathBuf};

use mixdog_office_base::values::sha256;
use mixdog_office_base::working_copy::{Replace, build_name};
use serde_json::Value;

use super::pptx_session::{LandedSidecar, Landing};
use super::{AuthorError, AuthorHost, changed_meanwhile, flag_is, keep_to_replace, target_exists};

/// One of the files: its place, and the name a run writes it under.
struct Sidecar {
    path: PathBuf,
    built: PathBuf,
}

impl Sidecar {
    fn of(target: &str, suffix: &str) -> Self {
        let path = PathBuf::from(format!("{target}{suffix}"));
        Self { built: build_name(&path), path }
    }

    /// What may go for a file of the fingerprint `made`; `None` when it is there already.
    async fn replaces<H: AuthorHost>(&self, host: &H, args: &Value, made: Option<&str>) -> Result<Option<Replace>, AuthorError> {
        if !host.exists(&self.path).await {
            return Ok(Some(Replace::Nothing));
        }
        let held = host.fingerprint(&self.path).await;
        if held.is_some() && held.as_deref() == made {
            return Ok(None);
        }
        if flag_is(args, "overwrite", true) {
            return Ok(Some(Replace::Any));
        }
        match held {
            Some(held) if host.own_file(&self.path).as_deref() == Some(held.as_str()) => Ok(Some(Replace::Own(held))),
            _ => Err(target_exists(&self.path.to_string_lossy())),
        }
    }
}

/// The files beside one document, while a call makes it.
pub struct Sidecars {
    source: Sidecar,
    print: Sidecar,
    /// The fingerprint of the call's HTML.
    html: String,
}

impl Sidecars {
    pub(crate) fn new(target: &str, html: &str) -> Self {
        Self { source: Sidecar::of(target, ".mixdog-source.html"), print: Sidecar::of(target, ".mixdog-html.pdf"), html: sha256(html) }
    }

    /// Where a run writes the HTML it lays out.
    pub fn source(&self) -> &Path {
        &self.source.built
    }

    /// Where a Word run writes the browser's print.
    pub fn print(&self) -> &Path {
        &self.print.built
    }

    /// Refuses, before anything runs, a call that would replace a file it may not.
    pub(crate) async fn assert_replaceable<H: AuthorHost>(&self, host: &H, args: &Value, prints: bool) -> Result<(), AuthorError> {
        self.source.replaces(host, args, Some(&self.html)).await?;
        if prints {
            self.print.replaces(host, args, None).await?;
        }
        Ok(())
    }

    /// Puts what the run wrote in its places, all of it or, when one has to stay, nothing.
    pub(crate) async fn land<H: AuthorHost>(&self, host: &H, args: &Value, landing: &mut Landing) -> Result<(), AuthorError> {
        let mut moves = Vec::new();
        for sidecar in [&self.source, &self.print] {
            let Some(made) = host.fingerprint(&sidecar.built).await else { continue };
            if let Some(replace) = sidecar.replaces(host, args, Some(&made)).await? {
                moves.push((sidecar, made, replace));
            }
        }
        for (sidecar, written, replace) in moves {
            let mut landed = LandedSidecar { path: sidecar.path.clone(), earlier: None, written };
            let mut over = None;
            if let Some((earlier, held)) = keep_to_replace(host, &sidecar.path, &replace).await? {
                (landed.earlier, over) = (Some(earlier), Some(held.unwrap_or_default()));
            }
            let moved = host.move_file(&sidecar.built, &sidecar.path, over.as_deref()).await;
            if let Err(error) = moved {
                if let Some(earlier) = &landed.earlier {
                    host.let_go(earlier).await;
                }
                return Err(match error.kind() {
                    std::io::ErrorKind::AlreadyExists if over.is_some() => changed_meanwhile(&sidecar.path),
                    std::io::ErrorKind::AlreadyExists => target_exists(&sidecar.path.to_string_lossy()),
                    _ => AuthorError::Failed(format!("{}: {error}", sidecar.path.display())),
                });
            }
            landing.sidecars.push(landed);
        }
        Ok(())
    }

    /// After a run that made no document: its HTML takes its place when that is free, so the caller can mend it there. Answers whether
    /// the file in that place is the call's HTML.
    pub(crate) async fn keep_source<H: AuthorHost>(&self, host: &H) -> bool {
        let source = &self.source;
        if !host.exists(&source.path).await && host.exists(&source.built).await && host.move_file(&source.built, &source.path, None).await.is_ok() {
            host.note_own_file(&source.path, self.html.clone());
        }
        host.fingerprint(&source.path).await.as_deref() == Some(self.html.as_str())
    }

    /// Removes what did not take its place.
    pub(crate) async fn release<H: AuthorHost>(&self, host: &H) {
        for sidecar in [&self.source, &self.print] {
            host.remove_file(&sidecar.built).await;
        }
    }
}
