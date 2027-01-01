<div align="center">

# subvid.app

**Generate, edit, translate, and export subtitles for any video or audio — entirely in your browser.**

No uploads. No backend. No API keys.

<a href="https://subvid.app">🌐 Live site</a> ·
<a href="https://github.com/midudev/subvid.app">📦 Repository</a> ·
<a href="#getting-started">🚀 Getting started</a>

<br />

<img width="900" alt="subvid.app — subtitle editor with timeline and live preview" src="https://github.com/user-attachments/assets/6a4463ce-9cf7-4053-a193-97104080b6a7" />

<br />
<br />

[![Astro](https://img.shields.io/badge/Astro-7-FF5D01?logo=astro&logoColor=white)](https://astro.build)
[![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-4-38BDF8?logo=tailwindcss&logoColor=white)](https://tailwindcss.com)
[![Whisper](https://img.shields.io/badge/AI-Whisper-412991?logo=openai&logoColor=white)](https://huggingface.co/Xenova/whisper-base)
[![Cloudflare Workers](https://img.shields.io/badge/Deploy-Cloudflare_Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com)

</div>

## What it does

1. **Upload a video or audio** — drag & drop or browse. Supports MP4, MOV, WebM, MKV, MP3, WAV, and OGG.
2. **Configure languages** — pick the audio language (or auto-detect) and the subtitle language. Optionally add names and technical terms to help with spelling.
3. **Generate subtitles** — preview words as Whisper transcribes and translate them locally if needed.
4. **Edit in the timeline** — fix text, timing, and styling with undo/redo.
5. **Export** — download an `.srt` file or a new video with burned-in captions (video files only).

Everything runs client-side. Your files never leave your device.

## Features

- **AI transcription** — [Whisper Base](https://huggingface.co/Xenova/whisper-base) via [Transformers.js](https://huggingface.co/docs/transformers.js), with word timestamps, WebGPU acceleration and threaded WASM.
- **AI translation** — browser AI, MarianMT or [NLLB-200](https://huggingface.co/Xenova/nllb-200-distilled-600M), depending on the browser and language pair.
- **Subtitle editor** — segment list, timeline scrubbing, multi-language tracks, caption presets (font, color, background, outline, position).
- **Export options**
  - `.srt` subtitle file
  - MP4 or WebM with burned-in subtitles using WebCodecs and [Mediabunny](https://github.com/Vanilagy/mediabunny), with canvas and MediaRecorder as a fallback
- **Internationalization** — English (default) and Spanish, with static pages per locale.
- **Model caching** — model weights are reused from the browser's Cache Storage when available.
- **Audio-only mode** — upload MP3, WAV, or OGG files to generate subtitle files without needing video.

## Tech stack

| Layer | Technology |
| --- | --- |
| Framework | [Astro 7](https://astro.build) (static site) |
| Styling | [Tailwind CSS 4](https://tailwindcss.com) |
| Speech recognition | [@huggingface/transformers](https://www.npmjs.com/package/@huggingface/transformers) (Whisper Base) |
| Translation | Browser Prompt API, MarianMT, NLLB-200 |
| Audio extraction | Mediabunny and WebCodecs, with Web Audio and [FFmpeg WASM](https://ffmpegwasm.netlify.app) fallbacks |
| Video export | Mediabunny and WebCodecs, with an [AAC-LC encoder](https://mediabunny.dev/guide/extensions/aac-encoder) loaded on demand |
| Deployment | [Cloudflare Workers](https://workers.cloudflare.com) (static assets) |

## Requirements

- **Node.js** ≥ 24
- **pnpm** (recommended package manager for this repo)

For end users, a modern Chromium-based browser (Chrome, Edge, Brave) or Firefox is recommended. Safari works but WebCodecs export may fall back to the slower MediaRecorder path.

## Getting started

```sh
# Clone the repository
git clone https://github.com/midudev/subvid.app.git
cd subvid.app

# Install dependencies
bun install

# Start the dev server (http://localhost:4321)
bun run dev
```

No environment variables or external services are required for local development.

## Scripts

| Command | Description |
| --- | --- |
| `bun run dev` | Start Astro dev server at `localhost:4321` |
| `bun run build` | Build the Worker and assets in `.cloudflare/output/` |
| `bun run preview` | Preview the production build locally |
| `bun run deploy` | Build and deploy to Cloudflare Workers |
| `bun check` / `bun lint --all` | Check TypeScript and lint the source |
| `bun run test` | Run offline tests. Build first to include generated pages. |
| `bun scripts/benchmark-whisper.mjs --long` | Compare native CPU inference on the included demos with FFmpeg and real model weights. See [the benchmark notes](WHISPER_FIX.md). |

## Project structure

```text
src/
├── components/       # Astro UI (upload, config, editor, export modal, …)
├── i18n/ui.ts        # Translations (en, es) — server + client strings
├── layouts/          # HTML shell, hreflang, meta tags
├── pages/            # Routes: / (en), /es/ (es)
├── scripts/
│   ├── app.ts        # File selection and deferred session loading
│   ├── session.ts    # State, media, transcription and export
│   ├── asr/          # Window planning, language detection and word alignment
│   ├── media/        # Audio decoding, resampling, speech intervals and AAC support
│   ├── transcriber.worker.ts  # Speech recognition
│   ├── translation.worker.ts  # Local translation models
│   └── dom.ts        # DOM helpers
└── styles/           # Global and app-specific CSS
```

The app is a multi-stage SPA embedded in static Astro pages. Server-rendered copy lives in `src/i18n/ui.ts`. The build extracts the editor markup and runtime strings for each locale into a versioned asset. The file picker loads it alongside the session script and stylesheet. Whisper loads after a file or sample is selected.

## Architecture notes

- **Main thread** — UI, video playback, timeline, media orchestration and export rendering.
- **Audio worker** — decodes packets into mono 16 kHz PCM and preserves offsets relative to the video. The first nonzero audio starts Whisper while decoding continues. No intermediate WAV is required. Web Audio can decode short files without WebCodecs. As a last resort, FFmpeg reads the input through WORKERFS when available.
- **Transcriber worker** — receives 16 kHz mono audio by transfer. It transcribes one window at a time and sends partial text, final word times, speech intervals and waveform peaks.
- **Translation worker** — loads a local translation model only when needed. MarianMT uses short sentences as context and keeps the original cue timings.
- **Video export** — reuses compatible AAC-LC packets in MP4. When encoding is needed, a short test checks the browser's AAC encoder. If it fails, a small libavcodec-based encoder runs during export. Sources such as HE-AAC may still require the full FFmpeg core.
- **Model downloads** — Whisper Base weights take about 77 MB on WASM or 110 MB on WebGPU. The runtime and optional translation models download separately. The downloads panel displays progress and lets you clear cached models.

### Browser capabilities

| Capability | Used for |
| --- | --- |
| WebGPU | Faster Whisper inference (when supported) |
| WebCodecs | Fast MP4 export with burned-in subtitles |
| SharedArrayBuffer / cross-origin isolation | Enables multi-threaded ONNX inference when available |

## Deployment

Cloudflare Workers serves the static assets and routes requests through the `subvid-app` Worker. Both local deployment and Workers Builds use `cloudflare.config.ts` and the `cf` CLI.

```sh
bun run deploy
```

You need a [Cloudflare account](https://dash.cloudflare.com) and `cf` authenticated (`cf auth login`).

## Adding a language

1. Add the locale code to `i18n.locales` in `astro.config.mjs`.
2. Create `src/pages/<code>/index.astro` (copy `src/pages/es/index.astro`).
3. Add a translation block in `src/i18n/ui.ts` mirroring the English keys.
4. Register the display name in `languages` inside `src/i18n/ui.ts`.

## Privacy

subvid.app is designed around local-first processing:

- Videos are read from disk via the File API — never uploaded.
- AI models run in Web Workers with WASM/WebGPU.
- No analytics backend or user accounts in this codebase.

## License

See the repository for license details.

## Author

Built by [midudev](https://midu.dev) and [Contributors](https://github.com/midudev/subvid.app/graphs/contributors).
