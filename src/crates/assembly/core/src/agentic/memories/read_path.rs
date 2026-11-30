use crate::agentic::memories::workspace::{ad_hoc_notes_dir, memory_summary_file};
use log::{debug, info, warn};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

const MEMORY_SUMMARY_TOKEN_LIMIT: usize = 2_500;
const APPROX_BYTES_PER_TOKEN: usize = 4;
const RECENT_AD_HOC_NOTES_DAYS: u64 = 3;
const RECENT_AD_HOC_NOTES_TOTAL_BYTES: usize = 3_500;
const RECENT_AD_HOC_NOTE_MAX_BYTES: usize = 1_500;
const TRUNCATED_NOTE_SUFFIX: &str = "\n...(truncated)";

pub(crate) async fn build_memory_read_path_reminder(memory_root: &Path) -> Option<String> {
    let memory_summary_path = memory_summary_file(memory_root);
    debug!(
        "Memory read-path reminder loading summary: memory_root={}, summary_path={}",
        memory_root.display(),
        memory_summary_path.display()
    );
    let raw_summary = match tokio::fs::read_to_string(&memory_summary_path).await {
        Ok(summary) => {
            let trimmed = summary.trim();
            if trimmed.is_empty() {
                info!(
                    "Memory summary file is empty: path={}",
                    memory_summary_path.display()
                );
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            info!(
                "Memory summary file is missing: path={}",
                memory_summary_path.display()
            );
            None
        }
        Err(error) => {
            warn!(
                "Failed to read memory summary: path={} error={}",
                memory_summary_path.display(),
                error
            );
            None
        }
    };

    let recent_notes = load_recent_ad_hoc_notes(memory_root).await;
    if raw_summary.is_none() && recent_notes.is_none() {
        info!(
            "Memory read-path reminder skipped because both summary and recent ad_hoc notes are empty: memory_root={}",
            memory_root.display()
        );
        return None;
    }

    let raw_summary_len = raw_summary.as_ref().map_or(0, String::len);
    let memory_summary = match raw_summary.as_deref() {
        Some(summary) => truncate_memory_summary(summary),
        None => "(No consolidated memory_summary.md yet; rely on recent ad_hoc notes below.)"
            .to_string(),
    };
    let reminder =
        render_memory_read_path_reminder(memory_root, &memory_summary, recent_notes.as_deref());
    info!(
        "Memory read-path reminder built: memory_root={}, summary_bytes={}, injected_summary_bytes={}, recent_notes_bytes={}, reminder_bytes={}",
        memory_root.display(),
        raw_summary_len,
        memory_summary.len(),
        recent_notes.as_ref().map_or(0, String::len),
        reminder.len()
    );
    Some(reminder)
}

async fn load_recent_ad_hoc_notes(memory_root: &Path) -> Option<String> {
    load_recent_ad_hoc_notes_at(memory_root, SystemTime::now()).await
}

async fn load_recent_ad_hoc_notes_at(memory_root: &Path, now: SystemTime) -> Option<String> {
    let notes_dir = ad_hoc_notes_dir(memory_root);
    let mut entries = match tokio::fs::read_dir(&notes_dir).await {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return None,
        Err(error) => {
            warn!(
                "Failed reading ad_hoc notes dir: path={} error={}",
                notes_dir.display(),
                error
            );
            return None;
        }
    };

    let cutoff = now
        .checked_sub(Duration::from_secs(RECENT_AD_HOC_NOTES_DAYS * 86_400))
        .unwrap_or(SystemTime::UNIX_EPOCH);

    let mut candidates: Vec<(SystemTime, String, PathBuf)> = Vec::new();
    loop {
        let entry = match entries.next_entry().await {
            Ok(Some(entry)) => entry,
            Ok(None) => break,
            Err(error) => {
                warn!(
                    "Failed iterating ad_hoc notes dir: path={} error={}",
                    notes_dir.display(),
                    error
                );
                break;
            }
        };
        let file_name = entry.file_name().to_string_lossy().into_owned();
        if file_name.starts_with('.') || !file_name.ends_with(".md") {
            continue;
        }
        let Ok(file_type) = entry.file_type().await else {
            continue;
        };
        if !file_type.is_file() {
            continue;
        }
        let Ok(metadata) = entry.metadata().await else {
            continue;
        };
        let modified = metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        if modified < cutoff {
            continue;
        }
        candidates.push((modified, file_name, entry.path()));
    }

    if candidates.is_empty() {
        return None;
    }

    // Newest first; tie-break by filename descending for deterministic output.
    candidates.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));

    let mut blocks: Vec<String> = Vec::new();
    let mut used_bytes = 0usize;
    for (_modified, file_name, path) in candidates {
        let separator_bytes = if blocks.is_empty() { 0 } else { 2 };
        let remaining = RECENT_AD_HOC_NOTES_TOTAL_BYTES.saturating_sub(used_bytes + separator_bytes);
        if remaining < 128 {
            break;
        }
        let raw = match tokio::fs::read_to_string(&path).await {
            Ok(raw) => raw,
            Err(error) => {
                warn!(
                    "Skipping unreadable ad_hoc note: path={} error={}",
                    path.display(),
                    error
                );
                continue;
            }
        };
        let body = raw.trim();
        if body.is_empty() {
            continue;
        }
        let header = format!("### {file_name}\n");
        let max_full_body_bytes = remaining
            .saturating_sub(header.len())
            .min(RECENT_AD_HOC_NOTE_MAX_BYTES);
        if max_full_body_bytes < 64 {
            break;
        }
        let block = if body.len() <= max_full_body_bytes {
            format!("{header}{body}")
        } else {
            let max_truncated_bytes = max_full_body_bytes.saturating_sub(TRUNCATED_NOTE_SUFFIX.len());
            if max_truncated_bytes < 32 {
                break;
            }
            let end = floor_char_boundary(body, max_truncated_bytes);
            format!("{header}{}{TRUNCATED_NOTE_SUFFIX}", body[..end].trim_end())
        };
        used_bytes += separator_bytes + block.len();
        blocks.push(block);
    }

    if blocks.is_empty() {
        None
    } else {
        Some(blocks.join("\n\n"))
    }
}

