//! Lightweight extraction of the structure the index needs: frontmatter,
//! wikilinks, markdown links, tags and headings. Code blocks and inline code
//! are skipped so that `[[x]]` inside code is not treated as a link.

use std::ops::Range;

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Link {
    /// Link target without heading or alias, e.g. `Folder/Note`.
    pub target: String,
    /// Zero-based line number where the link appears.
    pub line: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Style {
    Wiki,
    /// `[label](dest)`; `angle` for `<dest>`, `absolute` for `/dest`.
    Markdown { angle: bool, absolute: bool },
}

/// One link in a note, with the byte range of its target in the text.
#[derive(Debug, Clone)]
pub(crate) struct LinkSpan {
    /// The target as written (percent-decoded for markdown links).
    pub target: String,
    pub range: Range<usize>,
    pub style: Style,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Heading {
    pub level: u8,
    pub text: String,
    pub line: usize,
}

#[derive(Debug, Default, Clone)]
pub struct Parsed {
    pub frontmatter: Option<serde_json::Value>,
    pub links: Vec<Link>,
    pub tags: Vec<String>,
    pub headings: Vec<Heading>,
    pub aliases: Vec<String>,
}

/// Splits leading YAML frontmatter from the body. Returns the YAML source and
/// the number of lines it occupied (including both `---` fences).
pub fn split_frontmatter(text: &str) -> (Option<&str>, usize) {
    let Some(rest) = text.strip_prefix("---\n").or_else(|| text.strip_prefix("---\r\n")) else {
        return (None, 0);
    };
    let mut offset = 0;
    for (i, line) in rest.split_inclusive('\n').enumerate() {
        if line.trim_end() == "---" {
            return (Some(&rest[..offset]), i + 2);
        }
        offset += line.len();
    }
    (None, 0)
}

pub fn parse(text: &str) -> Parsed {
    let mut parsed = Parsed::default();
    let (yaml, skip) = split_frontmatter(text);
    if let Some(yaml) = yaml
        && let Ok(value) = serde_yaml_ng::from_str::<serde_json::Value>(yaml) {
            parsed.tags.extend(string_list(value.get("tags")).map(|t| normalize_tag(&t)));
            parsed.aliases.extend(string_list(value.get("aliases")));
            parsed.frontmatter = Some(value);
        }

    let mut fence: Option<(char, usize)> = None;
    for (line_no, line) in text.lines().enumerate().skip(skip) {
        let trimmed = line.trim_start();
        if let Some(marker) = fence_marker(trimmed) {
            match fence {
                None => fence = Some(marker),
                Some((ch, len)) if marker.0 == ch && marker.1 >= len => fence = None,
                Some(_) => {}
            }
            continue;
        }
        if fence.is_some() {
            continue;
        }
        if let Some(heading) = parse_heading(trimmed, line_no) {
            parsed.headings.push(heading);
        }
        let visible = mask_inline_code(line);
        let mut spans = Vec::new();
        scan_line(line, &visible, 0, &mut spans);
        parsed.links.extend(spans.into_iter().map(|span| Link { target: span.target, line: line_no }));
        extract_tags(&visible, &mut parsed.tags);
    }

    parsed.tags.sort();
    parsed.tags.dedup();
    parsed
}

fn string_list(value: Option<&serde_json::Value>) -> impl Iterator<Item = String> {
    let items: Vec<String> = match value {
        Some(serde_json::Value::String(s)) => {
            s.split([',', ' ']).filter(|s| !s.is_empty()).map(str::to_string).collect()
        }
        Some(serde_json::Value::Array(items)) => items
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect(),
        _ => Vec::new(),
    };
    items.into_iter()
}

fn normalize_tag(tag: &str) -> String {
    tag.trim().trim_start_matches('#').to_string()
}

pub(crate) fn fence_marker(line: &str) -> Option<(char, usize)> {
    let ch = line.chars().next()?;
    if ch != '`' && ch != '~' {
        return None;
    }
    let len = line.chars().take_while(|&c| c == ch).count();
    (len >= 3).then_some((ch, len))
}

fn parse_heading(line: &str, line_no: usize) -> Option<Heading> {
    let level = line.chars().take_while(|&c| c == '#').count();
    if level == 0 || level > 6 {
        return None;
    }
    let rest = &line[level..];
    if !rest.is_empty() && !rest.starts_with(' ') && !rest.starts_with('\t') {
        return None;
    }
    let text = rest.trim().trim_end_matches('#').trim().to_string();
    (!text.is_empty()).then_some(Heading { level: level as u8, text, line: line_no })
}

/// Blanks out inline code spans byte for byte, so offsets into the result
/// are offsets into `line`.
pub(crate) fn mask_inline_code(line: &str) -> String {
    let bytes = line.as_bytes();
    let mut out = bytes.to_vec();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'`' {
            i += 1;
            continue;
        }
        let ticks = bytes[i..].iter().take_while(|&&b| b == b'`').count();
        let closing = "`".repeat(ticks);
        match line[i + ticks..].find(&closing) {
            Some(end) => {
                let stop = i + ticks + end + ticks;
                out[i..stop].fill(b' ');
                i = stop;
            }
            None => i += ticks,
        }
    }
    String::from_utf8(out).expect("only whole code spans are blanked")
}

/// Finds the links in one line. `masked` is the line without its inline code,
/// `base` the line's offset in the text.
pub(crate) fn scan_line(line: &str, masked: &str, base: usize, out: &mut Vec<LinkSpan>) {
    let bytes = masked.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i..].starts_with(b"[[") {
            if let Some(end) = masked[i + 2..].find("]]") {
                let inner_start = i + 2;
                let inner = &line[inner_start..inner_start + end];
                let target_len = inner.find(['|', '#']).unwrap_or(inner.len());
                let raw = &inner[..target_len];
                let lead = raw.len() - raw.trim_start().len();
                let target = raw.trim();
                if !target.is_empty() {
                    let from = base + inner_start + lead;
                    out.push(LinkSpan { target: target.to_string(), range: from..from + target.len(), style: Style::Wiki });
                }
                i = inner_start + end + 2;
                continue;
            }
        } else if bytes[i] == b'['
            && let Some(close) = masked[i..].find("](")
            && !masked[i + 1..i + close].contains('[')
        {
            let dest_start = i + close + 2;
            if let Some(len) = masked[dest_start..].find(')') {
                let raw = &line[dest_start..dest_start + len];
                let lead = raw.len() - raw.trim_start().len();
                let trimmed = without_title(raw.trim());
                let angle = trimmed.starts_with('<') && trimmed.ends_with('>');
                let dest = if angle { &trimmed[1..trimmed.len() - 1] } else { trimmed };
                let path_len = dest.find('#').unwrap_or(dest.len());
                let path = &dest[..path_len];
                let external = dest.contains("://") || dest.starts_with("mailto:") || dest.starts_with("tel:");
                if !path.is_empty() && !external {
                    let from = base + dest_start + lead + usize::from(angle);
                    out.push(LinkSpan {
                        target: percent_decode(path),
                        range: from..from + path.len(),
                        style: Style::Markdown { angle, absolute: path.starts_with('/') },
                    });
                }
                i = dest_start + len + 1;
                continue;
            }
        }
        i += 1;
    }
}

