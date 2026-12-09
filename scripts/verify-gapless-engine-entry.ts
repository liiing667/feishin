import assert from 'node:assert/strict';

import { GaplessEngine, GaplessEngineCallbacks } from '../src/renderer/features/player/gapless/gapless-engine';
import { GaplessTrackDescriptor } from '../src/renderer/features/player/gapless/gapless-format';

class MockGainNode {
    gain = {
        value: 1,
        cancelScheduledValues(): void {},
        setTargetAtTime(): void {},
    };

    connect(): this {
        return this;
    }

    disconnect(): void {}
}

class MockAudioBuffer {
    constructor(
        readonly numberOfChannels: number,
        readonly length: number,
        readonly sampleRate: number,
    ) {}

    getChannelData(): Float32Array {
        return new Float32Array(this.length);
    }
}

class MockAudioBufferSourceNode {
    static instances: MockAudioBufferSourceNode[] = [];

    buffer: MockAudioBuffer | null = null;
    playbackRate = { value: 1 };
    onended: (() => void) | null = null;
    startedAt: number | null = null;
    offset = 0;
    stopped = false;

    constructor() {
        MockAudioBufferSourceNode.instances.push(this);
    }

    connect(): this {
        return this;
    }

    disconnect(): void {}

    start(when: number, offset = 0): void {
        this.startedAt = when;
        this.offset = offset;
    }

    stop(): void {
        this.stopped = true;
    }
}

class MockAudioContext {
    currentTime = 0;
    state: AudioContextState = 'running';
    destination = {};

    createGain(): MockGainNode {
        return new MockGainNode();
    }

    createBuffer(channels: number, length: number, sampleRate: number): MockAudioBuffer {
        return new MockAudioBuffer(channels, length, sampleRate);
    }

    createBufferSource(): MockAudioBufferSourceNode {
        return new MockAudioBufferSourceNode();
    }

    async resume(): Promise<void> {
        this.state = 'running';
    }

    async suspend(): Promise<void> {
        this.state = 'suspended';
    }
}