fn floor_char_boundary(text: &str, max_bytes: usize) -> usize {
    let mut end = max_bytes.min(text.len());
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    end
}

fn truncate_memory_summary(summary: &str) -> String {
    truncate_head_tokens(summary.trim(), MEMORY_SUMMARY_TOKEN_LIMIT)
}

fn truncate_head_tokens(text: &str, token_limit: usize) -> String {
    if text.is_empty() {
        return String::new();
    }
    let byte_limit = token_limit.saturating_mul(APPROX_BYTES_PER_TOKEN);
    if text.len() <= byte_limit {
        return text.to_string();
    }

    let end = floor_char_boundary(text, byte_limit);
    let omitted_tokens = approx_token_count(&text[end..]);
    format!(
        "{}\n\n[Memory summary truncated: approximately {} tokens omitted]",
        &text[..end],
        omitted_tokens
    )
}

fn approx_token_count(text: &str) -> usize {
    text.len().div_ceil(APPROX_BYTES_PER_TOKEN)
}

fn render_memory_read_path_reminder(
    memory_root: &Path,
    memory_summary: &str,
    recent_notes: Option<&str>,
) -> String {
    let recent_notes_section = match recent_notes {
        Some(notes) if !notes.trim().is_empty() => format!(
            "\n\n========= RECENT AD_HOC NOTES (LAST {} DAYS, UNMERGED) BEGINS =========\n{}\n========= RECENT AD_HOC NOTES ENDS =========",
            RECENT_AD_HOC_NOTES_DAYS,
            notes.trim()
        ),
        _ => String::new(),
    };
    format!(
        r#"## Memory

You have access to a local OpenBitFun memory folder with guidance from prior runs. Use it when it is likely to help with the current request.

Decision boundary:
- Skip memory only when the request is clearly self-contained and does not need workspace history, prior decisions, or user preferences.
- Use memory when the request mentions this repo, paths, modules, prior work, prior decisions, or a non-trivial task related to the memory summary below.
- If unsure, do a quick memory pass.

Memory layout:
- {base_path}/memory_summary.md is already provided below; do not read it again.
- {base_path}/MEMORY.md is the searchable registry and the primary file to inspect for deeper context.
- {base_path}/rollout_summaries/ contains per-rollout evidence snippets referenced by MEMORY.md.
- {base_path}/extensions/ad_hoc/notes/ is where ad hoc memory updates should be written (recent unmerged notes are also appended below).

Quick memory pass:
1. Skim MEMORY_SUMMARY below and extract task-relevant keywords.
2. Search {base_path}/MEMORY.md for those keywords.
3. Only if MEMORY.md points to relevant evidence, read the 1-2 matching files under {base_path}/rollout_summaries/.
4. If there are no relevant hits, stop memory lookup and continue normally.

Tool access:
- When deeper memory lookup is needed, use the normal local file/search tools available in this session, such as Read, Grep, Glob, or ExecCommand, against the memory folder above.
- The memory folder path above is an authorized local memory root for this read path. Do not use it to inspect unrelated user files.
- If file/search tools are unavailable, rely only on MEMORY_SUMMARY and say when a useful deeper lookup could not be performed.

Memory citation requirements:
- If any memory files beyond the injected MEMORY_SUMMARY were used, append exactly one <openbitfun-mem-citation> block as the very last content of the final reply.
- Use this structure:
<openbitfun-mem-citation>
<citation_entries>
MEMORY.md:10-12|note=[short reason]
rollout_summaries/example.md:3-4|note=[short reason]
</citation_entries>
<rollout_ids>
rollout-or-session-id
</rollout_ids>
</openbitfun-mem-citation>
- citation_entries paths must be relative to the memory root.
- Use tight, non-blank line ranges.
- Include rollout_ids only when the referenced memory file exposes stable rollout or session ids.
- Do not include memory citations inside pull-request messages or other user-requested generated artifacts.

Updating memories:
- Follow user/project AGENTS.md rules for when to write cross-session memories; if no explicit rule is given, write ad hoc memory notes only when the user explicitly asks to update, save, or remember memory.
- Write one small note under {base_path}/extensions/ad_hoc/notes/.
- Name it YYYY-MM-DDTHH-MM-SS-<short-slug>.md using only lowercase ASCII letters, digits, and hyphens in the slug.
- Use the normal Write tool for this exact path when an ad hoc note is needed.
- Do not edit {base_path}/MEMORY.md or {base_path}/memory_summary.md directly for ad hoc updates.

========= MEMORY_SUMMARY BEGINS =========
{memory_summary}
========= MEMORY_SUMMARY ENDS ========={recent_notes_section}

When memory is likely relevant, start with the quick memory pass before deeper repo exploration."#,
        base_path = memory_root.display(),
        memory_summary = memory_summary.trim(),
        recent_notes_section = recent_notes_section
    )
}

