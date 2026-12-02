use std::io::{self, BufRead, Write};

use serde_json::{json, Value};
use stepmark_research_engine::{handle_request_bytes, MAX_FRAME_BYTES};

fn read_frame<R: BufRead>(reader: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut frame = Vec::new();
    let mut saw_input = false;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return Ok(if saw_input { Some(frame) } else { None });
        }
        saw_input = true;
        let newline = available.iter().position(|byte| *byte == b'\n');
        let content_len = newline.unwrap_or(available.len());
        let remaining = (MAX_FRAME_BYTES + 1).saturating_sub(frame.len());
        let append_len = content_len.min(remaining);
        frame.extend_from_slice(&available[..append_len]);
        let consumed = newline.map_or(available.len(), |index| index + 1);
        reader.consume(consumed);
        if newline.is_some() {
            return Ok(Some(frame));
        }
    }
}

fn write_response<W: Write>(writer: &mut W, response: &Value) -> io::Result<()> {
    let line = serde_json::to_string(response).unwrap_or_else(|_| "{\"protocolVersion\":1,\"requestId\":\"\",\"op\":\"\",\"ok\":false,\"errorCode\":\"INTERNAL_ERROR\"}".to_string());
    writer.write_all(line.as_bytes())?;
    writer.write_all(b"\n")?;
    writer.flush()
}

fn io_error_response(error: &io::Error) -> Value {
    json!({
        "protocolVersion": 1,
        "requestId": "",
        "op": "",
        "ok": false,
        "errorCode": "IO_ERROR",
        "message": format!("could not read stdin: {error}")
    })
}

fn main() {
    let stdin = std::io::stdin();
    let mut reader = stdin.lock();
    let stdout = std::io::stdout();
    let mut writer = stdout.lock();
    let mut saw_frame = false;
    loop {
        match read_frame(&mut reader) {
            Ok(Some(frame)) => {
                saw_frame = true;
                if write_response(&mut writer, &handle_request_bytes(&frame)).is_err() {
                    break;
                }
            }
            Ok(None) => break,
            Err(error) => {
                let _ = write_response(&mut writer, &io_error_response(&error));
                break;
            }
        }
    }
    if !saw_frame {
        let _ = write_response(&mut writer, &handle_request_bytes(b""));
    }
}
