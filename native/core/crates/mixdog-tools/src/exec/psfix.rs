//! PowerShell-specific text of the shell tool: the one-line hint for a failed bash-ism
//! and the rewrite of the deprecated `wmic process … get …` probe into a bounded
//! PowerShell/CIM command.

use std::sync::LazyLock;

use mixdog_js::JsRegex;
use mixdog_js::js_trim_end;

macro_rules! lazy_re {
    ($pattern:expr, $flags:expr) => {{
        static RE: LazyLock<JsRegex> = LazyLock::new(|| JsRegex::new_static($pattern, $flags));
        &*RE
    }};
}

const UNIX_EQUIVALENTS: [(&str, &str); 7] = [
    ("head", "Select-Object -First N"),
    ("tail", "Select-Object -Last N"),
    ("wc", "Measure-Object -Line"),
    ("grep", "the grep tool"),
    ("sed", "the edit tool"),
    ("awk", "ForEach-Object / the edit tool"),
    ("pgrep", "Get-Process -Name <name>"),
];

fn missing_command_names(err: &str) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    if lazy_re!(r"\bCommandNotFoundException\b", "").is_match(err) {
        for m in lazy_re!(r"\bObjectNotFound: \(([\w.-]+):String\)", "g").captures_iter(err) {
            names.extend(m.get(1).map(str::to_owned));
        }
    }
    for m in lazy_re!(r"^([\w.-]+): ?\r?\n?((?:.*\r?\n){0,4})", "gm").captures_iter(err) {
        let (name, rest) = (m.get(1).unwrap_or(""), m.get(2).unwrap_or(""));
        if rest.contains(&format!("'{name}'")) {
            names.push(name.to_owned());
        }
    }
    names
}