#[cfg(test)]
mod tests {
    use super::{
        build_memory_read_path_reminder, load_recent_ad_hoc_notes_at, MEMORY_SUMMARY_TOKEN_LIMIT,
        RECENT_AD_HOC_NOTES_DAYS, RECENT_AD_HOC_NOTES_TOTAL_BYTES, RECENT_AD_HOC_NOTE_MAX_BYTES,
    };
    use std::time::{Duration, SystemTime};

    #[tokio::test]
    async fn memory_read_path_wraps_summary_with_usage_instructions() {
        let temp = tempfile::tempdir().unwrap();
        let memory_root = temp.path().join("memories");
        tokio::fs::create_dir_all(&memory_root).await.unwrap();
        tokio::fs::write(
            crate::agentic::memories::workspace::memory_summary_file(&memory_root),
            "Memory summary body",
        )
        .await
        .unwrap();

        let reminder = build_memory_read_path_reminder(&memory_root)
            .await
            .expect("memory summary should load");

        assert!(reminder.contains("## Memory"));
        assert!(reminder.contains("MEMORY.md is the searchable registry"));
        assert!(reminder.contains("extensions/ad_hoc/notes"));
        assert!(reminder.contains("Use the normal Write tool"));
        assert!(reminder.contains("Follow user/project AGENTS.md rules for when to write cross-session memories"));
        assert!(reminder.contains(&format!(
            "Do not edit {}/MEMORY.md or {}/memory_summary.md",
            memory_root.display(),
            memory_root.display()
        )));
        assert!(reminder.contains("<openbitfun-mem-citation>"));
        assert!(reminder.contains("Memory summary body"));
        assert!(!reminder.contains("RECENT AD_HOC NOTES"));
        assert!(reminder.contains(&memory_root.display().to_string()));
    }

    #[tokio::test]
    async fn memory_read_path_truncates_large_summary() {
        let temp = tempfile::tempdir().unwrap();
        let memory_root = temp.path().join("memories");
        tokio::fs::create_dir_all(&memory_root).await.unwrap();
        let large_summary = "a".repeat(MEMORY_SUMMARY_TOKEN_LIMIT * 4 + 128);
        tokio::fs::write(
            crate::agentic::memories::workspace::memory_summary_file(&memory_root),
            format!("{large_summary}\nSHOULD_NOT_APPEAR"),
        )
        .await
        .unwrap();

        let reminder = build_memory_read_path_reminder(&memory_root)
            .await
            .expect("memory summary should load");

        assert!(reminder.contains("[Memory summary truncated: approximately"));
        assert!(!reminder.contains("SHOULD_NOT_APPEAR"));
    }

