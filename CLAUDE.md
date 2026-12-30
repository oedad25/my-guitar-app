# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Acoustic guitar tuner, metronome, chord library, song analyzer, and song chart tool — a standalone web app using vanilla JavaScript, HTML5, and CSS3 with no build tools, package managers, or external runtime dependencies. Uses the Web Audio API for audio processing. Song analysis runs entirely in the browser from uploaded audio or video files.

## Development

No build step. Open `index.html` directly in a browser to run the app. No npm, no bundler, no test framework.

Live deployment: https://oedad25.github.io/my-guitar-app/

## Architecture

Single-page app with these source files: `index.html`, `app.js`, `song-analyzer.js`, `song-analyzer-ui.js`, `style.css`.

**app.js** contains these main components:

- **Tuner class** — Pitch detection via autocorrelation algorithm on microphone input. Supports standard guitar tuning (E2, A2, D3, G3, B3, E4). Shows cents deviation with ±5 cent "in tune" threshold.
- **Metronome class** — Beat scheduling with Web Audio oscillators. Uses a lookahead scheduler for precise timing. Downbeat at 1000 Hz, regular beats at 800 Hz. BPM range 40–218.
- **chordData array** — Beginner open chord definitions (major, minor, 7th) with fret positions, finger numbers, and startFret.
- **ChordDiagram object** — Renders horizontal SVG fretboard diagrams with strings, frets, nut, finger dots, and muted/open string markers.
- **ChordPlayer class** — Strums chords via Web Audio triangle oscillators with 40ms stagger between strings and a guitar-like envelope.
- **ui object** — DOM controller that binds events, manages tuner/metronome/chord/chart state, and enforces mutual exclusion between tuner, chart playback, and song-analyzer playback.

**song-analyzer.js** estimates chords, key, tempo, capo shapes, and playing pattern from decoded mono audio. It uses an in-browser FFT, peak-based chroma, beat tracking, and key-aware Viterbi decoding so chord changes land on beats and diatonic chords win when the audio is ambiguous. It does not load Essentia, neural chord models, or other analysis libraries.

**song-analyzer-ui.js** handles file upload, decode errors, playback of audio or video, the synced chord timeline, capo adjustment, and handing results to the song chart tool.

All components share a single `AudioContext` instance managed at the module level.

## Song Analyzer Notes

- Uploaded files only: no YouTube import and no tab-audio capture.
- Audio limit 80 MB, video limit 200 MB, duration 5 seconds to 10 minutes.
- Chord, key, tempo, and pattern results are estimates. Chord changes should stay beat-aligned, and short but clearly supported chords such as a one-beat Cm or Ab should not be smoothed away. Suggested practice patterns must stay labeled as suggestions.
- Keep non-diatonic chords possible when the audio clearly supports them. Do not add a trained neural model unless that is explicitly requested.
- Keep the app deployable as a static GitHub Pages site with no backend and no API keys.
