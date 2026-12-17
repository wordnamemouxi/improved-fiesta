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

    function percentile(values, p) {
        const ordered = [...values].sort((a, b) => a - b);
        const idx = Math.max(0, Math.min(ordered.length - 1, Math.floor((ordered.length - 1) * p)));
        return ordered[idx];
    }

    function analyze(samples, duration) {
        if (!Number.isFinite(duration) || duration < 0.25 || duration > maximumDuration) return null;
        const levels = rmsFrames(samples);
        if (!levels.length) return null;
        const reference = percentile(levels, 0.90);
        if (!(reference > 0.001)) return null;
        const threshold = Math.max(0.001, reference * 0.12);
        const first = levels.findIndex(level => level >= threshold);
        const last = levels.findLastIndex(level => level >= threshold);
        if (first < 0 || last - first < 8) return null;

        const seconds = frames => Math.round(frames * frameSize / sampleRate * 10) / 10;
        const cues = {};

        // 1. 整体音量（日常维度）
        if (reference < 0.035) cues.loudness = 'soft';
        else if (reference > 0.16) cues.loudness = 'loud';
        else cues.loudness = 'normal';

        // 2. 开头停顿与中间停顿
        if (first >= minimumPauseFrames) cues.lead = seconds(first);
        let quietFrames = 0;
        let totalQuietFrames = 0;
        let longestPause = 0;
        let pauses = 0;
        for (let frame = first; frame <= last; frame++) {
            if (levels[frame] < threshold) {
                quietFrames++;
                totalQuietFrames++;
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

        // 3. 语速与节奏感（基于活跃帧内的能量波峰密度 + 停顿占比）
        const activeFrames = last - first + 1;
        const activeSec = activeFrames * frameSize / sampleRate;
        const silentRatio = totalQuietFrames / activeFrames;
        const peakFloor = Math.max(threshold * 1.4, reference * 0.25);
        let peaks = 0;
        let lastPeakFrame = -10;
        for (let frame = first + 2; frame < last - 1; frame++) {
            if (frame - lastPeakFrame < 5) continue; // 至少间隔 125ms
            const cur = levels[frame];
            const prev = levels[frame - 1];
            const next = levels[frame + 1];
            const base = Math.min(levels[frame - 2], levels[frame + 2]);
            if (cur >= peakFloor && cur > prev && cur >= next && cur > base * 1.08) {
                peaks++;
                lastPeakFrame = frame;
            }
        }
        if (activeSec >= 0.6) {
            const burstRate = peaks / activeSec;
            if (silentRatio > 0.35 || (peaks > 0 && burstRate < 2.0)) cues.pace = 'slow';
            else if (burstRate > 3.8 && silentRatio < 0.15) cues.pace = 'fast';
            else cues.pace = 'steady';
        }

        // 4. 全句语调起伏度（日常维度）
        const allPitches = [];
        for (let frame = first; frame <= last; frame += 3) {
            if (levels[frame] < threshold) continue;
            const value = pitchAt(samples, frame * frameSize + frameSize / 2);
            if (value !== null) allPitches.push(value);
        }
        if (allPitches.length >= 5) {
            const medPitch = median(allPitches);
            const spread = (percentile(allPitches, 0.85) - percentile(allPitches, 0.15)) / medPitch;
            if (spread < 0.12) cues.expressiveness = 'flat';
            else if (spread > 0.28) cues.expressiveness = 'expressive';
            else cues.expressiveness = 'natural';
        }

        // 5. 句首与句尾的音量/音调走势（适度放宽阈值，贴近日常说话）
        const edgeFrames = Math.min(32, Math.floor(activeFrames / 3));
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
        if (opening.energy.length >= 4 && ending.energy.length >= 4) {
            const ratio = median(ending.energy) / median(opening.energy);
            if (ratio < 0.68) cues.energy = 'down';
            if (ratio > 1.45) cues.energy = 'up';
        }
        if (opening.pitch.length >= 3 && ending.pitch.length >= 3) {
            const ratio = median(ending.pitch) / median(opening.pitch);
            if (ratio > 0.5 && ratio < 0.90) cues.pitch = 'down';
            if (ratio < 2 && ratio > 1.12) cues.pitch = 'up';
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

    function collectDetails(cues) {
        if (!cues || typeof cues !== 'object') return [];
        const seconds = value => typeof value === 'number' && Number.isFinite(value)
            && value >= 0.3 && value <= maximumDuration;
        const details = [];
        if (cues.loudness === 'soft') details.push('声音偏轻柔');
        else if (cues.loudness === 'loud') details.push('声音偏响亮');
        else if (cues.loudness === 'normal') details.push('音量适中');

        if (cues.pace === 'slow') details.push('语速偏慢');
        else if (cues.pace === 'fast') details.push('语速偏快');
        else if (cues.pace === 'steady') details.push('节奏平稳');

        if (cues.expressiveness === 'expressive') details.push('语调起伏明显');
        else if (cues.expressiveness === 'flat') details.push('语调较平缓');

        if (seconds(cues.lead)) details.push(`开头停顿约 ${cues.lead} 秒`);
        if (Number.isInteger(cues.pauses) && cues.pauses > 0 && cues.pauses <= 400 && seconds(cues.longestPause)) {
            details.push(`中间约 ${cues.pauses} 处停顿（最长 ${cues.longestPause} 秒）`);
        }
        if (cues.energy === 'down') details.push('结尾渐轻');
        if (cues.energy === 'up') details.push('结尾加重');
        if (cues.pitch === 'down') details.push('尾音下沉');
        if (cues.pitch === 'up') details.push('尾音上扬');
        return details;
    }

    function describe(cues) {
        const details = collectDetails(cues);
        return details.length ? `\n（语音语气线索：${details.join('，')}。请结合说话内容自然体察用户当下的语气与状态。）` : '';
    }

    function formatDebugLabel(cues) {
        const details = collectDetails(cues);
        return details.length ? `[语气调试] ${details.join(' · ')}` : '[语气调试] 本条未提取到语气线索';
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

    window.MouxiVoiceProsody = { fromRecording, addToContext, describe, formatDebugLabel };
})();
