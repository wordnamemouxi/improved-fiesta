/* Local acoustic cues for recorded voice messages. */
(() => {
    'use strict';

    const sampleRate = 8000;
    const frameSize = 200; // 25 ms energy windows
    const minimumPauseFrames = 12;
    const maximumDuration = 120;

    function rmsFrames(samples) {
        const levels = [];
        for (let offset = 0; offset + frameSize <= samples.length; offset += frameSize) {
            let sum = 0;
            for (let index = offset; index < offset + frameSize; index++) sum += samples[index] ** 2;
            levels.push(Math.sqrt(sum / frameSize));
        }
        return levels;
    }

    function pitchAt(samples, center) {
        const length = 240;
        const shortestLag = Math.floor(sampleRate / 500);
        const longestLag = Math.floor(sampleRate / 65);
        const start = center - Math.floor((length + longestLag) / 2);
        if (start < 0 || start + length + longestLag > samples.length) return null;

        // Normalized difference, with the first sufficiently periodic valley
        // preferred over multiples of the pitch period.
        const scores = [1];
        let cumulative = 0;
        for (let lag = 1; lag <= longestLag; lag++) {
            let difference = 0;
            for (let i = start; i < start + length; i++) {
                difference += (samples[i] - samples[i + lag]) ** 2;
            }
            cumulative += difference;
            scores.push(cumulative ? difference * lag / cumulative : 1);
        }
        for (let lag = shortestLag; lag < longestLag; lag++) {
            if (scores[lag] < 0.16 && scores[lag] <= scores[lag + 1]) return sampleRate / lag;
        }
        return null;
    }

    function median(values) {
        const ordered = [...values].sort((a, b) => a - b);
        const middle = Math.floor(ordered.length / 2);
        return ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2;
    }

    function analyze(samples, duration) {
        if (!Number.isFinite(duration) || duration < 0.25 || duration > maximumDuration) return null;
        const levels = rmsFrames(samples);
        const sorted = [...levels].sort((a, b) => a - b);
        const reference = sorted[Math.floor((sorted.length - 1) * 0.90)];
        if (!(reference > 0.001)) return null;
        const threshold = Math.max(0.001, reference * 0.12);
        const first = levels.findIndex(level => level >= threshold);
        const last = levels.findLastIndex(level => level >= threshold);
        if (last - first < 8) return null;

        const seconds = frames => Math.round(frames * frameSize / sampleRate * 10) / 10;
        const cues = {};
        if (first >= minimumPauseFrames) cues.lead = seconds(first);
        let quietFrames = 0;
        let longestPause = 0;
        let pauses = 0;
        for (let frame = first; frame <= last; frame++) {
            if (levels[frame] < threshold) {
                quietFrames++;
            } else {
                if (quietFrames >= minimumPauseFrames) {
                    longestPause = Math.max(longestPause, quietFrames);
                    pauses++;
                }
                quietFrames = 0;
            }
        }
        if (pauses) {
            cues.pauses = pauses;
            cues.longestPause = seconds(longestPause);
        }

        const edgeFrames = Math.min(32, Math.floor((last - first + 1) / 3));
        const edges = [first, last - edgeFrames + 1].map(start => {
            const energy = [];
            const pitch = [];
            for (let frame = start; frame < start + edgeFrames; frame++) {
                if (levels[frame] < threshold) continue;
                energy.push(levels[frame]);
                if ((frame - start) % 2 === 0) {
                    const value = pitchAt(samples, frame * frameSize + frameSize / 2);
                    if (value !== null) pitch.push(value);
                }
            }
            return { energy, pitch };
        });
        const [opening, ending] = edges;
        if (opening.energy.length >= 5 && ending.energy.length >= 5) {
            const ratio = median(ending.energy) / median(opening.energy);
            if (ratio < 0.55) cues.energy = 'down';
            if (ratio > 1.8) cues.energy = 'up';
        }
        if (opening.pitch.length >= 4 && ending.pitch.length >= 4) {
            const ratio = median(ending.pitch) / median(opening.pitch);
            if (ratio > 0.5 && ratio < 0.85) cues.pitch = 'down';
            if (ratio < 2 && ratio > 1.18) cues.pitch = 'up';
        }
        return Object.keys(cues).length ? cues : null;
    }

    async function fromRecording(audio) {
        const Decoder = window.OfflineAudioContext || window.webkitOfflineAudioContext;
        if (!Decoder || !audio?.size || audio.size > 12 * 1024 * 1024) return null;
        let timeout;
        try {
            const decoder = new Decoder(1, 1, sampleRate);
            // The timeout only gates optional cues. The Whisper request keeps running.
            const decoded = await Promise.race([
                audio.arrayBuffer().then(bytes => decoder.decodeAudioData(bytes)),
                new Promise(resolve => { timeout = setTimeout(() => resolve(null), 1500); })
            ]);
            return decoded ? analyze(decoded.getChannelData(0), decoded.duration) : null;
        } catch {
            return null;
        } finally {
            clearTimeout(timeout);
        }
    }

    function describe(cues) {
        const seconds = value => typeof value === 'number' && Number.isFinite(value)
            && value >= 0.3 && value <= maximumDuration;
        const details = [];
        if (seconds(cues.lead)) details.push(`开头低音量约 ${cues.lead} 秒`);
        if (Number.isInteger(cues.pauses) && cues.pauses > 0 && cues.pauses <= 400 && seconds(cues.longestPause)) {
            details.push(`中间约 ${cues.pauses} 处停顿，最长约 ${cues.longestPause} 秒`);
        }
        if (cues.energy === 'down') details.push('结尾比开头轻');
        if (cues.energy === 'up') details.push('结尾比开头响');
        if (cues.pitch === 'down') details.push('结尾音调比开头低');
        if (cues.pitch === 'up') details.push('结尾音调比开头高');
        return details.length ? `\n（录音韵律估计：${details.join('，')}。仅作参考，不能单凭这些线索判定情绪。）` : '';
    }

    function addToContext(message) {
        if (message.role !== 'user' || message.isWithdrawn || !message.voiceProsody
            || typeof message.content !== 'string' || !/^\[[^\]\r\n]*的语音[：:]/.test(message.content)) return message;
        const note = describe(message.voiceProsody);
        if (!note) return message;
        return {
            ...message,
            content: message.content + note,
            parts: Array.isArray(message.parts) && message.parts.length
                ? [...message.parts, { type: 'text', text: note }] : message.parts
        };
    }

    window.MouxiVoiceProsody = { fromRecording, addToContext };
})();
