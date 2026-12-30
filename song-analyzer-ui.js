/**
 * Song Analyzer UI: upload, playback, timeline, capo controls, and chart handoff.
 */
(function () {
    if (typeof document === "undefined" || !window.SongAnalysis) return;

    const analysis = window.SongAnalysis;

    const SongAnalyzerUI = {
        file: null,
        objectUrl: null,
        result: null,
        selectedCapo: 0,
        media: null,
        rafId: null,
        analyzing: false,

        init() {
            this.section = document.getElementById("song-analyzer");
            if (!this.section) return;

            this.fileInput = document.getElementById("analyzer-file-input");
            this.dropzone = document.getElementById("analyzer-dropzone");
            this.fileMeta = document.getElementById("analyzer-file-meta");
            this.analyzeBtn = document.getElementById("analyzer-analyze-btn");
            this.status = document.getElementById("analyzer-status");
            this.progressWrap = document.getElementById("analyzer-progress-wrap");
            this.progressBar = document.getElementById("analyzer-progress-bar");
            this.results = document.getElementById("analyzer-results");
            this.playerHost = document.getElementById("analyzer-player");
            this.currentChord = document.getElementById("analyzer-current-chord");
            this.timeline = document.getElementById("analyzer-timeline");
            this.summary = document.getElementById("analyzer-summary");
            this.capoHost = document.getElementById("analyzer-capo-buttons");
            this.shapeHost = document.getElementById("analyzer-shapes");
            this.patternHost = document.getElementById("analyzer-pattern");
            this.openChartBtn = document.getElementById("analyzer-open-chart-btn");
            this.chordSheet = document.getElementById("analyzer-chord-sheet");

            this.fileInput.addEventListener("change", (event) => {
                const file = event.target.files && event.target.files[0];
                if (file) this.setFile(file);
            });

            ["dragenter", "dragover"].forEach((name) => {
                this.dropzone.addEventListener(name, (event) => {
                    event.preventDefault();
                    this.dropzone.classList.add("dragover");
                });
            });
            ["dragleave", "drop"].forEach((name) => {
                this.dropzone.addEventListener(name, (event) => {
                    event.preventDefault();
                    this.dropzone.classList.remove("dragover");
                });
            });
            this.dropzone.addEventListener("drop", (event) => {
                const file = event.dataTransfer.files && event.dataTransfer.files[0];
                if (file) this.setFile(file);
            });

            this.analyzeBtn.addEventListener("click", () => this.analyzeCurrentFile());
            this.openChartBtn.addEventListener("click", () => this.openInSongChart());
            this.analyzeBtn.disabled = true;
        },

        setFile(file) {
            const error = analysis.validateFile(file);
            this.pausePlayback();
            this.result = null;
            this.results.hidden = true;
            this.file = file;
            this.fileMeta.textContent = `${file.name} • ${formatBytes(file.size)}`;
            if (error) {
                this.setStatus(error, true);
                this.analyzeBtn.disabled = true;
                return;
            }
            this.setStatus("Ready to analyze. Processing stays in this browser.", false);
            this.analyzeBtn.disabled = false;
        },

        async analyzeCurrentFile() {
            if (!this.file || this.analyzing) return;
            const error = analysis.validateFile(this.file);
            if (error) {
                this.setStatus(error, true);
                return;
            }

            this.analyzing = true;
            this.analyzeBtn.disabled = true;
            this.progressWrap.hidden = false;
            this.setProgress(0.02, "Reading file");
            this.pausePlayback();
            this.stopOtherAudio();

            try {
                const decoded = await this.decodeFile(this.file);
                if (decoded.duration < analysis.LIMITS.minDurationSec) {
                    throw new Error("This file is shorter than 5 seconds, so there is not enough audio to analyze.");
                }
                if (decoded.duration > analysis.LIMITS.maxDurationSec) {
                    throw new Error("This file is longer than 10 minutes. Trim it and try again.");
                }

                const mono = analysis.mixToMono(decoded);
                const result = await analysis.analyzeMonoSamples(mono, decoded.sampleRate, (value, label) => {
                    this.setProgress(value, label);
                });
                this.result = result;
                this.selectedCapo = result.capo.best.capo;
                this.renderResults();
                this.setStatus("Analysis complete. Chords are aligned to estimated beats. Key, tempo, and pattern are estimates.", false);
            } catch (err) {
                console.error(err);
                const message = friendlyDecodeError(err, this.file);
                this.setStatus(message, true);
                this.results.hidden = true;
            } finally {
                this.analyzing = false;
                this.analyzeBtn.disabled = !this.file;
                this.progressWrap.hidden = true;
            }
        },

        async decodeFile(file) {
            this.setProgress(0.05, "Decoding audio");
            const ctx = getAudioContext();
            await ctx.resume();
            const buffer = await file.arrayBuffer();
            try {
                return await ctx.decodeAudioData(buffer.slice(0));
            } catch (err) {
                const info = analysis.classifyFile(file);
                if (info.isVideo) {
                    throw new Error("Could not decode the audio track in this video. Try MP4, MOV, or WebM with a common audio codec such as AAC or Opus.");
                }
                throw new Error("Could not decode this audio file. Try MP3, WAV, OGG, FLAC, M4A, or AAC.");
            }
        },

        renderResults() {
            const result = this.result;
            this.results.hidden = false;
            this.mountPlayer();
            this.renderSummary();
            this.renderCapoButtons();
            this.renderShapes();
            this.renderPattern();
            this.renderTimeline();
            this.renderChordSheet();
            this.updatePlayhead();
        },

        mountPlayer() {
            this.teardownPlayer();
            this.objectUrl = URL.createObjectURL(this.file);
            const info = analysis.classifyFile(this.file);
            const media = document.createElement(info.isVideo ? "video" : "audio");
            media.controls = true;
            media.preload = "metadata";
            media.src = this.objectUrl;
            media.className = info.isVideo ? "analyzer-video" : "analyzer-audio";
            if (info.isVideo) media.playsInline = true;
            media.addEventListener("play", () => {
                this.stopOtherAudio();
                this.startPlayheadLoop();
            });
            media.addEventListener("pause", () => this.stopPlayheadLoop());
            media.addEventListener("ended", () => this.stopPlayheadLoop());
            media.addEventListener("seeked", () => this.updatePlayhead());
            media.addEventListener("timeupdate", () => this.updatePlayhead());
            this.playerHost.innerHTML = "";
            this.playerHost.appendChild(media);
            this.media = media;
        },

        renderSummary() {
            const result = this.result;
            const playKey = analysis.NOTE_NAMES[
                (analysis.NOTE_NAMES.indexOf(result.keyRoot) - this.selectedCapo + 12) % 12
            ] + result.keyQuality;
            this.summary.innerHTML = "";
            const items = [
                ["Estimated key", result.key],
                ["Estimated tempo", `${result.tempo.bpm} BPM`],
                ["Suggested capo", `Capo ${result.capo.best.capo} • play ${result.capo.best.playKey} shapes`],
                ["Current capo", `Capo ${this.selectedCapo} • play ${playKey} shapes`]
            ];
            items.forEach(([label, value]) => {
                const card = document.createElement("div");
                card.className = "analyzer-stat";
                card.innerHTML = `<span>${label}</span><strong>${value}</strong>`;
                this.summary.appendChild(card);
            });
        },

        renderCapoButtons() {
            this.capoHost.innerHTML = "";
            for (let capo = 0; capo <= 7; capo++) {
                const button = document.createElement("button");
                button.type = "button";
                button.className = "capo-btn";
                const playKey = analysis.NOTE_NAMES[
                    (analysis.NOTE_NAMES.indexOf(this.result.keyRoot) - capo + 12) % 12
                ] + this.result.keyQuality;
                button.textContent = `Capo ${capo} (${playKey})`;
                button.setAttribute("aria-pressed", capo === this.selectedCapo ? "true" : "false");
                if (capo === this.selectedCapo) button.classList.add("active");
                if (capo === this.result.capo.best.capo) button.title = "Suggested beginner-friendly capo";
                button.addEventListener("click", () => {
                    this.selectedCapo = capo;
                    this.renderSummary();
                    this.renderCapoButtons();
                    this.renderShapes();
                    this.renderTimeline();
                    this.renderChordSheet();
                    this.updatePlayhead();
                });
                this.capoHost.appendChild(button);
            }
        },

        renderShapes() {
            this.shapeHost.innerHTML = "";
            const note = document.createElement("p");
            note.className = "analyzer-note";
            note.textContent = this.selectedCapo === this.result.capo.best.capo
                ? "These are the shapes to play with the suggested capo. Sounding chords stay the same."
                : "Capo changed. Shapes below are transposed for the capo you selected.";
            this.shapeHost.appendChild(note);

            const row = document.createElement("div");
            row.className = "analyzer-shape-row";
            this.result.uniqueChords.forEach((sounding) => {
                const shape = analysis.transposeAnalyzerChord(sounding, -this.selectedCapo);
                const wrap = document.createElement("button");
                wrap.type = "button";
                wrap.className = "analyzer-shape";
                wrap.innerHTML = `<span class="analyzer-shape-sounding">${sounding}</span><span class="analyzer-shape-play">${shape}</span>`;
                wrap.title = `Sounding ${sounding}, play ${shape}`;
                const diagram = document.createElement("div");
                diagram.className = "analyzer-mini-diagram";
                wrap.appendChild(diagram);
                wrap.addEventListener("click", () => {
                    if (typeof ui !== "undefined") {
                        ui.showChordFromName(shape);
                        chordPlayer.playChordName(shape);
                    }
                });
                row.appendChild(wrap);
                const chord = (typeof findChordByName === "function" && (findChordByName(shape) || createGeneratedChord(shape))) || null;
                if (chord && typeof ChordDiagram !== "undefined") ChordDiagram.render(chord, diagram);
            });
            this.shapeHost.appendChild(row);
        },

        renderPattern() {
            const pattern = this.result.pattern;
            const bassMove = pattern.bassThenTrebleRatio >= 0.55
                ? "Bass notes are often followed by higher-string motion."
                : "Bass and higher strings often move together, or the pattern is unclear.";
            this.patternHost.innerHTML = `
                <h3>Playing pattern</h3>
                <p><strong>Estimated from the audio:</strong> ${pattern.style} (${pattern.styleConfidence} confidence), ${pattern.subdivision}.</p>
                <p><strong>Estimated bass vs treble:</strong> ${bassMove}</p>
                <p class="analyzer-pattern-notation">${pattern.suggestion.notation}</p>
                <p class="analyzer-note"><strong>Suggested practice pattern:</strong> ${pattern.suggestion.summary}</p>
            `;
        },

        renderTimeline() {
            const result = this.result;
            this.timeline.innerHTML = "";
            const duration = result.duration || 1;
            result.chords.forEach((segment) => {
                const button = document.createElement("button");
                button.type = "button";
                const shape = segment.chord === "N" ? "N" : analysis.transposeAnalyzerChord(segment.chord, -this.selectedCapo);
                const width = Math.max(2.4, ((segment.endTime - segment.startTime) / duration) * 100);
                button.className = "analyzer-segment" + (segment.chord === "N" ? " is-silence" : segment.chord.endsWith("m") ? " is-minor" : " is-major");
                button.style.width = `${width}%`;
                button.dataset.start = String(segment.startTime);
                button.dataset.end = String(segment.endTime);
                button.dataset.chord = segment.chord;
                button.innerHTML = `<span>${segment.chord === "N" ? "—" : segment.chord}</span><small>${shape === segment.chord || segment.chord === "N" ? "" : shape}</small>`;
                button.setAttribute("aria-label", `${segment.chord === "N" ? "No chord" : segment.chord}, ${analysis.formatTimestamp(segment.startTime)} to ${analysis.formatTimestamp(segment.endTime)}`);
                button.addEventListener("click", () => this.seek(segment.startTime));
                this.timeline.appendChild(button);
            });
            const playhead = document.createElement("div");
            playhead.className = "analyzer-playhead";
            playhead.id = "analyzer-playhead";
            this.timeline.appendChild(playhead);
        },

        renderChordSheet() {
            this.chordSheet.innerHTML = "";
            this.result.chords.forEach((segment) => {
                if (segment.chord === "N") return;
                const button = document.createElement("button");
                button.type = "button";
                button.className = "chart-chord";
                const shape = analysis.transposeAnalyzerChord(segment.chord, -this.selectedCapo);
                button.textContent = this.selectedCapo ? `${segment.chord} → ${shape}` : segment.chord;
                button.title = `${analysis.formatTimestamp(segment.startTime)} sounding ${segment.chord}`;
                button.addEventListener("click", () => this.seek(segment.startTime));
                this.chordSheet.appendChild(button);
            });
        },

        seek(time) {
            if (!this.media) return;
            this.media.currentTime = time;
            this.updatePlayhead();
        },

        startPlayheadLoop() {
            this.stopPlayheadLoop();
            const tick = () => {
                this.updatePlayhead();
                this.rafId = requestAnimationFrame(tick);
            };
            this.rafId = requestAnimationFrame(tick);
        },

        stopPlayheadLoop() {
            if (this.rafId) cancelAnimationFrame(this.rafId);
            this.rafId = null;
        },

        updatePlayhead() {
            if (!this.result || !this.media) return;
            const time = this.media.currentTime || 0;
            const duration = this.result.duration || this.media.duration || 1;
            const playhead = document.getElementById("analyzer-playhead");
            if (playhead) playhead.style.left = `${Math.min(100, (time / duration) * 100)}%`;

            let segment = this.result.chords.find((item) => time >= item.startTime && time < item.endTime);
            if (!segment && this.result.chords.length) {
                segment = time < this.result.chords[0].startTime
                    ? this.result.chords[0]
                    : this.result.chords[this.result.chords.length - 1];
            }
            if (!segment) return;
            const shape = segment.chord === "N" ? "—" : analysis.transposeAnalyzerChord(segment.chord, -this.selectedCapo);
            this.currentChord.textContent = segment.chord === "N" ? "—" : segment.chord;
            this.currentChord.dataset.shape = shape;
            const shapeLabel = document.getElementById("analyzer-current-shape");
            if (shapeLabel) {
                shapeLabel.textContent = segment.chord === "N"
                    ? "No chord"
                    : (this.selectedCapo ? `Play ${shape} with capo ${this.selectedCapo}` : `Play ${shape}`);
            }
            this.timeline.querySelectorAll(".analyzer-segment").forEach((button) => {
                const active = time >= Number(button.dataset.start) && time < Number(button.dataset.end);
                button.classList.toggle("active", active);
            });
            const activeButton = this.timeline.querySelector(".analyzer-segment.active");
            if (activeButton) {
                const left = activeButton.offsetLeft - this.timeline.clientWidth / 2;
                this.timeline.scrollTo({ left: Math.max(0, left), behavior: "smooth" });
            }
        },

        openInSongChart() {
            if (!this.result || typeof ui === "undefined") return;
            const text = analysis.buildChartText(this.result, this.selectedCapo);
            ui.loadAnalyzedChart(text, this.result.key, this.selectedCapo);
        },

        pausePlayback() {
            if (this.media && !this.media.paused) this.media.pause();
            this.stopPlayheadLoop();
        },

        stopOtherAudio() {
            if (typeof ui !== "undefined" && ui.isTunerRunning) {
                tuner.stop();
                ui.startTunerBtn.textContent = "Start Tuner";
                ui.startTunerBtn.classList.remove("active");
                ui.isTunerRunning = false;
            }
            if (typeof ui !== "undefined") ui.stopChartPlayback();
        },

        teardownPlayer() {
            this.pausePlayback();
            if (this.media) {
                this.media.removeAttribute("src");
                this.media.load();
                this.media = null;
            }
            if (this.objectUrl) {
                URL.revokeObjectURL(this.objectUrl);
                this.objectUrl = null;
            }
            if (this.playerHost) this.playerHost.innerHTML = "";
        },

        setStatus(message, isError) {
            this.status.textContent = message;
            this.status.classList.toggle("is-error", Boolean(isError));
        },

        setProgress(value, label) {
            this.progressBar.style.width = `${Math.round(value * 100)}%`;
            this.status.textContent = label;
        }
    };

    function formatBytes(bytes) {
        if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
        return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    }

    function friendlyDecodeError(err, file) {
        if (err && err.message) return err.message;
        const info = analysis.classifyFile(file || {});
        return info.isVideo
            ? "Could not decode this video file."
            : "Could not decode this audio file.";
    }

    window.SongAnalyzerUI = SongAnalyzerUI;
    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", () => SongAnalyzerUI.init());
    } else {
        SongAnalyzerUI.init();
    }
})();