/// The destination in `dest "title"`.
fn without_title(dest: &str) -> &str {
    let title = [" \"", " '"].iter().filter_map(|quote| dest.find(quote)).min();
    title.map_or(dest, |at| dest[..at].trim_end())
}

pub fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = |b: u8| (b as char).to_digit(16);
            if let (Some(hi), Some(lo)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push((hi * 16 + lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn extract_tags(line: &str, out: &mut Vec<String>) {
    let chars: Vec<char> = line.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let starts_word = i == 0 || chars[i - 1].is_whitespace() || chars[i - 1] == '(';
        if chars[i] == '#' && starts_word {
            let tag: String = chars[i + 1..]
                .iter()
                .take_while(|c| c.is_alphanumeric() || matches!(c, '_' | '-' | '/'))
                .collect();
            let len = tag.chars().count();
            // Pure numbers (`#1`) are not tags, matching Obsidian.
            if len > 0 && tag.chars().any(|c| !c.is_ascii_digit()) {
                out.push(tag.trim_end_matches('/').to_string());
            }
            i += len + 1;
            continue;
        }
        i += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frontmatter_tags_and_aliases() {
        let p = parse("---\ntags: [project, \"#work\"]\naliases: Plan\n---\n# Title\nbody #inline\n");
        assert_eq!(p.tags, ["inline", "project", "work"]);
        assert_eq!(p.aliases, ["Plan"]);
        assert_eq!(p.headings, [Heading { level: 1, text: "Title".into(), line: 4 }]);
    }

    #[test]
    fn links_skip_code() {
        let text = "See [[Note A#Intro|alias]] and ![[pic.png]].\n```\n[[Not a link]]\n```\n`[[inline]]` [md](Folder/B%20C.md)\n";
        let p = parse(text);
        let targets: Vec<_> = p.links.iter().map(|l| (l.target.as_str(), l.line)).collect();
        assert_eq!(targets, [("Note A", 0), ("pic.png", 0), ("Folder/B C.md", 4)]);
    }

    #[test]
    fn markdown_links_may_have_titles() {
        let p = parse("[a](A.md \"the 'A' (first)\") [b](<B c.md> 'b') [c](Sub/C%20d.md#Part \"c\") [d](It's.md) [e](C%23.md#Part)\n");
        let targets: Vec<_> = p.links.iter().map(|l| l.target.as_str()).collect();
        assert_eq!(targets, ["A.md", "B c.md", "Sub/C d.md", "It's.md", "C#.md"]);
    }

    #[test]
    fn tags_ignore_headings_numbers_and_urls() {
        let p = parse("# Heading\nIssue #12, see #ideas/rust and http://x.y/#frag #todo");
        assert_eq!(p.tags, ["ideas/rust", "todo"]);
    }
}