/// A one-line PowerShell equivalent for a failed command whose stderr is the shell's own
/// bash-ism error; empty when nothing applies. Only meaningful on Windows.
pub fn powershell_bashism_hint(command: &str, stderr: &str) -> String {
    let parser_rejected = lazy_re!(r"^ParserError:|\b(?:RedirectionNotSupported|MissingFileSpecification)\b", "m").is_match(stderr);
    if lazy_re!(r"<\s*/dev/null", "").is_match(command) && parser_rejected {
        return "hint: PowerShell has no `<` redirection; drop </dev/null.".to_owned();
    }
    if lazy_re!(r#"<<-?\s*['"]?\w+"#, "").is_match(command) && parser_rejected {
        return "hint: PowerShell has no heredoc; use @'\\n…\\n'@ | python - (or node -).".to_owned();
    }
    if lazy_re!(r"2>\s*/dev/null", "").is_match(command) && lazy_re!(r"dev\\null", "i").is_match(stderr) {
        return "hint: use 2>$null in PowerShell.".to_owned();
    }
    if (command.contains(r#"\""#) || command.contains("\\`\""))
        && lazy_re!(
            r"(?:\bjq\b.*(?:syntax|parse|compile|unexpected|invalid)|failed to parse jq|(?:syntax|parse)\s+error|regex parse error|invalid regex|error parsing regex)",
            "i"
        )
        .is_match(stderr)
    {
        return "hint: in PowerShell, \\\" passes a literal backslash; wrap jq filters or regexes in single quotes '...' and never use \\\".".to_owned();
    }
    for name in missing_command_names(stderr) {
        let key = name.to_lowercase();
        let Some((_, equivalent)) = UNIX_EQUIVALENTS.iter().find(|(k, _)| *k == key) else { continue };
        let at_word = JsRegex::new_static(&format!(r"(^|[\s|;&(]){key}(\s|$)"), "");
        if at_word.is_match(command) {
            return format!("hint: no `{key}` in PowerShell; use {equivalent}.");
        }
    }
    String::new()
}

/// The rewritten command, its hard deadline and the note that tells the caller what ran.
#[derive(Debug, PartialEq, Eq)]
pub struct WmicRewrite {
    pub command: String,
    pub timeout_ms: u64,
    pub note: String,
}

const DEFAULT_FIELDS: [&str; 5] = ["ProcessId", "Name", "CreationDate", "ExecutablePath", "CommandLine"];
const FIELD_MAP: [(&str, &str); 9] = [
    ("processid", "ProcessId"),
    ("name", "Name"),
    ("creationdate", "CreationDate"),
    ("executablepath", "ExecutablePath"),
    ("commandline", "CommandLine"),
    ("parentprocessid", "ParentProcessId"),
    ("workingsetsize", "WorkingSetSize"),
    ("threadcount", "ThreadCount"),
    ("handlecount", "HandleCount"),
];

fn ps_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

fn ps_array(values: &[String]) -> String {
    format!("@({})", values.iter().map(|v| ps_quote(v)).collect::<Vec<_>>().join(", "))
}

fn base64_utf16le(script: &str) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let n = chunk.iter().enumerate().fold(0u32, |acc, (i, b)| acc | (u32::from(*b) << (16 - 8 * i)));
        for k in 0..4 {
            if k <= chunk.len() {
                out.push(TABLE[((n >> (18 - 6 * k)) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// What a `wmic process` query asks for: the processes of any of these names or ids (all of them when it names none) and the
/// fields to print.
struct WmicQuery {
    names: Vec<String>,
    pids: Vec<u64>,
    fields: Vec<String>,
}

/// The query of `rest`, the text behind `wmic process`, when all of it is understood: a filter of names and process ids joined
/// by `or`, the fields and an output format. A part passed over would name processes the query left out.
fn wmic_query(rest: &str) -> Option<WmicQuery> {
    let whole = lazy_re!(
        &{
            let term = r#"(?:name\s*=\s*(?:'[^'"]+'|"[^'"]+")|processid\s*=\s*\d+)"#;
            let terms = format!(r"{term}(?:\s+or\s+{term})*");
            let group = format!(r"(?:\(\s*{terms}\s*\)|{terms})");
            format!(r#"^(?:\s+where\s*("\s*{group}\s*"|'\s*{group}\s*'|{group}))?\s+get\s+([\w\s,]+?)(?:\s+/(?:format:\w+|value))?\s*$"#)
        },
        "i"
    )
    .captures(rest)?;
    let filter = whole.get(1).unwrap_or("");
    let (mut names, mut pids) = (Vec::<String>::new(), Vec::<u64>::new());
    // Term by term, a name with its quotes: the text of a name may read like a term.
    for m in lazy_re!(r#"\bname\s*=\s*['"]([^'"]+)['"]|\bprocessid\s*=\s*(\d+)"#, "gi").captures_iter(filter) {
        if let Some(name) = m.get(1) {
            if !names.iter().any(|known| known == name) {
                names.push(name.to_owned());
            }
        } else {
            let pid = m.get(2)?.parse().ok()?;
            if !pids.contains(&pid) {
                pids.push(pid);
            }
        }
    }
    let (mut fields, mut unknown) = (Vec::<String>::new(), false);
    for key in whole.get(2).unwrap_or("").split(|c: char| c == ',' || mixdog_js::is_js_space(c)).filter(|key| !key.is_empty()) {
        match FIELD_MAP.iter().find(|(k, _)| k.eq_ignore_ascii_case(key)) {
            Some((_, field)) if fields.iter().any(|f| f == field) => {}
            Some((_, field)) => fields.push((*field).to_owned()),
            None => unknown = true,
        }
    }
    if fields.is_empty() {
        fields = DEFAULT_FIELDS.iter().map(|f| (*f).to_owned()).collect();
    } else if unknown {
        return None;
    }
    Some(WmicQuery { names, pids, fields })
}

/// `None` for a command that is not a plain `wmic process` call (composite commands keep their
/// surrounding context) or whose query is not understood whole; `Err` for the probe without a `get`.
pub fn rewrite_wmic_process(text: &str) -> Option<Result<WmicRewrite, String>> {
    let normalized = text.replace("\\\"", "\"");
    let head = lazy_re!(r#"^\s*(?:&\s*)?(?:cmd(?:\.exe)?\s+/c\s+(["']?))?(?:\S*[\\/])?wmic(?:\.exe)?\s+process\b"#, "i").captures(&normalized)?;
    if lazy_re!(r"[|&;]|\$\(|`", "").is_match(&normalized) {
        return None;
    }
    let rest = js_trim_end(&normalized[head.range().end..]);
    // `get` in a value names a process: a command without one acts on the processes.
    let unquoted = lazy_re!(r#""[^"]*"|'[^']*'"#, "g").replace_all_with(rest, |_| String::new());
    if !lazy_re!(r"\bget\b", "i").is_match(&unquoted) {
        return Some(Err(
            "wmic process commands are disabled because WMIC can stall for minutes; use PowerShell Get-CimInstance/Get-Process instead.".to_owned()
        ));
    }
    // Another line is another command.
    if mixdog_js::js_trim(&normalized).contains(['\r', '\n']) {
        return None;
    }
    let WmicQuery { names, pids, fields } = wmic_query(rest.strip_suffix(head.get(1).unwrap_or(""))?)?;
    let mut setup = vec![format!("$fields = {}", ps_array(&fields))];
    let mut filters = Vec::new();
    if !names.is_empty() {
        setup.push(format!("$names = {}", ps_array(&names)));
        filters.push("($names -contains $_.Name)");
    }
    if !pids.is_empty() {
        let list = pids.iter().map(u64::to_string).collect::<Vec<_>>().join(", ");
        setup.push(format!("$pids = @({list})"));
        filters.push("($pids -contains [int]$_.ProcessId)");
    }
    let filter = if filters.is_empty() { String::new() } else { format!(" | Where-Object {{ {} }}", filters.join(" -or ")) };
    let mut script = setup;
    script.push("$ErrorActionPreference = 'Stop'".to_owned());
    script.push(format!("Get-CimInstance Win32_Process{filter} | Select-Object -Property $fields | Format-List"));
    Some(Ok(WmicRewrite {
        command: format!("powershell.exe -NoProfile -EncodedCommand {}", base64_utf16le(&script.join("; "))),
        timeout_ms: 30_000,
        note: "[auto-rewrite: deprecated wmic process query -> PowerShell Get-CimInstance; timeout capped at 30000ms]".to_owned(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The rewrite's command for the PowerShell `script` it must run.
    fn encoded(script: &str) -> String {
        format!("powershell.exe -NoProfile -EncodedCommand {}", base64_utf16le(script))
    }

    fn rewritten(command: &str) -> Option<String> {
        let rewrite = rewrite_wmic_process(command)?.unwrap_or_else(|error| panic!("{command:?} was refused: {error}"));
        assert_eq!(rewrite.timeout_ms, 30_000, "{command:?}");
        assert_eq!(rewrite.note, "[auto-rewrite: deprecated wmic process query -> PowerShell Get-CimInstance; timeout capped at 30000ms]");
        Some(rewrite.command)
    }

    #[test]
    fn a_wmic_process_query_becomes_a_get_ciminstance_script_with_the_same_fields_and_filter() {
        for (command, script) in [
            (
                "wmic process get name,processid",
                "$fields = @('Name', 'ProcessId'); $ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process | Select-Object -Property $fields | Format-List",
            ),
            (
                "wmic process where \"name='node.exe'\" get processid,commandline",
                "$fields = @('ProcessId', 'CommandLine'); $names = @('node.exe'); $ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process | Where-Object { ($names -contains $_.Name) } | Select-Object -Property $fields | Format-List",
            ),
            (
                "wmic process where processid=1234 get name",
                "$fields = @('Name'); $pids = @(1234); $ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process | Where-Object { ($pids -contains [int]$_.ProcessId) } | Select-Object -Property $fields | Format-List",
            ),
            (
                "cmd /c \"wmic process where name='a.exe' get ProcessId /format:list\"",
                "$fields = @('ProcessId'); $names = @('a.exe'); $ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process | Where-Object { ($names -contains $_.Name) } | Select-Object -Property $fields | Format-List",
            ),
            (
                "wmic process where (name=\"a.exe\" or name=\"b.exe\") get handlecount, threadcount",
                "$fields = @('HandleCount', 'ThreadCount'); $names = @('a.exe', 'b.exe'); $ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process | Where-Object { ($names -contains $_.Name) } | Select-Object -Property $fields | Format-List",
            ),
            // The text of a name is no term of the filter.
            (
                "wmic process where \"name='processid=123.exe'\" get processid",
                "$fields = @('ProcessId'); $names = @('processid=123.exe'); $ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process | Where-Object { ($names -contains $_.Name) } | Select-Object -Property $fields | Format-List",
            ),
            (
                "wmic process where \"processid=7 or name='x processid=8' or name='b.exe'\" get processid",
                "$fields = @('ProcessId'); $names = @('x processid=8', 'b.exe'); $pids = @(7); $ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process | Where-Object { ($names -contains $_.Name) -or ($pids -contains [int]$_.ProcessId) } | Select-Object -Property $fields | Format-List",
            ),
            (
                "wmic process get name\r\n",
                "$fields = @('Name'); $ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process | Select-Object -Property $fields | Format-List",
            ),
            // A field WMIC would not know falls back to the usual set.
            (
                "wmic process get bogus",
                "$fields = @('ProcessId', 'Name', 'CreationDate', 'ExecutablePath', 'CommandLine'); $ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process | Select-Object -Property $fields | Format-List",
            ),
        ] {
            assert_eq!(rewritten(command), Some(encoded(script)), "{command:?}");
        }
    }

    #[test]
    fn a_wmic_process_listing_without_a_query_is_refused_and_other_commands_are_not_touched() {
        for command in ["WMIC.EXE process list", "wmic process"] {
            let refusal = rewrite_wmic_process(command).expect("a decision").expect_err("refused");
            assert_eq!(refusal, "wmic process commands are disabled because WMIC can stall for minutes; use PowerShell Get-CimInstance/Get-Process instead.");
        }
        for command in [
            "& C:\\Windows\\System32\\wbem\\wmic.exe process get executablepath",
            "wmic process get name | findstr node",
            "echo wmic process get name",
            "wmic os get caption",
        ] {
            assert!(rewrite_wmic_process(command).is_none(), "{command:?}");
        }
    }

    /// A list that leaves out what the query asked for names the user's other processes to an agent that wants to stop its own.
    #[test]
    fn a_wmic_query_that_is_not_understood_whole_is_left_as_it_is() {
        for command in [
            "wmic process where \"name like '%node%'\" get processid",
            "wmic process where \"name='node.exe' and commandline like '%dev%'\" get processid",
            "wmic process where \"name='node.exe' and processid=12\" get name",
            "wmic process where \"not name='node.exe'\" get processid",
            "wmic process where \"name!='node.exe'\" get processid",
            "wmic process where parentprocessid=12 get processid",
            "wmic process where processid>12 get name",
            "wmic process where name=node.exe get processid",
            "wmic process where name='node.exe' get processid /every:5",
            "wmic process where name='node.exe' get processid\nGet-Date",
            "wmic process get Caption\nhostname",
            "wmic process get caption\r\ncargo build",
            "wmic process where processid=12\nget name",
            "wmic process get name > out.txt",
            "wmic process get name 2>$null",
            "cmd /c \"wmic process get name\" > out.txt",
        ] {
            assert!(rewrite_wmic_process(command).is_none(), "{command:?}");
        }
        // `get` inside a value is no query: the command would act on the processes.
        for command in ["wmic process where \"name='get.exe'\" delete", "wmic process where name=\"get.exe\" call terminate"] {
            assert!(rewrite_wmic_process(command).expect("a decision").is_err(), "{command:?}");
        }
        let node = "Get-CimInstance Win32_Process | Where-Object { ($names -contains $_.Name) } | Select-Object -Property $fields | Format-List";
        for command in ["wmic process where \"name='node.exe'\" get processid /value", "wmic  process  where ( Name = 'node.exe' )  get  ProcessId "] {
            assert_eq!(
                rewritten(command),
                Some(encoded(&format!("$fields = @('ProcessId'); $names = @('node.exe'); $ErrorActionPreference = 'Stop'; {node}"))),
                "{command:?}"
            );
        }
    }

    #[test]
    fn a_failed_powershell_run_names_the_bash_habit_that_caused_it() {
        for (command, stderr, hint) in [
            ("cat x </dev/null", "ParserError: nope", "hint: PowerShell has no `<` redirection; drop </dev/null."),
            ("cat <<EOF\nx\nEOF", "ParserError: nope", "hint: PowerShell has no heredoc; use @'\\n…\\n'@ | python - (or node -)."),
            ("ls 2>/dev/null", "Out-File : Could not find a part of the path 'C:\\dev\\null'.", "hint: use 2>$null in PowerShell."),
            (
                "ls | head -5",
                "head: The term 'head' is not recognized as a name of a cmdlet.\nCommandNotFoundException\n",
                "hint: no `head` in PowerShell; use Select-Object -First N.",
            ),
            ("wc -l f", "wc: \n The term 'wc' is not recognized\n", "hint: no `wc` in PowerShell; use Measure-Object -Line."),
            ("x | grep y", "CommandNotFoundException\n ObjectNotFound: (grep:String)", "hint: no `grep` in PowerShell; use the grep tool."),
            ("pgrep node", "ObjectNotFound: (pgrep:String) CommandNotFoundException", "hint: no `pgrep` in PowerShell; use Get-Process -Name <name>."),
        ] {
            assert_eq!(powershell_bashism_hint(command, stderr), hint, "{command:?}");
        }
        // No hint when the error is not the one the habit causes, or when nothing failed.
        assert_eq!(powershell_bashism_hint("cat <<EOF\nx\nEOF", "other error"), "");
        assert_eq!(powershell_bashism_hint("foo | head", "ObjectNotFound: (bar:String) CommandNotFoundException"), "");
        assert_eq!(powershell_bashism_hint("echo hi", ""), "");
    }

    #[test]
    fn jq_and_regex_escaped_quote_hint_fires_on_parse_errors() {
        let expected = "hint: in PowerShell, \\\" passes a literal backslash; wrap jq filters or regexes in single quotes '...' and never use \\\".";
        assert_eq!(powershell_bashism_hint(r#"gh api /user --jq ".[] | select(.name==\"x\")""#, "failed to parse jq expression: syntax error"), expected);
        assert_eq!(
            powershell_bashism_hint("gh api /user --jq \".[] | select(.name==\\`\"x\\`\")\"", "jq: error: syntax error, unexpected INVALID_CHARACTER"),
            expected
        );
        assert_eq!(powershell_bashism_hint(r#"rg "foo\"bar""#, "regex parse error: invalid escape"), expected);
        assert_eq!(powershell_bashism_hint("gh api /user --jq '.[] | select(.name==\"x\")'", "failed to parse jq expression"), "");
    }
}
