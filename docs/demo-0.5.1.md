# Resido 0.5.1 · one fold in 30 seconds

**English** | [简体中文](./demo-0.5.1.zh-CN.md)

[![Play the 30-second Resido 0.5.1 demo](./assets/resido-0.5.1/resido-0.5.1-demo-cover.en.png)](./assets/resido-0.5.1/resido-0.5.1-demo-30s.mp4)

**▶ [Play the 30-second MP4](./assets/resido-0.5.1/resido-0.5.1-demo-30s.mp4)** · [简体中文 captions](./assets/resido-0.5.1/resido-0.5.1-demo-30s.srt) · [English subtitles](./assets/resido-0.5.1/resido-0.5.1-demo-30s.en.srt)  
1920×1080 · 30 fps · H.264 High / AAC-LC 48 kHz stereo · 30.000 s

This is a screen recording from a local DeepSeek Harness session running Resido. The demo session uses a fictional two-person weekend-trip comparison. It shows **one manual fold in a single session** — not a benchmark, a typical result, or a guarantee of savings.

## What the screen shows

| UI reading | Before the fold | After the fold |
|---|---|---|
| Context-window usage | 83.2K / 1.00M (8%) | 6.75K / 1.00M (1%) |
| Signal-to-noise ratio | 15% | 19% |
| Work-memory injection | 14 items / ~433 tok | 11 items / ~339 tok |
| Measured real net savings | 0 (no fold yet) | **−8.26K (not yet paid back)** |

The fold covers `seq 8..112` — 43 nodes — and the workbench reports 10.36 seconds for this operation. After the fold, the 11 work memories are 3 active constraints, 2 key decisions, 1 current goal, 1 next step, 2 open questions, and 2 completed-progress items.

## Three stills from the session

### 01 · Before the fold

![Resido workbench before the fold: window usage 8%, SNR 15%, 14 work memories](./assets/resido-0.5.1/01-before-fold.png)

Window usage is 8%, SNR is 15%, and 14 work-memory items (~433 tok) are in view. Nothing has been folded yet, so real net savings are 0.

### 02 · After the fold

![Resido workbench after the fold: window usage 1%, SNR 19%, 11 work memories](./assets/resido-0.5.1/02-after-fold.png)

In the same session after the manual fold: 6.75K / 1.00M window usage, 19% SNR, and 11 work-memory items (~339 tok). The workbench also shows the measured real net savings at **−8.26K, not yet paid back**.

### 03 · What was kept

![Resido work-memory detail: 11 retained items across constraints, decisions, goal, next step, open questions, and completed progress](./assets/resido-0.5.1/03-work-memory.png)

The retained 11 items: 3 active constraints, 2 key decisions, 1 current goal, 1 next step, 2 open questions, and 2 completed-progress items.

## Scope, method, and limits

- **Single measurement.** All readings come from the same local demo session. The UI itself marks the fold's net savings as negative and “not yet paid back”; this clip does not claim that every session recovers its cost.
- **Fictional sample data.** The trip comparison and its constraints are local test data, not a customer, production, or real-user trace.
- **Edited presentation.** The dashboard readings are captured from the real DSH interface. Titles, comparison overlays, narration, and sound were added in editing. The 7.93–13.20 s passage replays selected keyframes from the original capture at compressed timing, not at real-time speed.
- **Voice and captions.** Narration is synthesized Mandarin Chinese. The SRT files are external captions, not burned into the video; the English file translates the Chinese narration for readers.
- **Privacy.** Public stills were cropped from the full capture to remove the sidebar and unrelated sessions, and internal model identifiers shown in the UI were redacted. The full raw capture is not part of this repository or the public demo package.
- **Independent project.** Resido is an independent open-source plugin, not an official DeepSeek Harness product or plugin.
- **Documentation-only release.** Resido 0.5.1 aligns documentation and package metadata with 0.5.0; runtime code and behavior are unchanged.

[Back to the Resido README](../README.md)
