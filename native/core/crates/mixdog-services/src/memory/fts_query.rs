//! A search text as Postgres text queries over word tokens (`to_tsvector('simple', …)`). The stored words keep their Korean particles
//! and the spaces they were typed with, so a word of the query is looked up in every way a text may write it: with another particle,
//! divided by a space the query leaves out, or joined with its neighbour.

use std::collections::HashSet;
use std::sync::LazyLock;

use mixdog_js::JsRegex;

use crate::memory::ko_morph::{ends_verbs, normalize_light_korean_token, possible_stem, raw_tokens, strip_light_korean_particle, with_particles};
use crate::memory::query_terms::{fts_tokens, normalize_token, tokenize_recall_query};

const MAX_WORDS: usize = 24;

/// From this many lexemes a prefix query is an OR: the conjunction of three or
/// more almost never matched a stored row, which silently reduced recall to
/// the dense leg.
const FTS_OR_MIN_LEXEMES: usize = 3;

/// The longest word read as several with the spaces left out: three of four syllables. A longer run is pasted text, and the ways to
/// divide it grow with the square of its length.
const DIVIDED_MAX_CHARS: usize = 12;

static LEXEME_SYNTAX: LazyLock<JsRegex> = LazyLock::new(|| JsRegex::new_static(r#"[&|!():*'"\\\s]+"#, "g"));

/// A text query: `to_tsquery` expressions, every lexeme of two characters or more a prefix match (`:*`).
#[derive(Debug, PartialEq)]
pub struct FtsQuery {
    /// The rows that answer: all words for a short query, any of them from three up. A word of one syllable is not asked for beside
    /// longer ones, since a text may hold it only in another word ("기본값"): it orders the rows.
    pub matching: String,
    /// Each word of the query: a row that holds more of them is the better answer.
    pub words: Vec<String>,
    /// The words that all have to be there, each with the text to look for where it stands inside a longer word ("검색" in "세션검색을");
    /// empty when no word has one.
    pub inside: Vec<(String, Option<String>)>,
}

/// None when the text has no searchable token.
pub fn fts_query(text: &str) -> Option<FtsQuery> {
    let said: Vec<Said> = raw_tokens(text).into_iter().map(Said::of).collect();
    let mut seen = HashSet::new();
    let long: Vec<(String, String)> = fts_tokens(tokenize_recall_query(text, MAX_WORDS))
        .into_iter()
        .map(|token| (LEXEME_SYNTAX.replace_all_with(&token, |_| String::new()), token))
        .filter(|(lexeme, _)| !lexeme.is_empty() && seen.insert(lexeme.clone()))
        .map(|(lexeme, token)| (word_query(&token, vec![format!("{lexeme}:*")], &said), token))
        .collect();
    let syllables: Vec<String> = said
        .iter()
        .map(Said::stem)
        .filter(|stem| is_syllable(stem) && seen.insert((*stem).to_owned()))
        .take(MAX_WORDS)
        .map(|stem| word_query(stem, with_particles(stem), &said))
        .collect();
    let asked: Vec<&str> = if long.is_empty() { syllables.iter().map(String::as_str).collect() } else { long.iter().map(|(word, _)| word.as_str()).collect() };
    if asked.is_empty() {
        return None;
    }
    let any = long.len() >= FTS_OR_MIN_LEXEMES;
    let matching = asked.join(if any { " | " } else { " & " });
    let mut inside: Vec<(String, Option<String>)> = Vec::new();
    if !any {
        inside.extend(long.iter().map(|(word, token)| (word.clone(), is_hangul(token).then(|| token.clone()).filter(|token| !ends_verbs(token)))));
    }
    if inside.iter().all(|(_, text)| text.is_none()) {
        inside.clear();
    }
    Some(FtsQuery { matching, words: long.into_iter().map(|(word, _)| word).chain(syllables).collect(), inside })
}

/// [`FtsQuery::matching`] of `text`.
pub fn build_fts_prefix_query(text: &str) -> Option<String> {
    fts_query(text).map(|query| query.matching)
}

fn is_hangul(word: &str) -> bool {
    word.chars().all(|c| ('가'..='힣').contains(&c))
}

fn is_syllable(word: &str) -> bool {
    word.chars().count() == 1 && is_hangul(word)
}

/// Whether a space may stand at `at` of `word`: beside a Hangul syllable, between letters or digits.
fn may_divide(word: &str, at: usize) -> bool {
    let (Some(before), Some(after)) = (word[..at].chars().next_back(), word[at..].chars().next()) else { return false };
    before.is_alphanumeric() && after.is_alphanumeric() && [before, after].iter().any(|c| ('가'..='힣').contains(c))
}

/// `part` of a divided word. One syllable begins too many words to be a prefix.
fn part(part: &str) -> Vec<String> {
    match part.chars().count() {
        1 if is_syllable(part) => with_particles(part),
        1 => vec![part.to_owned()],
        _ => vec![format!("{part}:*")],
    }
}

fn one_of(mut readings: Vec<String>) -> String {
    let mut seen = HashSet::new();
    readings.retain(|reading| seen.insert(reading.clone()));
    let all = readings.join(" | ");
    if readings.len() == 1 { all } else { format!("({all})") }
}

/// The word `stem` of the query, looked up as `own` or in another way a text may write it.
fn word_query(stem: &str, mut own: Vec<String>, said: &[Said]) -> String {
    own.extend(possible_stem(stem).into_iter().flat_map(with_particles));
    for (at, word) in said.iter().enumerate().filter(|(_, word)| word.stem() == stem) {
        own.extend(word.divided());
        if let Some(next) = said.get(at + 1) {
            own.extend(word.joined(next));
        }
        if let Some(before) = at.checked_sub(1) {
            own.extend(said[before].joined(word));
        }
    }
    one_of(own)
}

/// A word as the query spells it, with the forms it has without particles and endings: the shortest, its stem, first.
struct Said {
    forms: Vec<String>,
}

impl Said {
    fn of(raw: &str) -> Self {
        let typed = raw.to_lowercase();
        let mut forms = vec![normalize_token(&normalize_light_korean_token(&typed)), strip_light_korean_particle(&typed), typed];
        forms.sort_by_key(String::len);
        forms.dedup();
        Self { forms }
    }

    fn stem(&self) -> &str {
        &self.forms[0]
    }

    /// The word divided by one or two spaces the query leaves out. No space stands before what may be its particle, which would look the
    /// stem up as the beginning of a word.
    fn divided(&self) -> Vec<String> {
        let stem = self.stem();
        if stem.chars().count() > DIVIDED_MAX_CHARS || !stem.chars().all(char::is_alphanumeric) {
            return Vec::new();
        }
        let particle = possible_stem(stem).map(str::len);
        let cuts: Vec<usize> = stem.char_indices().map(|(at, _)| at).filter(|at| Some(*at) != particle && may_divide(stem, *at)).collect();
        let mut readings: Vec<String> = cuts.iter().map(|cut| format!("({} <-> {})", one_of(part(&stem[..*cut])), one_of(self.last_part(*cut)))).collect();
        for (at, first) in cuts.iter().enumerate() {
            for second in &cuts[at + 1..] {
                let (head, middle) = (&stem[..*first], &stem[*first..*second]);
                if let Some(tail) = self.tail(*second).filter(|_| [head, middle].iter().all(|part| part.chars().count() > 1)) {
                    readings.push(format!("({head}:* <-> {middle}:* <-> {tail}:*)"));
                }
            }
        }
        readings
    }

    /// What follows `cut` in the shortest form that leaves two characters there.
    fn tail(&self, cut: usize) -> Option<&str> {
        let head = &self.stem()[..cut];
        self.forms.iter().filter_map(|form| form.strip_prefix(head)).find(|rest| rest.chars().count() > 1)
    }

    /// The last part of the word divided at `cut`. Where the stem leaves one syllable of it, what was taken for a particle may be the rest of a noun
    /// ("실행결과": "실행 결과").
    fn last_part(&self, cut: usize) -> Vec<String> {
        let rest = &self.stem()[cut..];
        let mut readings = part(rest);
        if rest.chars().count() == 1 {
            readings.extend(self.tail(cut).map(|tail| format!("{tail}:*")));
        }
        readings
    }

    /// This word and the `next` one written as one.
    fn joined(&self, next: &Said) -> Vec<String> {
        let wholes = self.forms.iter().map(|head| (head.len(), format!("{head}{}", next.stem())));
        wholes.filter(|(at, whole)| may_divide(whole, *at) && whole.chars().all(char::is_alphanumeric)).map(|(_, whole)| format!("{whole}:*")).collect()
    }
}

#[cfg(test)]
#[path = "fts_query_tests.rs"]
mod tests;
