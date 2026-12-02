use std::io::Write;
use std::process::{Command, Stdio};

use serde_json::{json, Value};

const MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;

fn describe(id: &str) -> String {
    serde_json::to_string(
        &json!({"protocolVersion": 1, "requestId": id, "op": "describe"}),
    )
    .expect("serialize request")
}

fn run_cli(input: &[u8]) -> Vec<Value> {
    let mut child = Command::new(env!("CARGO_BIN_EXE_stepmark-research-engine"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn research CLI");
    child
        .stdin
        .take()
        .expect("stdin")
        .write_all(input)
        .expect("write input");
    let output = child.wait_with_output().expect("wait for research CLI");
    assert!(output.status.success(), "CLI failed: {output:?}");
    let stdout = String::from_utf8(output.stdout).expect("stdout must be UTF-8");
    stdout
        .lines()
        .map(|line| serde_json::from_str(line).expect("each stdout line must be JSON"))
        .collect()
}

#[test]
fn cli_emits_one_response_for_each_input_line() {
    let input = format!("{}\n{{not json\n\n{}\n", describe("a"), describe("b"));
    let responses = run_cli(input.as_bytes());
    assert_eq!(responses.len(), 4);
    assert_eq!(responses[0]["requestId"], "a");
    assert_eq!(responses[0]["ok"], true);
    assert_eq!(responses[1]["errorCode"], "INVALID_JSON");
    assert_eq!(responses[2]["errorCode"], "PROTOCOL_INVALID");
    assert_eq!(responses[3]["requestId"], "b");
    assert_eq!(responses[3]["ok"], true);
}

#[test]
fn cli_recovers_after_an_invalid_utf8_line() {
    let mut input = vec![0xff, 0xfe, b'\n'];
    input.extend_from_slice(describe("after-utf8").as_bytes());
    let responses = run_cli(&input);
    assert_eq!(responses.len(), 2);
    assert_eq!(responses[0]["errorCode"], "INVALID_ENCODING");
    assert_eq!(responses[1]["requestId"], "after-utf8");
    assert_eq!(responses[1]["ok"], true);
}

#[test]
fn cli_enforces_frame_bounds_per_line_and_recovers() {
    let exact = describe("exact");
    let mut input = Vec::new();
    input.extend_from_slice(exact.as_bytes());
    input.extend_from_slice(&vec![b' '; MAX_FRAME_BYTES - exact.len()]);
    input.push(b'\n');
    input.extend_from_slice(&vec![b'x'; MAX_FRAME_BYTES + 1]);
    input.push(b'\n');
    input.extend_from_slice(describe("after-large").as_bytes());

    let responses = run_cli(&input);
    assert_eq!(responses.len(), 3);
    assert_eq!(responses[0]["requestId"], "exact");
    assert_eq!(responses[0]["ok"], true);
    assert_eq!(responses[1]["errorCode"], "FRAME_TOO_LARGE");
    assert_eq!(responses[2]["requestId"], "after-large");
    assert_eq!(responses[2]["ok"], true);
}

#[test]
fn cli_retains_the_empty_request_error() {
    let responses = run_cli(b"");
    assert_eq!(responses.len(), 1);
    assert_eq!(responses[0]["ok"], false);
    assert_eq!(responses[0]["errorCode"], "PROTOCOL_INVALID");
}
