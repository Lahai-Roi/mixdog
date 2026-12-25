use super::{build_fts_prefix_query, fts_query};
use crate::memory::ko_morph::{possible_stem, strip_light_korean_particle};

fn matching(text: &str) -> String {
    build_fts_prefix_query(text).unwrap_or_default()
}

/// Whether `lexeme` is one of the ways the query of `text` looks its words up.
fn reads(text: &str, lexeme: &str) -> bool {
    matching(text).split([' ', '(', ')']).any(|part| part == lexeme)
}

#[test]
fn words_without_hangul_are_prefixes_all_of_them_for_a_short_query_any_for_a_long_one() {
    assert_eq!(matching("staging cluster"), "stag:* & cluster:*");
    assert_eq!(matching("deploy the staging cluster"), "deploy:* | stag:* | cluster:*");
    let query = fts_query("staging cluster").expect("two words");
    assert_eq!((query.words.len(), query.inside.len()), (2, 0));
    assert_eq!(fts_query("the of"), None);
}

#[test]
fn a_particle_of_the_query_is_not_looked_for() {
    for text in ["서버", "서버는", "서버에", "서버로", "서버의", "서버에서도", "서버에는"] {
        assert!(reads(text, "서버:*"), "{text}: {}", matching(text));
    }
    assert_eq!(strip_light_korean_particle("PR리뷰를"), "PR리뷰");
    assert_eq!(strip_light_korean_particle("회의"), "회의");
}

/// "서버도" is the server, "정확도" is no "정확" and a particle: such a stem is looked up as a whole word, not as the beginning of one.
#[test]
fn a_stem_that_is_a_guess_is_no_prefix() {
    assert_eq!([possible_stem("서버도"), possible_stem("앱은"), possible_stem("마을"), possible_stem("회의")], [Some("서버"), Some("앱"), None, None]);
    assert!(reads("서버도", "서버를") && reads("정확도", "정확도:*"));
    assert!(!reads("정확도", "정확:*"));
}

#[test]
fn a_noun_of_one_syllable_is_a_word_of_its_own_with_any_particle() {
    for text in ["값", "값은"] {
        assert!(["값", "값을", "값이", "값에서"].iter().all(|word| reads(text, word)), "{text}");
        assert!(!reads(text, "값:*") && !reads(text, "값를"), "{text}");
    }
}

/// Beside longer words it only orders the answer.
#[test]
fn a_noun_of_one_syllable_is_not_asked_for_beside_a_longer_word() {
    let query = fts_query("앱 설정").expect("two words");
    assert_eq!(query.words.len(), 2);
    assert_eq!(query.matching, query.words[0]);
    assert!(query.words[1].contains("앱을") && !query.matching.contains("앱을"));
}

#[test]
fn spaces_left_out_on_either_side_are_no_difference() {
    assert!(matching("세션검색").contains("(세션:* <-> 검색:*)"));
    assert!(reads("세션 검색", "세션검색:*") && reads("세션을 검색", "세션검색:*") && reads("API 서버", "api서버:*"));
    assert!(matching("기억삭제오류").contains("(기억:* <-> 삭제:* <-> 오류:*)"));
    // "과" is no particle here.
    assert!(reads("실행결과를", "결과:*") && reads("실행 결과", "실행결과:*"));
    assert!(!matching(&"가나다라마바사아자차카타파".repeat(3)).contains("<->"), "pasted text is not divided");
}

#[test]
fn a_word_is_looked_for_inside_longer_ones_where_all_words_are_asked_for() {
    let texts = |text: &str| fts_query(text).expect("a word").inside.into_iter().map(|(_, text)| text).collect::<Vec<_>>();
    assert_eq!(texts("검색을"), [Some("검색".to_owned())]);
    assert_eq!(texts("fix 검색"), [None, Some("검색".to_owned())]);
    assert!(texts("검색 화면 오류").is_empty(), "any of three words answers");
    assert!(texts("값").is_empty());
    assert!(texts("지도").is_empty(), "\"하지도 않는다\" is in nearly any text");
}

/// `to_tsquery` refuses a stray `:`, `&` or parenthesis.
#[test]
fn a_query_with_punctuation_stays_a_valid_text_query() {
    for text in ["fix:버그 수정", "src/메모리.rs 정리", "a:b & (c) 앱!", "버그 --flag 앱"] {
        let bare = matching(text).replace(":*", "").replace(" <-> ", " ");
        assert!(!bare.contains([':', '!', '<', '>', '\'']), "{text}: {bare}");
        assert_eq!(bare.matches('(').count(), bare.matches(')').count(), "{text}");
        assert!(!bare.contains("()"), "{text}: {bare}");
    }
}
