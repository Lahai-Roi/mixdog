//! The qpdf side of `pdf/pdf-security.mjs` that needs no qpdf: the arguments of an encryption and a decryption, the
//! temporary sibling of the output, the refusal to write over the source or another file, the response file's text and the
//! refusal of a password a response file cannot carry. No test here starts a program.

use std::path::Path;

use mixdog_fsio::Unlaned;
use mixdog_office_base::write_note::NoWriteNote;
use mixdog_office_pdf::security::{PASSWORD_LINE_BREAK, QPDF_INSTALL_HINT, SecureRequest, check_passwords, plan_secure, response_text, secure_pdf};

fn request<'a>(mode: &'a str, input: &'a str, output: &'a str, password: &'a str, owner: &'a str) -> SecureRequest<'a> {
    SecureRequest { input, output, mode, password, owner_password: owner }
}

#[test]
fn an_encryption_names_aes_256_and_the_owner_password_defaults_to_the_user_one() {
    let plan = plan_secure(&request("encrypt", "in.pdf", "out.pdf", "user", ""), "7");
    assert_eq!(plan.args, ["--encrypt", "user", "user", "256", "--", "in.pdf", &*plan.target.to_string_lossy()]);
    let owned = plan_secure(&request("encrypt", "in.pdf", "out.pdf", "user", "owner"), "7");
    assert_eq!(owned.args[1..3], ["user", "owner"]);
}

#[test]
fn any_other_mode_decrypts_with_the_password_in_the_option() {
    let plan = plan_secure(&request("decrypt", "in.pdf", "out.pdf", "pw", ""), "7");
    assert_eq!(plan.args, ["--password=pw", "--decrypt", "in.pdf", &*plan.target.to_string_lossy()]);
    assert_eq!(plan_secure(&request("whatever", "in.pdf", "out.pdf", "", ""), "7").args[1], "--decrypt");
}

#[test]
fn the_result_goes_through_a_temporary_sibling_of_the_output() {
    let plan = plan_secure(&request("decrypt", "In.pdf", "dir/out.pdf", "pw", ""), "9");
    assert_eq!(plan.target, Path::new("dir").join(".mixdog-qpdf-9.pdf"));
    assert_eq!(plan.response, Path::new("dir").join(".mixdog-qpdf-9.args"));
    assert_eq!(plan.args[3], plan.target.to_string_lossy());
}

#[test]
fn neither_the_source_nor_a_file_that_is_there_is_written_over() {
    let directory = tempfile::tempdir().expect("folder");
    let at = |name: &str| directory.path().join(name).to_string_lossy().into_owned();
    std::fs::write(at("in.pdf"), b"source").expect("source");
    std::fs::write(at("mine.pdf"), b"mine").expect("other");
    let refuse = |output: &str| secure_pdf(&Unlaned, &NoWriteNote, &request("encrypt", &at("in.pdf"), output, "pw", "")).expect_err("refused").message;
    let in_place = refuse(&at("IN.pdf"));
    assert!(in_place.contains("pass another output") && in_place.contains("unprotected original remains"), "{in_place}");
    assert!(refuse(&at("mine.pdf")).starts_with("output already exists and is not written over: "));
    assert_eq!(std::fs::read(at("in.pdf")).expect("source"), b"source");
    assert_eq!(std::fs::read(at("mine.pdf")).expect("other"), b"mine");
}

#[test]
fn the_response_file_sits_beside_the_output_and_holds_one_literal_argument_per_line() {
    let plan = plan_secure(&request("decrypt", "in.pdf", "out/out.pdf", "a b\"c", ""), "1");
    assert_eq!(plan.response, Path::new("out").join(".mixdog-qpdf-1.args"));
    assert_eq!(response_text(&plan.args), format!("--password=a b\"c\n--decrypt\nin.pdf\n{}\n", plan.target.display()));
}

#[test]
fn a_line_break_in_either_password_is_refused_and_other_characters_pass() {
    assert_eq!(check_passwords("a\nb", "").expect_err("refused").message, PASSWORD_LINE_BREAK);
    assert_eq!(check_passwords("a", "b\rc").expect_err("refused").message, PASSWORD_LINE_BREAK);
    assert!(check_passwords("a b", "c\"d '$%").is_ok());
}

#[test]
fn the_install_hint_names_the_variable_and_the_three_package_managers() {
    for word in ["MIXDOG_QPDF_PATH", "winget install qpdf", "brew install qpdf", "apt install qpdf", "left as is"] {
        assert!(QPDF_INSTALL_HINT.contains(word), "{word}");
    }
}
