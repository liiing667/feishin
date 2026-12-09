import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
    findFlacSync,
    parseFlacHeader,
    WavTrackReader,
} from '../src/renderer/features/player/gapless/gapless-format.ts';

const checks = [];

function makeWav({ rate, seconds, frequency = 440, silenceStart, silenceEnd }) {
    const frames = Math.round(rate * seconds);
    const dataBytes = frames * 2 * 2;
    const buffer = Buffer.alloc(44 + dataBytes);

    buffer.write('RIFF', 0, 'ascii');
    buffer.writeUInt32LE(36 + dataBytes, 4);
    buffer.write('WAVE', 8, 'ascii');
    buffer.write('fmt ', 12, 'ascii');
    buffer.writeUInt32LE(16, 16);
    buffer.writeUInt16LE(1, 20);
    buffer.writeUInt16LE(2, 22);
    buffer.writeUInt32LE(rate, 24);
    buffer.writeUInt32LE(rate * 4, 28);
    buffer.writeUInt16LE(4, 32);
    buffer.writeUInt16LE(16, 34);
    buffer.write('data', 36, 'ascii');
    buffer.writeUInt32LE(dataBytes, 40);

    for (let frame = 0; frame < frames; frame++) {
        const time = frame / rate;
        const silent =
            silenceStart !== undefined &&
            silenceEnd !== undefined &&
            time >= silenceStart &&
            time < silenceEnd;
        const sample = silent
            ? 0
            : Math.round(Math.sin((2 * Math.PI * frequency * frame) / rate) * 0.2 * 32767);
        buffer.writeInt16LE(sample, 44 + frame * 4);
        buffer.writeInt16LE(sample, 44 + frame * 4 + 2);
    }

    return buffer;
}

function expectedSample(rate, frame, frequency) {
    return Math.round(Math.sin((2 * Math.PI * frequency * frame) / rate) * 0.2 * 32767) / 32768;
}

async function readAllPcm(reader) {
    const planes = [];
    let frameOffset = 0;
    for (;;) {
        const block = await reader.readBlock();
        if (!block) {
            break;
        }
        assert.equal(block.frameOffset, frameOffset, 'block offsets are contiguous');
        assert.equal(block.channels, 2);
        for (let channel = 0; channel < 2; channel++) {
            assert.equal(block.planes[channel].length, block.frames);
            if (!planes[channel]) {
                planes[channel] = new Float32Array(reader.durationFrames);
            }
            planes[channel].set(block.planes[channel], block.frameOffset);
        }
        frameOffset += block.frames;
    }
    assert.equal(frameOffset, reader.durationFrames, 'every source frame is read exactly once');
    return planes;
}

async function verifyWav(rate, seconds, label) {
    const wav = makeWav({
        rate,
        seconds,
        frequency: rate === 44100 ? 440 : 660,
        silenceStart: seconds * 0.4,
        silenceEnd: seconds * 0.6,
    });

    const fetchImpl = async (url, init = {}) => {
        const range = init.headers?.Range;
        if (range) {
            const start = Number(range.split('=')[1].split('-')[0]);
            return new Response(wav.subarray(start), {
                status: 206,
                headers: {
                    'content-range': `bytes ${start}-${wav.length - 1}/${wav.length}`,
                    'content-type': 'audio/wav',
                },
            });
        }
        return new Response(wav, {
            status: 200,
            headers: { 'content-type': 'audio/wav', 'content-length': String(wav.length) },
        });
    };

    const reader = new WavTrackReader(
        { key: label, url: `https://example.test/${label}.wav`, container: 'wav', sampleRate: rate, channels: 2, durationSec: seconds },
        fetchImpl,
    );
    await reader.open();
    assert.equal(reader.sampleRate, rate);
    assert.equal(reader.channels, 2);
    assert.equal(reader.durationFrames, Math.round(rate * seconds));

    const [left, right] = await readAllPcm(reader);
    const frequency = rate === 44100 ? 440 : 660;
    const isSilentFrame = (frame) => {
        const time = frame / rate;
        return time >= seconds * 0.4 && time < seconds * 0.6;
    };
    for (let frame = 0; frame < reader.durationFrames; frame++) {
        const expected = isSilentFrame(frame) ? 0 : expectedSample(rate, frame, frequency);
        assert.ok(Math.abs(left[frame] - expected) < 1e-7, `left sample ${frame} exact`);
        assert.ok(Math.abs(right[frame] - expected) < 1e-7, `right sample ${frame} exact`);
    }

    const silenceStartFrame = Math.round(rate * seconds * 0.4);
    const silenceEndFrame = Math.round(rate * seconds * 0.6);
    for (let frame = silenceStartFrame; frame < silenceEndFrame; frame++) {
        assert.equal(left[frame], 0, 'source silence is preserved');
        assert.equal(right[frame], 0, 'source silence is preserved');
    }
    assert.notEqual(left[1], 0, 'first track has no inserted leading silence');
    checks.push(`wav-${rate}-exact-pcm-and-silence`);

    const seekFrame = Math.floor(rate * seconds * 0.7);
    const actualStart = await reader.seekFrame(seekFrame);
    assert.equal(actualStart, seekFrame);
    const block = await reader.readBlock();
    assert.ok(block, 'seek returns a block');
    assert.equal(block.frameOffset, seekFrame);
    assert.ok(
        Math.abs(block.planes[0][0] - expectedSample(rate, seekFrame, frequency)) < 1e-7,
        'range seek lands on the requested PCM frame',
    );
    reader.cancel();
    checks.push(`wav-${rate}-range-seek`);
}

await verifyWav(44100, 0.12, 'a');
await verifyWav(48000, 0.18, 'b');

// Optional real-FLAC framing check. The core transport does not require ffmpeg at runtime.
const ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg';
const tempDir = mkdtempSync(path.join(tmpdir(), 'gapless-flac-'));
const flacPath = path.join(tempDir, 'sample.flac');
try {
    execFileSync(
        ffmpegPath,
        [
            '-hide_banner',
            '-loglevel',
            'error',
            '-f',
            'lavfi',
            '-i',
            'sine=frequency=440:sample_rate=44100:duration=1',
            '-ac',
            '2',
            '-y',
            flacPath,
        ],
        { stdio: 'pipe' },
    );
    const flac = readFileSync(flacPath);
    const sync = findFlacSync(flac, 0);
    assert.ok(sync >= 0, 'FLAC frame sync found');
    const header = parseFlacHeader(flac.subarray(sync), 44100);
    assert.ok(header, 'FLAC frame header and CRC validate');
    assert.equal(header.sampleRate, 44100);
    assert.equal(header.channels, 2);
    assert.ok(header.blockSamples > 0);
    checks.push('flac-frame-header');
} catch (error) {
    console.warn(`FLAC framing check skipped (${ffmpegPath} unavailable): ${String(error.message ?? error)}`);
} finally {
    rmSync(tempDir, { recursive: true, force: true });
}

console.log(
    JSON.stringify(
        {
            ok: true,
            checks,
            note: 'Run the bundled engine race/timing entry with esbuild for scheduler assertions.',
        },
        null,
        2,
    ),
);
