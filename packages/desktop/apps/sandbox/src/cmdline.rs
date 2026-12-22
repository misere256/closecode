//! Finds the command line after `--` in this process's own command line, splitting arguments the
//! way `CommandLineToArgvW` and the C runtime do, so the rest is passed on exactly as it was written.

/// The text after the first unquoted `--` argument, without the spaces before it.
pub fn after_separator(line: &str) -> Option<&str> {
    let bytes = line.as_bytes();
    let mut i = skip_program(bytes);
    loop {
        while i < bytes.len() && (bytes[i] == b' ' || bytes[i] == b'\t') {
            i += 1;
        }
        if i >= bytes.len() {
            return None;
        }
        let (end, value) = argument(bytes, i);
        if value == "--" {
            return Some(line[end..].trim_start_matches([' ', '\t']));
        }
        i = end;
    }
}

/// The program name ends at the next quote when it starts with one, else at the first space or tab.
fn skip_program(bytes: &[u8]) -> usize {
    if bytes.first() == Some(&b'"') {
        return bytes[1..].iter().position(|&b| b == b'"').map_or(bytes.len(), |p| p + 2);
    }
    bytes.iter().position(|&b| b == b' ' || b == b'\t').unwrap_or(bytes.len())
}

/// One argument from `start`: where it ends and its value.
fn argument(bytes: &[u8], start: usize) -> (usize, String) {
    let mut value = Vec::new();
    let mut quoted = false;
    let mut i = start;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => {
                let run = bytes[i..].iter().take_while(|&&b| b == b'\\').count();
                if bytes.get(i + run) == Some(&b'"') {
                    value.extend(std::iter::repeat_n(b'\\', run / 2));
                    if run % 2 == 1 {
                        value.push(b'"');
                        i += run + 1;
                        continue;
                    }
                    i += run;
                } else {
                    value.extend(std::iter::repeat_n(b'\\', run));
                    i += run;
                }
            }
            b'"' => {
                if quoted && bytes.get(i + 1) == Some(&b'"') {
                    value.push(b'"');
                    i += 2;
                    continue;
                }
                quoted = !quoted;
                i += 1;
            }
            b' ' | b'\t' if !quoted => break,
            b => {
                value.push(b);
                i += 1;
            }
        }
    }
    (i, String::from_utf8_lossy(&value).into_owned())
}