function makeWav(options: {
    rate: number;
    seconds: number;
    frequency: number;
    silenceStart?: number;
    silenceEnd?: number;
}): Uint8Array {
    const frames = Math.round(options.rate * options.seconds);
    const dataBytes = frames * 2 * 2;
    const buffer = Buffer.alloc(44 + dataBytes);
    buffer.write('RIFF', 0, 'ascii');
    buffer.writeUInt32LE(36 + dataBytes, 4);
    buffer.write('WAVE', 8, 'ascii');
    buffer.write('fmt ', 12, 'ascii');
    buffer.writeUInt32LE(16, 16);
    buffer.writeUInt16LE(1, 20);
    buffer.writeUInt16LE(2, 22);
    buffer.writeUInt32LE(options.rate, 24);
    buffer.writeUInt32LE(options.rate * 4, 28);
    buffer.writeUInt16LE(4, 32);
    buffer.writeUInt16LE(16, 34);
    buffer.write('data', 36, 'ascii');
    buffer.writeUInt32LE(dataBytes, 40);

    for (let frame = 0; frame < frames; frame++) {
        const silent =
            options.silenceStart !== undefined &&
            options.silenceEnd !== undefined &&
            frame / options.rate >= options.silenceStart &&
            frame / options.rate < options.silenceEnd;
        const sample = silent
            ? 0
            : Math.round(Math.sin((2 * Math.PI * options.frequency * frame) / options.rate) * 0.2 * 32767);
        buffer.writeInt16LE(sample, 44 + frame * 4);
        buffer.writeInt16LE(sample, 44 + frame * 4 + 2);
    }

    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

async function main(): Promise<void> {
    MockAudioBufferSourceNode.instances = [];

    const trackA: GaplessTrackDescriptor = {
        key: 'track-a',
        url: 'https://example.test/a.wav',
        container: 'wav',
        sampleRate: 44100,
        channels: 2,
        durationSec: 0.2,
    };
    const trackB: GaplessTrackDescriptor = {
        key: 'track-b',
        url: 'https://example.test/b.wav',
        container: 'wav',
        sampleRate: 48000,
        channels: 2,
        durationSec: 0.3,
    };

    const wavA = makeWav({ rate: 44100, seconds: 0.2, frequency: 440, silenceStart: 0.08, silenceEnd: 0.12 });
    const wavB = makeWav({ rate: 48000, seconds: 0.3, frequency: 660 });

    const fetchImpl = (async (input: string) => {
        const body = input.includes('/a.wav') ? wavA : wavB;
        return new Response(body, {
            status: 200,
            headers: { 'content-type': 'audio/wav', 'content-length': String(body.byteLength) },
        });
    }) as typeof fetch;

    const boundaries: Array<{ fromKey: string; toKey: string | null }> = [];
    const positions: number[] = [];
    const callbacks: GaplessEngineCallbacks = {
        onPosition: (event) => positions.push(event.seconds),
        onBoundary: (event) => boundaries.push({ fromKey: event.fromKey, toKey: event.toKey }),
        onError: (error) => {
            throw error instanceof Error ? error : new Error(String(error));
        },
    };

    const context = new MockAudioContext();
    const engine = new GaplessEngine({
        context: context as unknown as AudioContext,
        callbacks,
        fetchImpl,
    });

    engine.load(trackA, { positionSec: 0, autoplay: true });
    engine.setNext(trackB);
    await new Promise((resolve) => setTimeout(resolve, 250));

    let state = engine.getDebugState();
    assert.equal(state.segments.length, 2, 'current and next segments are retained');
    const [segmentA, segmentB] = state.segments;
    assert.equal(segmentA.key, 'track-a');
    assert.equal(segmentB.key, 'track-b');
    if (segmentA.startTime === null || segmentA.endTime === null) {
        throw new Error('track A was not scheduled');
    }
    if (segmentB.startTime === null || segmentB.endTime === null) {
        throw new Error('track B was not scheduled');
    }
    const aStart = segmentA.startTime;
    const aEnd = segmentA.endTime;
    const bStart = segmentB.startTime;
    const bEnd = segmentB.endTime;
    assert.ok(
        Math.abs(aEnd - bStart) < 1e-9,
        `sample timeline is contiguous: ${segmentA.endTime} -> ${segmentB.startTime}`,
    );
    assert.ok(bStart - aStart > 0.19, 'A duration survives the lead offset');
    assert.ok(bEnd > bStart, 'B has a scheduled duration');

    const firstStarts = MockAudioBufferSourceNode.instances.map((source) => source.startedAt ?? 0);
    assert.ok(firstStarts[0] >= 0.05 && firstStarts[0] <= 0.08, `first audible lead is small: ${firstStarts[0]}`);
    assert.ok(MockAudioBufferSourceNode.instances.length >= 5, 'short tracks are chunked/scheduled');

    context.currentTime = segmentA.endTime ?? 0.26;
    (engine as unknown as { emitPosition: (force?: boolean) => void }).emitPosition(true);
    assert.deepEqual(boundaries, [{ fromKey: 'track-a', toKey: 'track-b' }], 'boundary fires once at the exact join');
    state = engine.getDebugState();
    assert.equal(state.cursorKey, 'track-b', 'engine promotes the already-scheduled next track');

    engine.pause();
    assert.equal(context.state, 'suspended', 'pause suspends the shared sample clock');
    const stoppedBeforeSeek = MockAudioBufferSourceNode.instances.filter((source) => source.stopped).length;
    engine.seek(0.05);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const stoppedAfterSeek = MockAudioBufferSourceNode.instances.filter((source) => source.stopped).length;
    assert.ok(stoppedAfterSeek > stoppedBeforeSeek, 'seek generation stops old scheduled sources');

    await engine.play();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(context.state, 'running', 'explicit resume restarts the clock');
    assert.ok(positions.length > 0, 'position events report audible timeline');

    engine.dispose();
    await new Promise((resolve) => setTimeout(resolve, 20));

    console.log(
        JSON.stringify(
            {
                ok: true,
                checks: [
                    'wav-reader',
                    'contiguous-cross-rate-schedule',
                    'boundary-once',
                    'pause-clock',
                    'seek-generation-cancels-old-sources',
                    'explicit-resume',
                ],
                boundary: boundaries[0],
        joinErrorSec: Math.abs(aEnd - bStart),
                sources: MockAudioBufferSourceNode.instances.length,
            },
            null,
            2,
        ),
    );
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