    #[tokio::test]
    async fn memory_read_path_appends_recent_ad_hoc_notes() {
        let temp = tempfile::tempdir().unwrap();
        let memory_root = temp.path().join("memories");
        let notes_dir = crate::agentic::memories::workspace::ad_hoc_notes_dir(&memory_root);
        tokio::fs::create_dir_all(&notes_dir).await.unwrap();
        tokio::fs::write(
            crate::agentic::memories::workspace::memory_summary_file(&memory_root),
            "Summary body",
        )
        .await
        .unwrap();
        tokio::fs::write(
            notes_dir.join("2026-11-30T15-00-00-hermes-pref.md"),
            "# Hermes 同步偏好\n\n简体中文优先",
        )
        .await
        .unwrap();
        tokio::fs::write(notes_dir.join(".hidden.md"), "should be ignored")
            .await
            .unwrap();
        tokio::fs::write(notes_dir.join("ignore.txt"), "not markdown")
            .await
            .unwrap();

        let reminder = build_memory_read_path_reminder(&memory_root)
            .await
            .expect("reminder should load");

        assert!(reminder.contains("RECENT AD_HOC NOTES (LAST 3 DAYS, UNMERGED)"));
        assert!(reminder.contains("2026-11-30T15-00-00-hermes-pref.md"));
        assert!(reminder.contains("简体中文优先"));
        assert!(!reminder.contains("should be ignored"));
        assert!(!reminder.contains("not markdown"));
    }

    #[tokio::test]
    async fn memory_read_path_caps_large_ad_hoc_note_safely_in_utf8() {
        let temp = tempfile::tempdir().unwrap();
        let memory_root = temp.path().join("memories");
        let notes_dir = crate::agentic::memories::workspace::ad_hoc_notes_dir(&memory_root);
        tokio::fs::create_dir_all(&notes_dir).await.unwrap();
        let oversized_zh = "汉".repeat(RECENT_AD_HOC_NOTE_MAX_BYTES);
        tokio::fs::write(
            notes_dir.join("2026-11-30T15-01-00-hermes-big.md"),
            format!("{oversized_zh}\nTAIL_MUST_NOT_APPEAR"),
        )
        .await
        .unwrap();

        let reminder = build_memory_read_path_reminder(&memory_root)
            .await
            .expect("reminder should load even without memory_summary.md");

        assert!(reminder.contains("No consolidated memory_summary.md yet"));
        assert!(reminder.contains("2026-11-30T15-01-00-hermes-big.md"));
        assert!(reminder.contains("...(truncated)"));
        assert!(!reminder.contains("TAIL_MUST_NOT_APPEAR"));
    }

    #[tokio::test]
    async fn memory_read_path_filters_stale_notes_and_enforces_total_budget_and_order() {
        let temp = tempfile::tempdir().unwrap();
        let memory_root = temp.path().join("memories");
        let notes_dir = crate::agentic::memories::workspace::ad_hoc_notes_dir(&memory_root);
        tokio::fs::create_dir_all(&notes_dir).await.unwrap();

        for idx in 1..=5 {
            tokio::fs::write(
                notes_dir.join(format!("2026-11-30T15-0{idx}-00-hermes-note{idx}.md")),
                format!("note-{idx} {}", "x".repeat(900)),
            )
            .await
            .unwrap();
        }

        // 1. Fresh window: total bytes strictly capped <= RECENT_AD_HOC_NOTES_TOTAL_BYTES, newest filename first
        let fresh = load_recent_ad_hoc_notes_at(&memory_root, SystemTime::now())
            .await
            .expect("fresh notes should load");
        assert!(
            fresh.len() <= RECENT_AD_HOC_NOTES_TOTAL_BYTES,
            "fresh notes exceeded budget: {} > {}",
            fresh.len(),
            RECENT_AD_HOC_NOTES_TOTAL_BYTES
        );
        let pos5 = fresh.find("note5.md");
        let pos4 = fresh.find("note4.md");
        assert!(pos5.is_some() && pos4.is_some() && pos5 < pos4);

        // 2. Stale window (> RECENT_AD_HOC_NOTES_DAYS later): all older notes filtered out
        let future = SystemTime::now() + Duration::from_secs((RECENT_AD_HOC_NOTES_DAYS + 1) * 86_400);
        let stale = load_recent_ad_hoc_notes_at(&memory_root, future).await;
        assert!(stale.is_none(), "notes older than window should be excluded");
    }
}
