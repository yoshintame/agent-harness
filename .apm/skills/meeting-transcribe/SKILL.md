---
name: meeting-transcribe
description: Transcribe a meeting recording into the vault.
---

Never hand-roll transcription — no direct Deepgram/curl, no ad-hoc whisper. The vault has a pipeline: `$OBSIDIAN_VAULT/_scripts/meeting-import.ts` (Deepgram transcription → speaker-id → AI summary, written into vault note format). Drive it; don't replace it.

Vault root: `$OBSIDIAN_VAULT`, fallback `~/Documents/obsidian/yoshintame`.

Argument: one or more recording file paths. One recording per meeting; the import uses the first media file it finds. Zoom calls recorded with CleanShot land in `~/Pictures/Screenshots` (`zoom.us Zoom <Meeting|Workplace> on <Month> <DD> <YYYY> at <HH.MM.SS>.mp4` — the window-title word varies), not `~/Downloads`; Telegram calls land there too as `Telegram Telegram @ Михаил on <Month> <DD> <YYYY> at <HH.MM.SS>.mp4`, where the name is the vault owner's, not the callee's — read the callee off the call window in an early frame (`ffmpeg -ss 25 -frames:v 1`). When the user names a meeting by weekday, match that filename's date there.

## Steps

1. **Find the meeting note.** The stub is created by `_scripts/meeting-note.ts create` (run at meeting start: `status: scheduled`, empty body, slug `meeting-<date>-<HHMM>`), so it usually already exists under `events/meetings/<slug>/` — match the recording to it by date/time. If missing, create it (no `.env` needed, any cwd):

   ```sh
   bun "$OBSIDIAN_VAULT/_scripts/meeting-note.ts" create --type ad-hoc
   ```

   It prints the path and stamps the current time; for an older recording, fix the folder name and `date:` to match.

2. **Fill the stub frontmatter** — only what a human knows: `title`, and `attendees` as `"[[person-slug]]"` for everyone who was actually in the room, the vault owner included: Михаил is `[[mikhail]]`, an ordinary person note like any other. Attendance is a per-meeting fact — he is on most calls of one project and off many of another — so read it off the recording's participant list, never assume it either way. Omitting someone costs speaker identification: the pipeline can only put names to voices it was given, and anyone left out stays `Speaker N` in the transcript. Each slug must resolve to `persons/<slug>.md` or the import aborts — create the missing person note first (skill `obsidian-vault`). Optional: `parent:` and `language:`. `parent` is multi-valued in the schema — write it as a YAML list of `"[[slug]]"` items, never as a scalar, or `vault-types validate` flags `multi-cardinality-mismatch`.

3. **Copy the recording into the folder**, named after the slug. The import picks the first file with extension `mp4 mkv webm mov m4a mp3 wav` — the name is free, but `<slug>.<ext>` is what the archive will hold, so use it from the start and skip a rename later:

   ```sh
   cp "<recording>" "$OBSIDIAN_VAULT/events/meetings/<slug>/<slug>.mp4"
   ```

   The copy is transient: it lives in the vault only while the import reads it.

4. **Run the import.** Do not `cd` into `_scripts` — `--cwd` makes bun load `_scripts/.env` (the `DEEPGRAM_API_KEY`) while you stay put:

   ```sh
   export MP_CACHE_DIR="$TMPDIR/mp-cache"
   bun --cwd="$OBSIDIAN_VAULT/_scripts" "$OBSIDIAN_VAULT/_scripts/meeting-import.ts" "$OBSIDIAN_VAULT/events/meetings/<slug>"
   ```

   Run it in the background — a 45-minute recording takes ~8 minutes end to end and a foreground call dies on the tool timeout. Transcription is only cached when `MP_CACHE_DIR` is set, so without it a failed or killed run bills Deepgram again on retry. The AI summary step sometimes exhausts its structured-output attempts and aborts the whole import (`[[summary-structured-output-drops-required-fields]]`); rerun the same command — with the cache set, the retry skips Deepgram.

   Deepgram is not in the sandbox network allowlist, so a plain sandboxed run dies at transcription with `403 Connection blocked by network allowlist`. In auto mode, keep the sandbox and pass `allowed_domains: ["api.deepgram.com", "api.anthropic.com"]` — the whole pipeline, summary included, passes inside it. Outside auto mode `allowed_domains` is ignored; run with `dangerouslyDisableSandbox: true` instead. See `[[claude-sandbox-blocks-meeting-import]]`.

   The AI summary runs through the `claude-code` provider (Claude Max subscription, $0, no key). Never add `ANTHROPIC_API_KEY` to `_scripts/.env` — it trips the subscription guard.

5. **Archive the recording.** Raw media does not live in the vault — move it out once the import has read it:

   ```sh
   mv "$OBSIDIAN_VAULT/events/meetings/<slug>/<slug>.mp4" ~/Video/meetings/
   ```

   Run the `mv` with the Bash sandbox disabled (`dangerouslyDisableSandbox: true`) — `~/Video` is not in the sandbox write-allowlist, so a sandboxed move dies with `Operation not permitted`.

   `~/Video` is outside iCloud and is covered by the restic `home` profile. Leaving the file in the vault re-creates the problem the archive exists to solve — see `[[meeting-recordings-inflate-vault]]`.

## Output

The run writes three files:

- `events/meetings/<slug>/<slug>.md` — stub filled with body, `duration`, `status: completed`, tags
- `meeting-transcripts/<slug>-summary.md` — summary, decisions, action items, topic timeline
- `meeting-transcripts/<slug>-transcript.md`

Check the `speaker-id.done` line before committing: `identified` below `total` means leftover `Speaker N` labels in the transcript. Usually diarization split one person into two clusters (a mid-call audio-device change does it). Work out the mapping from the transcript, confirm it with the user, and relabel — plain byte-level `perl -pi -e`, no `-CSD`, which double-encodes Cyrillic.

Commit only those three. The recording never reaches the index: `*.mp4` and `*.m4a` are gitignored, and step 5 takes it out of the vault entirely. If the recording is another format, leave it unstaged rather than `git add -f`.
