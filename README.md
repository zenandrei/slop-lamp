<p align="center"><img src="assets/icon.png" width="112" alt=""></p>
<h1 align="center">Slop Lamp</h1>
<p align="center">A Chrome extension that shines a UV lamp on images and videos and shows which ones carry AI signals.<br>Everything is checked on your device.</p>

![Slop Lamp marking AI-made images on a page](docs/screenshot-1.png)

Like the lamp shops use on banknotes, it reveals marks you can't normally see. Anything with a signal gets a coloured frame and a stamp. Click the stamp to switch on the lamp and see the evidence. Media with no signals stays untouched.

## What it finds

| Signal | Where it comes from | Media |
|---|---|---|
| **Content Credentials** (C2PA) | Signed metadata from OpenAI, Google, Adobe and others: who made the file, with what, and whether it changed since | images, MP4, MOV |
| **invisible-watermark** | The hidden pattern that the Stable Diffusion 1.x, 2.x, SDXL and FLUX reference code adds | images, some video frames |
| **Video Seal** | Meta's open video and image watermark | images, video frames |
| **The site's own AI label** | Instagram, Facebook, Threads, TikTok, YouTube, Pinterest, and LinkedIn's Content Credentials badge | posts on those sites |

| Stamp | Meaning |
|---|---|
| 🩷 Made with AI, Labeled as AI | A valid AI credential, or the site itself labels the post |
| 💛 Hidden watermark | A known AI watermark is in the pixels |
| 💙 Signed, Has Content Credentials | Signed, with no claim that AI was used |
| 🧡 AI credential, altered or not valid | The file changed after it was signed, often just from compression, or the signature doesn't check out |
| 💜 Passed through Claude | A credential says Claude handed over the file. Claude may or may not have made it |

## What it can't tell you

**No stamp doesn't mean a human made it.** Most sites strip credentials when they re-encode uploads, and most AI images on the web carry nothing that can be read. Slop Lamp reports evidence it finds. It never guesses from how an image looks.

- Google's SynthID can't be checked locally, because the detector isn't public.
- invisible-watermark rarely survives JPEG compression.
- Site labels exist only if the site detected AI at upload or the creator disclosed it.
- TikTok, Reels and similar streams have no file to check, so 8 to 20 frames are sampled while they play.

## Install

Not in the Chrome Web Store yet. From source, with Node 20.11 or later:

```bash
git clone https://github.com/zenandrei/slop-lamp.git
cd slop-lamp
npm install
npm run build
```

Then open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick the `extension` folder. The first build downloads the 134 MB Video Seal model from this repository's releases and verifies its checksum.

## Privacy

No servers, accounts, analytics or ads. Files are downloaded again from the site that already serves them, checked in memory, and sent nowhere. See [PRIVACY.md](PRIVACY.md).

## How it works

```
page ── content.js ── background.js ── offscreen.js
        finds media,   routes and       C2PA (WASM), invisible-watermark (JS),
        draws marks    caches results   Video Seal (WebGPU, or CPU as a fallback)
```

Checks run in two passes: credentials and invisible-watermark first (tens of milliseconds), then Video Seal (about 20 ms a frame with WebGPU on an M3 Pro, about 350 ms on the CPU). Only the tab you're looking at is checked.

| Path | What's there |
|---|---|
| `extension/src/content.js` | finding media, stamps, the evidence card |
| `extension/src/layers.js` | keeps frames glued to media while scrolling, with scroll-linked animations |
| `extension/src/offscreen.js` | downloads and checks files |
| `extension/src/platform-labels.js`, `meta-main.js` | reading sites' own AI labels |
| `lib/` | watermark decoders and the credential summary |
| `tools/export_videoseal.py` | how the ONNX model was made |

## Development

```bash
npm run build                      # development build; a loaded extension reloads itself
npx playwright install chromium    # once
npm test                           # unit and browser tests, about 25 seconds
npm run package                    # release zip in release/
```

The images in `tests/media` were made with AI for this project.

## Licence

[MIT](LICENSE), Copyright (c) 2026 Recordo LLC. Third-party components are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
