/**
 * Client-side song analyzer: decode uploaded audio/video, estimate chords,
 * key, tempo, capo-friendly shapes, and a playing-pattern description.
 * No network calls and no third-party analysis libraries.
 */
(function (root) {
    const NOTE_NAMES = ["C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"];
    const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
    const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
    const EASY_SHAPES = new Set(["C", "D", "E", "G", "A", "Am", "Dm", "Em", "C7", "D7", "E7", "G7", "A7", "Cadd9", "Fmaj7"]);
    const MEDIUM_SHAPES = new Set(["F", "B7"]);

    const LIMITS = {
        maxAudioBytes: 80 * 1024 * 1024,
        maxVideoBytes: 200 * 1024 * 1024,
        maxDurationSec: 10 * 60,
        minDurationSec: 5
    };

    const AUDIO_EXTENSIONS = ["mp3", "wav", "ogg", "oga", "flac", "m4a", "aac", "opus", "weba"];
    const VIDEO_EXTENSIONS = ["mp4", "m4v", "mov", "webm", "ogv"];

    function hann(n, N) {
        return 0.5 * (1 - Math.cos((2 * Math.PI * n) / (N - 1)));
    }

    function fft(re, im) {
        const n = re.length;
        for (let i = 1, j = 0; i < n; i++) {
            let bit = n >> 1;
            for (; j & bit; bit >>= 1) j ^= bit;
            j ^= bit;
            if (i < j) {
                const tr = re[i]; re[i] = re[j]; re[j] = tr;
                const ti = im[i]; im[i] = im[j]; im[j] = ti;
            }
        }
        for (let len = 2; len <= n; len <<= 1) {
            const ang = (-2 * Math.PI) / len;
            const wlenRe = Math.cos(ang);
            const wlenIm = Math.sin(ang);
            for (let i = 0; i < n; i += len) {
                let wRe = 1;
                let wIm = 0;
                for (let j = 0; j < len / 2; j++) {
                    const uRe = re[i + j];
                    const uIm = im[i + j];
                    const vRe = re[i + j + len / 2] * wRe - im[i + j + len / 2] * wIm;
                    const vIm = re[i + j + len / 2] * wIm + im[i + j + len / 2] * wRe;
                    re[i + j] = uRe + vRe;
                    im[i + j] = uIm + vIm;
                    re[i + j + len / 2] = uRe - vRe;
                    im[i + j + len / 2] = uIm - vIm;
                    const nextWRe = wRe * wlenRe - wIm * wlenIm;
                    wIm = wRe * wlenIm + wIm * wlenRe;
                    wRe = nextWRe;
                }
            }
        }
    }

    function resampleLinear(input, fromRate, toRate) {
        if (fromRate === toRate) return input instanceof Float32Array ? input : Float32Array.from(input);
        const ratio = fromRate / toRate;
        const outLen = Math.max(1, Math.floor(input.length / ratio));
        const out = new Float32Array(outLen);
        for (let i = 0; i < outLen; i++) {
            const src = i * ratio;
            const i0 = Math.floor(src);
            const i1 = Math.min(i0 + 1, input.length - 1);
            const frac = src - i0;
            out[i] = input[i0] * (1 - frac) + input[i1] * frac;
        }
        return out;
    }

    function mixToMono(audioBuffer) {
        const length = audioBuffer.length;
        const channels = audioBuffer.numberOfChannels;
        const mono = new Float32Array(length);
        for (let c = 0; c < channels; c++) {
            const data = audioBuffer.getChannelData(c);
            for (let i = 0; i < length; i++) mono[i] += data[i] / channels;
        }
        return mono;
    }

    function magnitudeSpectrum(frame, window, re, im) {
        const n = frame.length;
        for (let i = 0; i < n; i++) {
            re[i] = frame[i] * window[i];
            im[i] = 0;
        }
        fft(re, im);
        const mag = new Float64Array(n / 2);
        for (let i = 0; i < mag.length; i++) mag[i] = Math.hypot(re[i], im[i]);
        return mag;
    }

    function spectralPeaks(mag, sampleRate, fftSize, fmin, fmax, maxPeaks) {
        const binHz = sampleRate / fftSize;
        const i0 = Math.max(2, Math.floor(fmin / binHz));
        const i1 = Math.min(mag.length - 3, Math.ceil(fmax / binHz));
        const peaks = [];
        let maxMag = 0;
        for (let i = i0; i <= i1; i++) maxMag = Math.max(maxMag, mag[i]);
        const floor = maxMag * 0.08;
        for (let i = i0; i <= i1; i++) {
            if (mag[i] > floor && mag[i] > mag[i - 1] && mag[i] >= mag[i + 1]) {
                const a = mag[i - 1];
                const b = mag[i];
                const c = mag[i + 1];
                const denom = a - 2 * b + c;
                const delta = denom ? 0.5 * (a - c) / denom : 0;
                peaks.push({ freq: (i + delta) * binHz, mag: b });
            }
        }
        peaks.sort((a, b) => b.mag - a.mag);
        return peaks.slice(0, maxPeaks);
    }

    function estimateTuningCents(samples, sampleRate) {
        const fftSize = 8192;
        const window = Float64Array.from({ length: fftSize }, (_, i) => hann(i, fftSize));
        const re = new Float64Array(fftSize);
        const im = new Float64Array(fftSize);
        const hist = new Float64Array(51);
        const hop = Math.max(fftSize, Math.floor(sampleRate * 0.35));
        for (let start = 0; start + fftSize < samples.length; start += hop) {
            const mag = magnitudeSpectrum(samples.subarray(start, start + fftSize), window, re, im);
            const peaks = spectralPeaks(mag, sampleRate, fftSize, 80, 1200, 12);
            for (const peak of peaks) {
                const midi = 69 + 12 * Math.log2(peak.freq / 440);
                const cents = Math.round((midi - Math.round(midi)) * 100);
                if (cents < -25 || cents > 25) continue;
                hist[cents + 25] += peak.mag;
            }
        }
        let best = 0;
        let bestValue = -1;
        for (let i = 0; i < 51; i++) {
            const smooth = hist[i] + 0.5 * (hist[i - 1] || 0) + 0.5 * (hist[i + 1] || 0);
            if (smooth > bestValue) {
                bestValue = smooth;
                best = i - 25;
            }
        }
        return best;
    }

    function chromaFromPeaks(peaks, tuningCents) {
        const chroma = new Float64Array(12);
        const bass = new Float64Array(12);
        const tuning = Math.pow(2, tuningCents / 1200);
        for (const peak of peaks) {
            const freq = peak.freq / tuning;
            addPeakToChroma(chroma, bass, freq, peak.mag, 1);
            for (const harmonic of [2, 3]) {
                const fundamental = freq / harmonic;
                if (fundamental >= 70 && fundamental <= 500) {
                    addPeakToChroma(chroma, bass, fundamental, peak.mag * 0.14, 0.7);
                }
            }
        }
        return { chroma, bass };
    }

    function addPeakToChroma(chroma, bass, freq, mag, weight) {
        if (freq < 70 || freq > 1600) return;
        const midi = 69 + 12 * Math.log2(freq / 440);
        const nearest = Math.round(midi);
        const dist = Math.abs(midi - nearest);
        if (dist > 0.4) return;
        const pc = ((nearest % 12) + 12) % 12;
        const value = mag * weight * (1 - dist);
        chroma[pc] += value;
        if (freq < 260) bass[pc] += value * (freq < 180 ? 1.4 : 1);
    }

    function cosine(a, b) {
        let dot = 0;
        let na = 0;
        let nb = 0;
        for (let i = 0; i < a.length; i++) {
            dot += a[i] * b[i];
            na += a[i] * a[i];
            nb += b[i] * b[i];
        }
        return dot / ((Math.sqrt(na) * Math.sqrt(nb)) || 1);
    }

    function rotate(profile, semitones) {
        const out = new Float64Array(12);
        for (let i = 0; i < 12; i++) out[(i + semitones) % 12] = profile[i];
        return out;
    }

    function chordTemplates() {
        const templates = [];
        for (let root = 0; root < 12; root++) {
            const maj = new Float64Array(12);
            maj[root] = 1;
            maj[(root + 4) % 12] = 0.85;
            maj[(root + 7) % 12] = 0.95;
            templates.push({ name: NOTE_NAMES[root], root, quality: "", vec: maj });

            const min = new Float64Array(12);
            min[root] = 1;
            min[(root + 3) % 12] = 0.9;
            min[(root + 7) % 12] = 0.95;
            templates.push({ name: NOTE_NAMES[root] + "m", root, quality: "m", vec: min });
        }
        return templates;
    }

    const TEMPLATES = chordTemplates();

    function chromaShare(chroma, pc) {
        let sum = 0;
        for (let i = 0; i < 12; i++) sum += chroma[i];
        return sum ? chroma[pc] / sum : 0;
    }

    function scoreChord(chroma, bass, template) {
        const similarity = cosine(chroma, template.vec);
        const bassRoot = chromaShare(bass, template.root);
        const chromaRoot = chromaShare(chroma, template.root);
        const thirdPc = template.quality === "m" ? (template.root + 3) % 12 : (template.root + 4) % 12;
        const otherThird = template.quality === "m" ? (template.root + 4) % 12 : (template.root + 3) % 12;
        const third = chromaShare(chroma, thirdPc);
        const wrongThird = chromaShare(chroma, otherThird);
        const fifth = chromaShare(chroma, (template.root + 7) % 12);
        return similarity + 0.35 * bassRoot + 0.18 * chromaRoot + 0.22 * third + 0.08 * fifth - 0.28 * wrongThird;
    }



    function buildRegularBeatGrid(onset, hopSec, bpm, duration) {
        const beat = 60 / Math.max(bpm, 1);
        const period = Math.max(1, beat / hopSec);
        let bestPhase = 0;
        let bestScore = -Infinity;
        const phaseSteps = Math.max(1, Math.round(period));
        for (let phase = 0; phase < phaseSteps; phase++) {
            let score = 0;
            let count = 0;
            for (let t = phase; t < onset.length; t += period) {
                const index = Math.round(t);
                if (index >= 0 && index < onset.length) {
                    score += onset[index];
                    count++;
                }
            }
            score = count ? score / count : 0;
            if (score > bestScore) {
                bestScore = score;
                bestPhase = phase;
            }
        }
        const beats = [];
        let start = bestPhase * hopSec;
        if (start > beat * 0.5) start -= beat;
        if (start < 0) start = 0;
        for (let t = start; t < duration - 0.03; t += beat) beats.push(Math.max(0, t));
        if (!beats.length) beats.push(0);
        return beats;
    }

    function snapBeatsToOnsets(beatTimes, onsetTimes, maxShift) {
        return beatTimes.map((beatTime) => {
            let best = beatTime;
            let bestDist = maxShift;
            for (const onset of onsetTimes) {
                const dist = Math.abs(onset - beatTime);
                if (dist < bestDist) {
                    bestDist = dist;
                    best = onset;
                }
            }
            return best;
        }).filter((time, index, list) => index === 0 || time - list[index - 1] > 0.12);
    }

    function estimateDownbeatPhase(beatTimes, bassOnsetTimes) {
        let bestPhase = 0;
        let bestScore = -Infinity;
        for (let phase = 0; phase < 4; phase++) {
            let score = 0;
            for (let i = phase; i < beatTimes.length; i += 4) {
                const beatTime = beatTimes[i];
                if (bassOnsetTimes.some((bassTime) => Math.abs(bassTime - beatTime) < 0.09)) score += 1.4;
                if (i === 0 || i === phase) score += 0.2;
            }
            if (score > bestScore) {
                bestScore = score;
                bestPhase = phase;
            }
        }
        return bestPhase;
    }


    function aggregateBeatFrames(frames, beatTimes, duration) {
        const beats = [];
        for (let i = 0; i < beatTimes.length; i++) {
            const startTime = beatTimes[i];
            const endTime = i + 1 < beatTimes.length ? beatTimes[i + 1] : duration;
            if (endTime - startTime < 0.08) continue;
            const chroma = new Float64Array(12);
            const bass = new Float64Array(12);
            let rms = 0;
            let count = 0;
            for (const frame of frames) {
                if (frame.time < startTime || frame.time >= endTime) continue;
                for (let p = 0; p < 12; p++) {
                    chroma[p] += frame.chroma[p];
                    bass[p] += frame.bass[p];
                }
                rms += frame.rms;
                count++;
            }
            if (!count) {
                const nearest = frames.reduce((best, frame) => (
                    Math.abs(frame.time - (startTime + endTime) / 2) < Math.abs(best.time - (startTime + endTime) / 2) ? frame : best
                ), frames[0]);
                beats.push({
                    startTime,
                    endTime,
                    time: (startTime + endTime) / 2,
                    rms: nearest.rms,
                    chroma: Float64Array.from(nearest.chroma),
                    bass: Float64Array.from(nearest.bass)
                });
                continue;
            }
            beats.push({
                startTime,
                endTime,
                time: (startTime + endTime) / 2,
                rms: rms / count,
                chroma,
                bass
            });
        }
        return beats;
    }

    function diatonicChordSet(keyName) {
        return diatonicChords(keyName);
    }

    function chordFunctionBonus(prevChord, nextChord, keyName) {
        if (!prevChord || !nextChord || prevChord === "N" || nextChord === "N") return 0;
        const minor = keyName.endsWith("m");
        const root = NOTE_NAMES.indexOf(keyName.replace(/m$/, ""));
        if (root < 0) return 0;
        const degree = (chord) => {
            const parsed = parseAnalyzerChord(chord);
            if (!parsed) return -1;
            return (parsed.root - root + 12) % 12;
        };
        const prev = degree(prevChord);
        const next = degree(nextChord);
        if (prev < 0 || next < 0) return 0;

        const majorMoves = {
            "0-5": 0.22, "0-7": 0.24, "0-9": 0.16, "0-2": 0.12,
            "5-7": 0.18, "5-0": 0.16, "7-0": 0.28, "2-7": 0.22,
            "9-5": 0.16, "9-2": 0.12, "9-7": 0.1, "4-9": 0.08
        };
        const minorMoves = {
            "0-5": 0.2, "0-7": 0.24, "0-8": 0.16, "0-3": 0.14,
            "5-7": 0.16, "7-0": 0.28, "8-3": 0.12, "8-7": 0.12,
            "3-8": 0.1, "3-7": 0.12, "10-0": 0.14, "5-0": 0.14
        };
        const table = minor ? minorMoves : majorMoves;
        return table[`${prev}-${next}`] || 0;
    }

    function keyAwareEmission(frame, keyName) {
        const diatonic = diatonicChordSet(keyName);
        const scores = TEMPLATES.map((template) => {
            let score = scoreChord(frame.chroma, frame.bass, template);
            if (diatonic.has(template.name)) score += 0.22;
            else score -= 0.08;
            const parsed = parseAnalyzerChord(template.name);
            if (parsed) {
                const majorThird = chromaShare(frame.chroma, (parsed.root + 4) % 12);
                const minorThird = chromaShare(frame.chroma, (parsed.root + 3) % 12);
                const thirdGap = Math.abs(majorThird - minorThird);
                if (thirdGap < 0.07) {
                    const alternate = parsed.quality === "m" ? NOTE_NAMES[parsed.root] : NOTE_NAMES[parsed.root] + "m";
                    if (diatonic.has(template.name) && !diatonic.has(alternate)) score += 0.08;
                    if (!diatonic.has(template.name) && diatonic.has(alternate)) score -= 0.1;
                }
            }
            return score;
        });
        const max = Math.max(...scores);
        const noChord = frame.rms < 0.008 || max < 0.7 ? 1.35 : 0.12;
        return scores.concat([noChord]);
    }

    function keyAwareViterbi(emissions, keyName, downbeatPhase) {
        const T = emissions.length;
        const N = emissions[0].length;
        const names = TEMPLATES.map((template) => template.name).concat(["N"]);
        const dp = Array.from({ length: T }, () => new Float64Array(N).fill(-Infinity));
        const bp = Array.from({ length: T }, () => new Int16Array(N));
        for (let s = 0; s < N; s++) dp[0][s] = emissions[0][s];

        for (let t = 1; t < T; t++) {
            const onDownbeat = ((t - downbeatPhase) % 4 + 4) % 4 === 0;
            for (let s = 0; s < N; s++) {
                let best = -Infinity;
                let arg = 0;
                for (let p = 0; p < N; p++) {
                    let transition = 0;
                    if (p === s) transition = 0.22;
                    else if (onDownbeat) transition = 0.12;
                    else transition = -0.06;
                    transition += chordFunctionBonus(names[p], names[s], keyName);
                    const value = dp[t - 1][p] + transition;
                    if (value > best) {
                        best = value;
                        arg = p;
                    }
                }
                dp[t][s] = best + emissions[t][s];
                bp[t][s] = arg;
            }
        }

        const path = new Array(T);
        let state = 0;
        for (let i = 1; i < N; i++) if (dp[T - 1][i] > dp[T - 1][state]) state = i;
        path[T - 1] = state;
        for (let t = T - 1; t > 0; t--) {
            state = bp[t][state];
            path[t - 1] = state;
        }
        return path.map((index) => names[index]);
    }

    function smoothBeatLabels(labels, keyName) {
        const diatonic = diatonicChords(keyName);
        const out = labels.slice();
        for (let i = 1; i < out.length - 1; i++) {
            if (out[i] !== out[i - 1] && out[i + 1] === out[i - 1] && !diatonic.has(out[i])) {
                out[i] = out[i - 1];
            }
        }
        return out;
    }

    function segmentsFromBeatLabels(beatFrames, labels, duration) {
        const segments = [];
        if (!beatFrames.length) return segments;
        let current = labels[0];
        let startTime = 0;
        for (let i = 1; i <= labels.length; i++) {
            if (i === labels.length || labels[i] !== current) {
                const endTime = i < labels.length ? beatFrames[i].startTime : duration;
                segments.push({ chord: current, startTime, endTime });
                if (i < labels.length) {
                    current = labels[i];
                    startTime = beatFrames[i].startTime;
                }
            }
        }
        return segments;
    }

    function viterbi(emissions, stayBonus) {
        const T = emissions.length;
        const N = emissions[0].length;
        const dp = Array.from({ length: T }, () => new Float64Array(N).fill(-Infinity));
        const bp = Array.from({ length: T }, () => new Int16Array(N));
        for (let s = 0; s < N; s++) dp[0][s] = emissions[0][s];
        for (let t = 1; t < T; t++) {
            for (let s = 0; s < N; s++) {
                let best = -Infinity;
                let arg = 0;
                for (let p = 0; p < N; p++) {
                    const value = dp[t - 1][p] + (p === s ? stayBonus : 0);
                    if (value > best) {
                        best = value;
                        arg = p;
                    }
                }
                dp[t][s] = best + emissions[t][s];
                bp[t][s] = arg;
            }
        }
        const path = new Array(T);
        let state = 0;
        for (let i = 1; i < N; i++) if (dp[T - 1][i] > dp[T - 1][state]) state = i;
        path[T - 1] = state;
        for (let t = T - 1; t > 0; t--) {
            state = bp[t][state];
            path[t - 1] = state;
        }
        return path;
    }

    function mergeSegments(segments, minDuration) {
        const merged = [];
        for (const segment of segments) {
            const duration = segment.endTime - segment.startTime;
            if (merged.length && (duration < minDuration || merged[merged.length - 1].chord === segment.chord)) {
                merged[merged.length - 1].endTime = segment.endTime;
            } else {
                merged.push({ ...segment });
            }
        }
        const compact = [];
        for (const segment of merged) {
            if (compact.length && compact[compact.length - 1].chord === segment.chord) {
                compact[compact.length - 1].endTime = segment.endTime;
            } else {
                compact.push({ ...segment });
            }
        }
        return compact;
    }

    function correctThirds(segments, frames) {
        return segments.map((segment) => {
            if (segment.chord === "N") return segment;
            const parsed = parseAnalyzerChord(segment.chord);
            if (!parsed) return segment;
            const chroma = averageChroma(frames, segment.startTime, segment.endTime);
            const majorThird = chromaShare(chroma, (parsed.root + 4) % 12);
            const minorThird = chromaShare(chroma, (parsed.root + 3) % 12);
            if (parsed.quality === "" && minorThird > majorThird * 1.08 && minorThird > 0.07) {
                return { ...segment, chord: NOTE_NAMES[parsed.root] + "m" };
            }
            if (parsed.quality === "m" && majorThird > minorThird * 1.12 && majorThird > 0.08) {
                return { ...segment, chord: NOTE_NAMES[parsed.root] };
            }
            return segment;
        });
    }

    function averageChroma(frames, startTime, endTime) {
        const chroma = new Float64Array(12);
        let count = 0;
        for (const frame of frames) {
            if (frame.time < startTime || frame.time > endTime) continue;
            for (let i = 0; i < 12; i++) chroma[i] += frame.chroma[i];
            count++;
        }
        if (!count) return chroma;
        for (let i = 0; i < 12; i++) chroma[i] /= count;
        return chroma;
    }

    function parseAnalyzerChord(name) {
        const match = String(name).match(/^([A-G](?:b|#)?)(m)?$/);
        if (!match) return null;
        const rootName = match[1] === "A#" ? "Bb" : match[1] === "C#" ? "Db" : match[1] === "D#" ? "Eb" : match[1] === "G#" ? "Ab" : match[1];
        const root = NOTE_NAMES.indexOf(rootName);
        if (root < 0) return null;
        return { root, quality: match[2] || "", name: NOTE_NAMES[root] + (match[2] || "") };
    }

    function estimateKey(chromaSum, chordDurations, firstChord) {
        const ranked = [];
        let total = 0;
        let mostCommon = null;
        let mostCommonDur = 0;
        for (const [chord, dur] of Object.entries(chordDurations)) {
            total += dur;
            if (dur > mostCommonDur) {
                mostCommonDur = dur;
                mostCommon = chord;
            }
        }

        for (let root = 0; root < 12; root++) {
            for (const quality of ["", "m"]) {
                const chromaScore = cosine(chromaSum, rotate(quality ? MINOR_PROFILE : MAJOR_PROFILE, root));
                const majorSet = new Set([
                    NOTE_NAMES[root],
                    NOTE_NAMES[(root + 2) % 12] + "m",
                    NOTE_NAMES[(root + 4) % 12] + "m",
                    NOTE_NAMES[(root + 5) % 12],
                    NOTE_NAMES[(root + 7) % 12],
                    NOTE_NAMES[(root + 9) % 12] + "m"
                ]);
                const minorSet = new Set([
                    NOTE_NAMES[root] + "m",
                    NOTE_NAMES[(root + 3) % 12],
                    NOTE_NAMES[(root + 5) % 12] + "m",
                    NOTE_NAMES[(root + 7) % 12] + "m",
                    NOTE_NAMES[(root + 7) % 12],
                    NOTE_NAMES[(root + 8) % 12],
                    NOTE_NAMES[(root + 10) % 12]
                ]);
                const set = quality ? minorSet : majorSet;
                let support = 0;
                let tonic = 0;
                for (const [chord, dur] of Object.entries(chordDurations)) {
                    if (set.has(chord)) support += dur;
                    if (chord === NOTE_NAMES[root] + quality) tonic += dur;
                }
                const hist = total ? support / total : 0;
                const tonicRatio = total ? tonic / total : 0;
                let score = chromaScore * 0.42 + hist * 0.38 + tonicRatio * 0.28;
                const tonicName = NOTE_NAMES[root] + quality;
                if (firstChord && firstChord === tonicName) score += 0.16;
                if (mostCommon && mostCommon === tonicName) score += 0.06;
                ranked.push({ root, quality, score, chromaScore, hist, tonicRatio, tonicName });
            }
        }
        ranked.sort((a, b) => b.score - a.score);
        const best = ranked[0];
        const relative = ranked.find((item) => {
            if (best.quality === "" && item.quality === "m" && item.root === (best.root + 9) % 12) return true;
            if (best.quality === "m" && item.quality === "" && item.root === (best.root + 3) % 12) return true;
            return false;
        });
        if (relative && firstChord) {
            if (firstChord === relative.tonicName && relative.score > best.score - 0.12) return relative;
            if (best.quality === "m" && firstChord === relative.tonicName) return relative;
        }
        return best;
    }

    function spectralFluxOnsets(samples, sampleRate) {
        const fftSize = 1024;
        const hop = 256;
        const window = Float64Array.from({ length: fftSize }, (_, i) => hann(i, fftSize));
        const re = new Float64Array(fftSize);
        const im = new Float64Array(fftSize);
        const flux = [];
        const bassFlux = [];
        const trebleFlux = [];
        let prev = null;
        const binHz = sampleRate / fftSize;
        const bassBin = Math.floor(250 / binHz);
        const trebleBin = Math.floor(420 / binHz);

        for (let start = 0; start + fftSize < samples.length; start += hop) {
            const mag = magnitudeSpectrum(samples.subarray(start, start + fftSize), window, re, im);
            if (prev) {
                let f = 0;
                let b = 0;
                let t = 0;
                for (let i = 1; i < mag.length; i++) {
                    const delta = mag[i] - prev[i];
                    if (delta > 0) {
                        f += delta;
                        if (i <= bassBin) b += delta;
                        if (i >= trebleBin) t += delta;
                    }
                }
                flux.push(f);
                bassFlux.push(b);
                trebleFlux.push(t);
            } else {
                flux.push(0);
                bassFlux.push(0);
                trebleFlux.push(0);
            }
            prev = mag;
        }
        return { flux, bassFlux, trebleFlux, hop, fftSize };
    }

    function adaptivePeaks(env, hop, sampleRate, minIntervalSec, k) {
        const sorted = Array.from(env).sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)] || 0;
        const deviations = sorted.map((value) => Math.abs(value - median)).sort((a, b) => a - b);
        const mad = deviations[Math.floor(deviations.length / 2)] || 1e-6;
        const threshold = median + k * mad;
        const minDist = Math.max(1, Math.round((minIntervalSec * sampleRate) / hop));
        const peaks = [];
        for (let i = 2; i < env.length - 2; i++) {
            if (env[i] > threshold && env[i] >= env[i - 1] && env[i] >= env[i + 1]) {
                if (!peaks.length || i - peaks[peaks.length - 1] >= minDist) peaks.push(i);
                else if (env[i] > env[peaks[peaks.length - 1]]) peaks[peaks.length - 1] = i;
            }
        }
        return peaks;
    }

    function median(values) {
        if (!values.length) return 0;
        const sorted = values.slice().sort((a, b) => a - b);
        return sorted[Math.floor(sorted.length / 2)];
    }

    function clusterOnsets(times, windowSec) {
        const clustered = [];
        times.forEach((time) => {
            if (!clustered.length || time - clustered[clustered.length - 1] > windowSec) clustered.push(time);
        });
        return clustered;
    }

    function estimateTempo(flux, hop, sampleRate, onsetTimes, chordSegments) {
        const n = flux.length;
        const mean = flux.reduce((sum, value) => sum + value, 0) / Math.max(1, n);
        const centered = flux.map((value) => value - mean);
        const minBpm = 46;
        const maxBpm = 190;
        const minLag = Math.max(2, Math.round((60 / maxBpm) * sampleRate / hop));
        const maxLag = Math.round((60 / minBpm) * sampleRate / hop);
        const ac = [];
        for (let lag = minLag; lag <= maxLag; lag++) {
            let sum = 0;
            for (let i = 0; i < n - lag; i++) sum += centered[i] * centered[i + lag];
            ac.push({ lag, bpm: (60 * sampleRate) / (lag * hop), raw: sum });
        }
        ac.sort((a, b) => b.raw - a.raw);

        const ioi = [];
        for (let i = 1; i < onsetTimes.length; i++) ioi.push(onsetTimes[i] - onsetTimes[i - 1]);
        const medianIoi = median(ioi.filter((value) => value > 0.08 && value < 1.4));

        const candidates = new Map();
        function addCandidate(bpm, weight) {
            if (!bpm || bpm < 46 || bpm > 190) return;
            let folded = bpm;
            while (folded > 120) folded /= 2;
            while (folded < 48) folded *= 2;
            const key = Math.round(folded);
            candidates.set(key, (candidates.get(key) || 0) + weight);
        }

        ac.slice(0, 8).forEach((peak, index) => addCandidate(peak.bpm, 1.2 - index * 0.08));
        if (medianIoi) {
            addCandidate(60 / medianIoi, 1.35);
            addCandidate(60 / (medianIoi * 2), 1.2);
            addCandidate(60 / (medianIoi * 4), 0.4);
        }

        const chordChange = median(
            chordSegments
                .filter((segment) => segment.chord !== "N")
                .map((segment) => segment.endTime - segment.startTime)
                .filter((duration) => duration > 0.8 && duration < 12)
        );

        let bestBpm = 80;
        let bestScore = -Infinity;
        for (const [bpm, prior] of candidates.entries()) {
            const beat = 60 / bpm;
            let grid = 0;
            if (onsetTimes.length > 4) {
                let aligned = 0;
                for (const time of onsetTimes) {
                    const eighth = beat / 2;
                    const dist = Math.abs(time / eighth - Math.round(time / eighth)) * eighth;
                    if (dist < 0.06) aligned++;
                }
                grid = aligned / onsetTimes.length;
            }
            let harmony = 0;
            if (chordChange) {
                const bars = chordChange / (beat * 4);
                const nearest = Math.round(bars);
                if (nearest >= 1 && nearest <= 4) harmony = 1 - Math.min(1, Math.abs(bars - nearest));
            }
            let ioiFit = 0;
            if (medianIoi) {
                const asQuarter = Math.abs(medianIoi - beat) / beat;
                const asEighth = Math.abs(medianIoi - beat / 2) / (beat / 2);
                ioiFit = 1 - Math.min(asQuarter, asEighth, 1);
            }
            const balladPrior = bpm >= 50 && bpm <= 108 ? 0.08 : 0;
            const score = prior + grid * 1.2 + harmony * 0.7 + ioiFit * 1.1 + balladPrior;
            if (score > bestScore) {
                bestScore = score;
                bestBpm = bpm;
            }
        }

        if (bestBpm > 108 && medianIoi && medianIoi < 0.32) {
            const half = Math.round(bestBpm / 2);
            if (half >= 50 && half <= 84) bestBpm = half;
        }

        return {
            bpm: bestBpm,
            medianIoi,
            confidence: Math.max(0.25, Math.min(0.9, bestScore / 3))
        };
    }

    function diatonicChords(keyName) {
        const minor = keyName.endsWith("m");
        const root = NOTE_NAMES.indexOf(keyName.replace(/m$/, ""));
        if (root < 0) return new Set();
        if (minor) {
            return new Set([
                NOTE_NAMES[root] + "m",
                NOTE_NAMES[(root + 3) % 12],
                NOTE_NAMES[(root + 5) % 12] + "m",
                NOTE_NAMES[(root + 7) % 12] + "m",
                NOTE_NAMES[(root + 7) % 12],
                NOTE_NAMES[(root + 8) % 12],
                NOTE_NAMES[(root + 10) % 12]
            ]);
        }
        return new Set([
            NOTE_NAMES[root],
            NOTE_NAMES[(root + 2) % 12] + "m",
            NOTE_NAMES[(root + 4) % 12] + "m",
            NOTE_NAMES[(root + 5) % 12],
            NOTE_NAMES[(root + 7) % 12],
            NOTE_NAMES[(root + 9) % 12] + "m"
        ]);
    }

    function preferDiatonicChords(segments, keyName, frames) {
        const diatonic = diatonicChords(keyName);
        const minor = keyName.endsWith("m");
        const root = NOTE_NAMES.indexOf(keyName.replace(/m$/, ""));
        const dominant = NOTE_NAMES[(root + 7) % 12];
        return segments.map((segment) => {
            const parsed = parseAnalyzerChord(segment.chord);
            if (!parsed) return segment;
            const detected = segment.chord;
            const alternate = parsed.quality === "m" ? NOTE_NAMES[parsed.root] : NOTE_NAMES[parsed.root] + "m";
            if (diatonic.has(detected) || !diatonic.has(alternate)) return segment;
            if (NOTE_NAMES[parsed.root] === dominant && parsed.quality === "") return segment;
            const chroma = averageChroma(frames, segment.startTime, segment.endTime);
            const majorThird = chromaShare(chroma, (parsed.root + 4) % 12);
            const minorThird = chromaShare(chroma, (parsed.root + 3) % 12);
            if (Math.max(majorThird, minorThird) < 0.05) return segment;
            if (Math.max(majorThird, minorThird) < 0.05) return segment;
            const diatonicThird = alternate.endsWith("m") ? minorThird : majorThird;
            if (diatonicThird >= 0.035) return { ...segment, chord: alternate };
            if (parsed.quality === "" && majorThird > minorThird + 0.2) return segment;
            if (parsed.quality === "m" && minorThird > majorThird + 0.2) return segment;
            return { ...segment, chord: alternate };
        });
    }

    function classifyFundamentals(samples, sampleRate, onsetTime) {
        const fftSize = 4096;
        const start = Math.max(0, Math.floor(onsetTime * sampleRate) - 512);
        if (start + fftSize >= samples.length) return { count: 0, hasBass: false };
        const window = Float64Array.from({ length: fftSize }, (_, i) => hann(i, fftSize));
        const re = new Float64Array(fftSize);
        const im = new Float64Array(fftSize);
        const mag = magnitudeSpectrum(samples.subarray(start, start + fftSize), window, re, im);
        const peaks = spectralPeaks(mag, sampleRate, fftSize, 75, 700, 10);
        const kept = [];
        for (const peak of peaks) {
            const harmonic = kept.some((item) => {
                const ratio = peak.freq / item.freq;
                return peak.freq > item.freq * 1.5 && Math.abs(ratio - Math.round(ratio)) < 0.04;
            });
            if (!harmonic) kept.push(peak);
            if (kept.length >= 6) break;
        }
        return {
            count: kept.length,
            hasBass: kept.some((peak) => peak.freq < 180)
        };
    }

    function analyzePattern(samples, sampleRate, tempoBpm, onsetTimes) {
        const { bassFlux, trebleFlux, hop } = spectralFluxOnsets(samples, sampleRate);
        const bassPeaks = adaptivePeaks(bassFlux, hop, sampleRate, 0.16, 2.6).map((i) => (i * hop) / sampleRate);
        const treblePeaks = adaptivePeaks(trebleFlux, hop, sampleRate, 0.08, 2.6).map((i) => (i * hop) / sampleRate);

        let few = 0;
        let many = 0;
        let bassHits = 0;
        const sampleOnsets = onsetTimes.slice(0, 80);
        for (const time of sampleOnsets) {
            const info = classifyFundamentals(samples, sampleRate, time);
            if (info.count <= 2) few++;
            if (info.count >= 4) many++;
            if (info.hasBass) bassHits++;
        }
        const n = Math.max(1, sampleOnsets.length);
        const manyRatio = many / n;
        const fewRatio = few / n;
        const bassRate = bassHits / n;
        const bassToTreble = treblePeaks.length ? bassPeaks.length / treblePeaks.length : 1;

        let coinc = 0;
        treblePeaks.forEach((trebleTime) => {
            if (bassPeaks.some((bassTime) => Math.abs(bassTime - trebleTime) <= 0.05)) coinc++;
        });
        const coincRatio = treblePeaks.length ? coinc / treblePeaks.length : 0;

        const strumScore = 0.4 * manyRatio + 0.25 * bassRate + 0.2 * coincRatio + 0.15 * Math.min(1, bassToTreble);
        const beat = 60 / Math.max(tempoBpm, 1);
        const iois = [];
        for (let i = 1; i < onsetTimes.length; i++) iois.push(onsetTimes[i] - onsetTimes[i - 1]);
        const medianIoi = median(iois.filter((value) => value > 0.07 && value < 1.2));
        let subdivision = "unclear";
        if (medianIoi) {
            const pulses = beat / medianIoi;
            if (pulses > 1.55 && pulses < 2.55) subdivision = "eighth notes";
            else if (pulses > 0.72 && pulses < 1.38) subdivision = "quarter notes";
            else if (pulses > 2.7 && pulses < 4.8) subdivision = "sixteenth notes";
            else if (pulses > 1.35 && pulses < 1.7) subdivision = "triplets";
        }

        let bassThenTreble = 0;
        for (const bassTime of bassPeaks) {
            if (treblePeaks.some((trebleTime) => trebleTime > bassTime + 0.04 && trebleTime < bassTime + beat * 0.95)) {
                bassThenTreble++;
            }
        }
        const bassThenTrebleRatio = bassPeaks.length ? bassThenTreble / bassPeaks.length : 0;

        let style = "mixed or unclear";
        let styleConfidence = "low";
        if (bassThenTrebleRatio >= 0.68 && manyRatio < 0.92) {
            style = "fingerpicked";
            styleConfidence = bassThenTrebleRatio >= 0.8 ? "medium" : "low";
        } else if (strumScore >= 0.72 && manyRatio >= 0.7 && bassThenTrebleRatio < 0.6) {
            style = "strummed";
            styleConfidence = strumScore > 0.82 ? "medium" : "low";
        } else if (strumScore <= 0.62 || (fewRatio >= 0.2 && bassToTreble < 0.85)) {
            style = "fingerpicked";
            styleConfidence = fewRatio >= 0.25 || bassToTreble < 0.75 ? "medium" : "low";
        }

        const suggestion = suggestPracticePattern(style, subdivision, bassThenTrebleRatio);

        return {
            style,
            styleConfidence,
            strumScore,
            subdivision,
            medianIoi,
            onsetCount: onsetTimes.length,
            bassOnsetCount: bassPeaks.length,
            trebleOnsetCount: treblePeaks.length,
            bassThenTrebleRatio,
            bassRate,
            manyRatio,
            suggestion
        };
    }

    function suggestPracticePattern(style, subdivision, bassThenTrebleRatio) {
        if (style === "strummed" || (style === "mixed or unclear" && (subdivision === "quarter notes" || subdivision === "eighth notes") && bassThenTrebleRatio < 0.55)) {
            if (subdivision === "eighth notes") {
                return {
                    notation: "D  D U  U D U",
                    summary: "Suggested 8th-note strum based on the estimated rhythm, not a transcription of the recording."
                };
            }
            return {
                notation: "D  D  D  D",
                summary: "Suggested quarter-note downstrokes based on the estimated pulse, not a transcription of the recording."
            };
        }

        if (subdivision === "eighth notes" && bassThenTrebleRatio >= 0.45) {
            return {
                notation: "T-3-2-3-1-3-2-3",
                summary: "Suggested Travis-style eighth-note practice pattern. The audio supports alternating bass and treble motion; the exact fingers were not transcribed."
            };
        }
        if (subdivision === "eighth notes") {
            return {
                notation: "T-1-2-3-T-1-2-3",
                summary: "Suggested eighth-note fingerpicking pattern based on the estimated subdivision, not a transcription of the recording."
            };
        }
        if (subdivision === "quarter notes") {
            return {
                notation: "T-3-2-1",
                summary: "Suggested quarter-note arpeggio based on the estimated pulse, not a transcription of the recording."
            };
        }
        return {
            notation: "T-3-2-3-1-3-2-3",
            summary: "Suggested practice pattern for a slow guitar accompaniment. Treat this as a starting exercise, not as detected fingering."
        };
    }

    function suggestCapo(soundingKey, uniqueChords) {
        const soundingRoot = NOTE_NAMES.indexOf(soundingKey.replace(/m$/, ""));
        const options = [];
        for (let capo = 0; capo <= 7; capo++) {
            const playChords = uniqueChords.map((chord) => transposeAnalyzerChord(chord, -capo));
            let score = 0;
            playChords.forEach((chord) => {
                if (EASY_SHAPES.has(chord)) score += 3;
                else if (MEDIUM_SHAPES.has(chord)) score += 1;
                else score -= 2;
            });
            const playKeyRoot = (soundingRoot - capo + 12) % 12;
            const playKey = NOTE_NAMES[playKeyRoot] + (soundingKey.endsWith("m") ? "m" : "");
            if (["C", "G", "D", "A", "E", "Am", "Em", "Dm"].includes(playKey)) score += 4;
            if (playKey === "C" || playKey === "G" || playKey === "Am" || playKey === "Em") score += 1.5;
            score -= capo * 0.08;
            options.push({ capo, playKey, playChords, score });
        }
        const open = options.find((option) => option.capo === 0);
        const hardOpen = open.playChords.filter((chord) => !EASY_SHAPES.has(chord) && !MEDIUM_SHAPES.has(chord)).length;
        options.sort((a, b) => b.score - a.score);
        let best = options[0];
        if (hardOpen === 0 && open) best = open;
        else if (hardOpen <= 1 && open && options[0].score < open.score + 2.5) best = open;
        return { best, options };
    }

    function transposeAnalyzerChord(chordName, semitones) {
        const parsed = parseAnalyzerChord(chordName);
        if (!parsed) return chordName;
        return NOTE_NAMES[(parsed.root + semitones + 120) % 12] + parsed.quality;
    }

    function uniqueSoundingChords(segments) {
        const seen = [];
        segments.forEach((segment) => {
            if (segment.chord !== "N" && !seen.includes(segment.chord)) seen.push(segment.chord);
        });
        return seen;
    }

    function buildChartText(result, capo) {
        const keyName = result.key;
        const lines = [
            `{key: ${keyName}}`,
            `{capo: ${capo}}`,
            "",
            "[Detected progression]"
        ];
        const sounding = result.chords.filter((segment) => segment.chord !== "N");
        const beat = 60 / Math.max(result.tempo.bpm, 1);
        const bar = beat * 4;
        if (result.tempo.bpm && sounding.length) {
            let cursor = sounding[0].startTime;
            const end = sounding[sounding.length - 1].endTime;
            while (cursor < end - 0.05) {
                const barChords = [];
                sounding.forEach((segment) => {
                    if (segment.endTime > cursor + 0.05 && segment.startTime < cursor + bar - 0.05) {
                        if (!barChords.includes(segment.chord)) barChords.push(segment.chord);
                    }
                });
                if (barChords.length) lines.push(barChords.join("  "));
                cursor += bar;
            }
        } else {
            sounding.forEach((segment) => {
                lines.push(`${formatTimestamp(segment.startTime)}  ${segment.chord}`);
            });
        }
        return lines.join("\n");
    }

    function formatTimestamp(seconds) {
        const safe = Math.max(0, seconds || 0);
        const mins = Math.floor(safe / 60);
        const secs = Math.floor(safe % 60);
        return `${mins}:${String(secs).padStart(2, "0")}`;
    }

    function fileExtension(name) {
        const match = String(name || "").toLowerCase().match(/\.([a-z0-9]+)$/);
        return match ? match[1] : "";
    }

    function classifyFile(file) {
        const ext = fileExtension(file.name);
        const type = (file.type || "").toLowerCase();
        const isVideoType = type.startsWith("video/");
        const isAudioType = type.startsWith("audio/");
        const isVideo = isVideoType || (!isAudioType && VIDEO_EXTENSIONS.includes(ext));
        const isAudio = isAudioType || AUDIO_EXTENSIONS.includes(ext) || (!isVideo && ext === "webm");
        return { ext, isVideo, isAudio: isAudio || isVideo, supported: isVideo || isAudio || VIDEO_EXTENSIONS.includes(ext) };
    }

    function validateFile(file) {
        if (!file) return "Choose an audio or video file first.";
        const info = classifyFile(file);
        if (!info.supported) {
            return "Unsupported file type. Use MP3, WAV, OGG, FLAC, M4A, AAC, MP4, MOV, or WebM.";
        }
        const maxBytes = info.isVideo ? LIMITS.maxVideoBytes : LIMITS.maxAudioBytes;
        if (file.size > maxBytes) {
            const limitMb = Math.round(maxBytes / (1024 * 1024));
            return `${info.isVideo ? "Video" : "Audio"} files must be ${limitMb} MB or smaller.`;
        }
        return null;
    }

    async function analyzeMonoSamples(samples, sampleRate, onProgress) {
        const report = (value, label) => {
            if (typeof onProgress === "function") onProgress(value, label);
        };
        report(0.04, "Resampling audio");
        const targetRate = 22050;
        const audio = resampleLinear(samples, sampleRate, targetRate);
        const duration = audio.length / targetRate;
        if (duration < LIMITS.minDurationSec) {
            throw new Error("This file is shorter than 5 seconds, so there is not enough audio to analyze.");
        }
        if (duration > LIMITS.maxDurationSec) {
            throw new Error("This file is longer than 10 minutes. Trim it and try again.");
        }

        report(0.08, "Estimating tuning");
        await yieldToUi();
        const tuningCents = estimateTuningCents(audio, targetRate);

        const fftSize = 8192;
        const hop = 2048;
        const window = Float64Array.from({ length: fftSize }, (_, i) => hann(i, fftSize));
        const re = new Float64Array(fftSize);
        const im = new Float64Array(fftSize);
        const frames = [];
        const chromaSum = new Float64Array(12);
        const totalFrames = Math.max(1, Math.floor((audio.length - fftSize) / hop));

        for (let start = 0, frameIndex = 0; start + fftSize < audio.length; start += hop, frameIndex++) {
            const frame = audio.subarray(start, start + fftSize);
            let rms = 0;
            for (let i = 0; i < frame.length; i++) rms += frame[i] * frame[i];
            rms = Math.sqrt(rms / frame.length);
            const mag = magnitudeSpectrum(frame, window, re, im);
            const peaks = spectralPeaks(mag, targetRate, fftSize, 70, 1800, 18);
            const { chroma, bass } = chromaFromPeaks(peaks, tuningCents);
            for (let i = 0; i < 12; i++) chromaSum[i] += chroma[i];
            frames.push({
                time: (start + fftSize / 2) / targetRate,
                rms,
                chroma,
                bass
            });
            if (frameIndex % 20 === 0) {
                report(0.1 + 0.55 * (frameIndex / totalFrames), "Listening for chords");
                await yieldToUi();
            }
        }

        if (!frames.length) throw new Error("Could not analyze this audio.");

        report(0.66, "Estimating beats");
        await yieldToUi();
        const fluxInfo = spectralFluxOnsets(audio, targetRate);
        const onsetIdx = adaptivePeaks(fluxInfo.flux, fluxInfo.hop, targetRate, 0.11, 3.1);
        const rawOnsetTimes = onsetIdx.map((index) => (index * fluxInfo.hop) / targetRate);
        const onsetTimes = clusterOnsets(rawOnsetTimes, 0.08);
        const bassOnsetTimes = adaptivePeaks(fluxInfo.bassFlux, fluxInfo.hop, targetRate, 0.16, 2.6)
            .map((index) => (index * fluxInfo.hop) / targetRate);

        const smoothRadius = 2;
        const smoothed = frames.map((frame, idx) => {
            const chroma = new Float64Array(12);
            const bass = new Float64Array(12);
            for (let j = Math.max(0, idx - smoothRadius); j <= Math.min(frames.length - 1, idx + smoothRadius); j++) {
                for (let i = 0; i < 12; i++) {
                    chroma[i] += frames[j].chroma[i];
                    bass[i] += frames[j].bass[i];
                }
            }
            return { ...frame, chroma, bass };
        });

        const roughEmissions = smoothed.map((frame) => {
            const scores = TEMPLATES.map((template) => scoreChord(frame.chroma, frame.bass, template));
            const max = Math.max(...scores);
            const noChord = frame.rms < 0.008 || max < 0.7 ? 1.4 : 0.2;
            return scores.concat([noChord]);
        });
        const roughPath = viterbi(roughEmissions, 1.55);
        const roughLabels = roughPath.map((index) => (index === TEMPLATES.length ? "N" : TEMPLATES[index].name));
        const hopSec = hop / targetRate;
        const roughSegments = [];
        let roughCurrent = roughLabels[0];
        let roughStart = Math.max(0, frames[0].time - hopSec);
        for (let i = 1; i <= roughLabels.length; i++) {
            if (i === roughLabels.length || roughLabels[i] !== roughCurrent) {
                roughSegments.push({
                    chord: roughCurrent,
                    startTime: roughStart,
                    endTime: i < roughLabels.length ? frames[i].time : duration
                });
                if (i < roughLabels.length) {
                    roughCurrent = roughLabels[i];
                    roughStart = frames[i].time;
                }
            }
        }
        const roughChords = mergeSegments(roughSegments, 0.7);
        const roughDurations = {};
        roughChords.forEach((segment) => {
            if (segment.chord === "N") return;
            roughDurations[segment.chord] = (roughDurations[segment.chord] || 0) + (segment.endTime - segment.startTime);
        });
        const roughFirst = (roughChords.find((segment) => segment.chord !== "N") || {}).chord || null;
        let keyInfo = estimateKey(chromaSum, roughDurations, roughFirst);
        let key = NOTE_NAMES[keyInfo.root] + keyInfo.quality;

        const tempo = estimateTempo(fluxInfo.flux, fluxInfo.hop, targetRate, onsetTimes, roughChords);
        const beatTimes = snapBeatsToOnsets(
            buildRegularBeatGrid(fluxInfo.flux, fluxInfo.hop / targetRate, tempo.bpm, duration),
            onsetTimes,
            0.07
        );
        const downbeatPhase = estimateDownbeatPhase(beatTimes, bassOnsetTimes);
        const rawBeatFrames = aggregateBeatFrames(smoothed, beatTimes, duration);
        const beatFrames = rawBeatFrames.map((frame, index) => {
            const chroma = new Float64Array(12);
            const bass = new Float64Array(12);
            let rms = 0;
            let count = 0;
            for (let j = Math.max(0, index - 1); j <= Math.min(rawBeatFrames.length - 1, index + 1); j++) {
                const weight = j === index ? 0.84 : 0.08;
                for (let p = 0; p < 12; p++) {
                    chroma[p] += rawBeatFrames[j].chroma[p] * weight;
                    bass[p] += rawBeatFrames[j].bass[p] * weight;
                }
                rms += rawBeatFrames[j].rms * weight;
                count += weight;
            }
            return { ...frame, chroma, bass, rms: rms / count };
        });

        report(0.78, "Choosing chords on the beat");
        await yieldToUi();

        let chords;
        if (beatFrames.length >= 4) {
            const decodeOnce = (keyName) => {
                const emissions = beatFrames.map((frame) => keyAwareEmission(frame, keyName));
                const labels = keyAwareViterbi(emissions, keyName, downbeatPhase);
                // If a beat clearly supports a different chord, allow a one-beat change.
                for (let i = 0; i < labels.length; i++) {
                    let best = 0;
                    for (let s = 1; s < emissions[i].length - 1; s++) {
                        if (emissions[i][s] > emissions[i][best]) best = s;
                    }
                    const current = TEMPLATES.findIndex((template) => template.name === labels[i]);
                    if (current >= 0 && emissions[i][best] > emissions[i][current] + 0.05) {
                        labels[i] = TEMPLATES[best].name;
                    }
                }
                for (let i = 1; i < labels.length - 1; i++) {
                    if (labels[i] !== labels[i - 1] && labels[i + 1] === labels[i - 1]) {
                        const mid = TEMPLATES.findIndex((template) => template.name === labels[i]);
                        const side = TEMPLATES.findIndex((template) => template.name === labels[i - 1]);
                        if (mid >= 0 && side >= 0 && emissions[i][mid] < emissions[i][side] + 0.12) {
                            labels[i] = labels[i - 1];
                        }
                    }
                }
                const smoothedLabels = smoothBeatLabels(labels, keyName);
                return mergeSegments(segmentsFromBeatLabels(beatFrames, smoothedLabels, duration), 0.2);
            };
            chords = decodeOnce(key);
            const durations = {};
            chords.forEach((segment) => {
                if (segment.chord === "N") return;
                durations[segment.chord] = (durations[segment.chord] || 0) + (segment.endTime - segment.startTime);
            });
            const firstChord = (chords.find((segment) => segment.chord !== "N") || {}).chord || null;
            keyInfo = estimateKey(chromaSum, durations, firstChord);
            key = NOTE_NAMES[keyInfo.root] + keyInfo.quality;
            chords = mergeSegments(decodeOnce(key), 0.5);
            chords = mergeSegments(correctThirds(chords, smoothed), 0.2);
            chords = mergeSegments(preferDiatonicChords(chords, key, smoothed), 0.2);
        } else {
            chords = mergeSegments(roughChords, 0.85);
            chords = mergeSegments(correctThirds(chords, smoothed), 0.7);
            chords = mergeSegments(preferDiatonicChords(chords, key, smoothed), 0.7);
        }

        report(0.88, "Estimating playing pattern");
        await yieldToUi();
        const pattern = analyzePattern(audio, targetRate, tempo.bpm, onsetTimes);
        const uniqueChords = uniqueSoundingChords(chords);
        const capo = suggestCapo(key, uniqueChords);

        report(1, "Done");
        return {
            duration,
            tuningCents,
            key,
            keyQuality: keyInfo.quality,
            keyRoot: NOTE_NAMES[keyInfo.root],
            tempo,
            beats: beatTimes,
            downbeatPhase,
            chords,
            uniqueChords,
            capo,
            pattern
        };
    }

    function yieldToUi() {
        return new Promise((resolve) => setTimeout(resolve, 0));
    }

    const api = {
        LIMITS,
        NOTE_NAMES,
        classifyFile,
        validateFile,
        mixToMono,
        analyzeMonoSamples,
        suggestCapo,
        transposeAnalyzerChord,
        buildChartText,
        formatTimestamp,
        parseAnalyzerChord
    };

    root.SongAnalysis = api;
    if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
