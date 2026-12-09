// Streaming PCM readers for the sample-accurate gapless transport.
// WAV is parsed directly. FLAC uses WebCodecs when available and falls back to
// the browser decoder for the whole track only on unsupported runtimes.

export interface GaplessTrackDescriptor {
    key: string;
    url: string;
    container?: null | string;
    codec?: null | string;
    sampleRate?: null | number;
    channels?: null | number;
    durationSec?: null | number;
}

export interface PcmBlock {
    sampleRate: number;
    channels: number;
    frameOffset: number;
    frames: number;
    planes: Float32Array[];
}

export interface TrackReader {
    readonly sampleRate: number;
    readonly channels: number;
    readonly durationFrames: number;
    open(): Promise<void>;
    readBlock(): Promise<PcmBlock | null>;
    seekFrame(frame: number): Promise<number>;
    cancel(): void;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
type ChunkPull = () => Promise<Uint8Array | null>;

const BLOCK_FRAMES = 4096;
export function detectAudioKind(track: GaplessTrackDescriptor): 'flac' | 'wav' | null {
    const url = track.url.toLowerCase();
    const metadata = `${track.container ?? ''} ${track.codec ?? ''}`.toLowerCase();

    if (metadata.includes('flac') || /\.flac(?:[?#]|$)/.test(url)) {
        return 'flac';
    }

    if (metadata.includes('wav') || metadata.includes('pcm') || /\.wav(?:[?#]|$)/.test(url)) {
        return 'wav';
    }

    return null;
}

function concatBytes(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
    const length = parts.reduce((sum, part) => sum + part.length, 0);
    const result = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) {
        result.set(part, offset);
        offset += part.length;
    }
    return result;
}

function readU16LE(bytes: Uint8Array, offset: number): number {
    return bytes[offset] | (bytes[offset + 1] << 8);
}

function readU32LE(bytes: Uint8Array, offset: number): number {
    return (
        (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>>
        0
    );
}

function signExtend24(value: number): number {
    return value & 0x800000 ? value - 0x1000000 : value;
}

function decodePcmBlock(
    bytes: Uint8Array,
    audioFormat: number,
    bitsPerSample: number,
    channels: number,
    frameCount: number,
): Float32Array[] {
    const planes = Array.from({ length: channels }, () => new Float32Array(frameCount));
    const dataView = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    for (let frame = 0; frame < frameCount; frame++) {
        for (let channel = 0; channel < channels; channel++) {
            const sampleIndex = frame * channels + channel;
            let value = 0;

            if (audioFormat === 3 || (audioFormat === 0xfffe && bitsPerSample === 32)) {
                value = dataView.getFloat32(sampleIndex * 4, true);
            } else if (bitsPerSample === 16) {
                value = dataView.getInt16(sampleIndex * 2, true) / 32768;
            } else if (bitsPerSample === 24) {
                const offset = sampleIndex * 3;
                value = signExtend24(
                    bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16),
                ) / 8388608;
            } else if (bitsPerSample === 32) {
                value = dataView.getInt32(sampleIndex * 4, true) / 2147483648;
            } else if (bitsPerSample === 8) {
                value = (bytes[sampleIndex] - 128) / 128;
            } else {
                // The test corpus is PCM 16/24/32-bit. Keep a safe fallback rather than
                // silently shifting samples for an unexpected bit depth.
                value = 0;
            }

            planes[channel][frame] = Number.isFinite(value) ? value : 0;
        }
    }

    return planes;
}

class ByteQueue {
    private chunks: Uint8Array[] = [];
    private head = 0;
    private bufferedBytes = 0;

    push(chunk: Uint8Array): void {
        if (chunk.length === 0) {
            return;
        }
        this.chunks.push(chunk);
        this.bufferedBytes += chunk.length;
    }

    get size(): number {
        return this.bufferedBytes;
    }

    async readUpTo(length: number, pull: ChunkPull): Promise<Uint8Array> {
        const output = new Uint8Array(length);
        let written = 0;

        while (written < length) {
            if (this.bufferedBytes === 0) {
                const chunk = await pull();
                if (!chunk) {
                    break;
                }
                this.push(chunk);
            }

            const chunk = this.chunks[0];
            if (!chunk) {
                break;
            }

            const available = chunk.length - this.head;
            const take = Math.min(available, length - written);
            output.set(chunk.subarray(this.head, this.head + take), written);
            written += take;
            this.head += take;
            this.bufferedBytes -= take;

            if (this.head >= chunk.length) {
                this.chunks.shift();
                this.head = 0;
            }
        }

        return output.subarray(0, written);
    }

    async skip(length: number, pull: ChunkPull): Promise<void> {
        let remaining = length;
        while (remaining > 0) {
            const chunk = await this.readUpTo(Math.min(remaining, 65536), pull);
            if (chunk.length === 0) {
                break;
            }
            remaining -= chunk.length;
        }
    }

    clear(): void {
        this.chunks = [];
        this.head = 0;
        this.bufferedBytes = 0;
    }
}

export class WavTrackReader implements TrackReader {
    sampleRate: number;
    channels: number;
    durationFrames: number;

    private readonly track: GaplessTrackDescriptor;
    private readonly fetchImpl: FetchLike;
    private abortController: AbortController | null = null;
    private streamReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    private queue = new ByteQueue();
    private bytesConsumed = 0;
    private dataStartBytes = 0;
    private dataSize = 0;
    private audioFormat = 1;
    private bitsPerSample = 16;
    private blockAlign = 4;
    private frameOffset = 0;
    private finished = false;
    private opened = false;

    constructor(track: GaplessTrackDescriptor, fetchImpl: FetchLike = fetch) {
        this.track = track;
        this.fetchImpl = fetchImpl;
        this.sampleRate = track.sampleRate ?? 44100;
        this.channels = track.channels ?? 2;
        this.durationFrames = track.durationSec
            ? Math.round(track.durationSec * this.sampleRate)
            : 0;
    }

    async open(): Promise<void> {
        if (this.opened) {
            return;
        }
        this.opened = true;
        await this.openStream(undefined);
        await this.parseHeader();
    }

    private async openStream(rangeStart?: number): Promise<Response> {
        this.abortController?.abort();
        this.streamReader?.cancel().catch(() => {});
        this.abortController = new AbortController();
        this.queue.clear();
        this.bytesConsumed = 0;

        const headers: Record<string, string> = {};
        if (rangeStart !== undefined) {
            headers.Range = `bytes=${rangeStart}-`;
        }

        const response = await this.fetchImpl(this.track.url, {
            headers,
            signal: this.abortController.signal,
        });
        if (!response.ok || !response.body) {
            throw new Error(`WAV stream failed: HTTP ${response.status}`);
        }

        this.streamReader = response.body.getReader();
        return response;
    }

    private pull: ChunkPull = async () => {
        if (!this.streamReader) {
            return null;
        }
        const result = await this.streamReader.read();
        return result.done ? null : result.value;
    };

    private async readTracked(length: number): Promise<Uint8Array> {
        const bytes = await this.queue.readUpTo(length, this.pull);
        this.bytesConsumed += bytes.length;
        return bytes;
    }

    private async skipTracked(length: number): Promise<void> {
        await this.queue.skip(length, this.pull);
        this.bytesConsumed += length;
    }

    private async parseHeader(): Promise<void> {
        const riff = await this.readTracked(12);
        const riffText = String.fromCharCode(...riff.subarray(0, 4));
        const waveText = String.fromCharCode(...riff.subarray(8, 12));
        if (riffText !== 'RIFF' || waveText !== 'WAVE') {
            throw new Error('Unsupported WAV container');
        }

        for (;;) {
            const header = await this.readTracked(8);
            if (header.length < 8) {
                throw new Error('Truncated WAV chunk header');
            }

            const id = String.fromCharCode(...header.subarray(0, 4));
            const size = readU32LE(header, 4);

            if (id === 'fmt ') {
                const fmtBytes = await this.readTracked(Math.min(size, 40));
                if (fmtBytes.length < 16) {
                    throw new Error('Truncated WAV fmt chunk');
                }

                this.audioFormat = readU16LE(fmtBytes, 0);
                this.channels = readU16LE(fmtBytes, 2) || this.channels;
                this.sampleRate = readU32LE(fmtBytes, 4) || this.sampleRate;
                this.blockAlign = readU16LE(fmtBytes, 12) || this.blockAlign;
                this.bitsPerSample = readU16LE(fmtBytes, 14) || this.bitsPerSample;

                if (this.audioFormat === 0xfffe && fmtBytes.length >= 26) {
                    const subtype = readU32LE(fmtBytes, 24);
                    if (subtype === 1) {
                        this.audioFormat = 1;
                    } else if (subtype === 3) {
                        this.audioFormat = 3;
                    }
                }

                if (this.audioFormat !== 1 && this.audioFormat !== 3) {
                    throw new Error(`Unsupported WAV format ${this.audioFormat}`);
                }

                if (size > 40) {
                    await this.skipTracked(size - 40);
                }
            } else if (id === 'data') {
                this.dataSize = size;
                this.dataStartBytes = this.bytesConsumed;
                if (size > 0 && size !== 0xffffffff) {
                    this.durationFrames = Math.floor(size / this.blockAlign);
                }
                break;
            } else {
                await this.skipTracked(size);
            }

            if (size % 2 === 1) {
                await this.skipTracked(1);
            }
        }
    }

    async readBlock(): Promise<PcmBlock | null> {
        if (!this.opened) {
            await this.open();
        }
        if (this.finished) {
            return null;
        }

        const remaining = this.durationFrames
            ? Math.max(0, this.durationFrames - this.frameOffset)
            : BLOCK_FRAMES;
        const framesToRead = Math.min(BLOCK_FRAMES, remaining || BLOCK_FRAMES);
        const bytes = await this.queue.readUpTo(framesToRead * this.blockAlign, this.pull);
        const frameCount = Math.floor(bytes.length / this.blockAlign);

        if (frameCount === 0) {
            this.finished = true;
            return null;
        }

        const planes = decodePcmBlock(
            bytes,
            this.audioFormat,
            this.bitsPerSample,
            this.channels,
            frameCount,
        );
        const block: PcmBlock = {
            sampleRate: this.sampleRate,
            channels: this.channels,
            frameOffset: this.frameOffset,
            frames: frameCount,
            planes,
        };

        this.frameOffset += frameCount;
        if (this.durationFrames && this.frameOffset >= this.durationFrames) {
            this.finished = true;
        }
        return block;
    }

    async seekFrame(frame: number): Promise<number> {
        const target = Math.max(0, Math.floor(frame));
        const startByte = this.dataStartBytes + target * this.blockAlign;
        const response = await this.openStream(startByte);

        if (response.status === 206) {
            this.frameOffset = target;
            this.finished = false;
            return target;
        }

        // Some simple file servers ignore Range. Re-parse and discard to the frame.
        await this.parseHeader();
        await this.queue.skip(target * this.blockAlign, this.pull);
        this.bytesConsumed += target * this.blockAlign;
        this.frameOffset = target;
        this.finished = false;
        return target;
    }

    cancel(): void {
        this.abortController?.abort();
        this.streamReader?.cancel().catch(() => {});
        this.streamReader = null;
        this.queue.clear();
    }
}

const FLAC_SAMPLE_RATES = [
    0, 88200, 176400, 192000, 8000, 16000, 22050, 24000, 32000, 44100, 48000, 96000,
];

interface FlacHeaderInfo {
    headerLength: number;
    firstSample: number;
    blockSamples: number;
    sampleRate: number;
    channels: number;
}

interface FlacSeekPoint {
    sample: number;
    offset: number;
}

function flacCrc8(data: Uint8Array): number {
    let crc = 0;
    for (const byte of data) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) {
            crc = (crc & 0x80 ? ((crc << 1) ^ 0x07) : crc << 1) & 0xff;
        }
    }
    return crc;
}

function readFlacCodedNumber(bytes: Uint8Array, offset: number): { value: number; length: number } {
    const first = bytes[offset];
    if (first < 0x80) {
        return { value: first, length: 1 };
    }

    let length = 2;
    let mask = 0x1f;
    if ((first & 0xe0) === 0xc0) {
        length = 2;
    } else if ((first & 0xf0) === 0xe0) {
        length = 3;
        mask = 0x0f;
    } else if ((first & 0xf8) === 0xf0) {
        length = 4;
        mask = 0x07;
    } else if ((first & 0xfc) === 0xf8) {
        length = 5;
        mask = 0x03;
    } else if ((first & 0xfe) === 0xfc) {
        length = 6;
        mask = 0x01;
    } else {
        length = 7;
        mask = 0x00;
    }

    let value = first & mask;
    for (let i = 1; i < length; i++) {
        value = (value << 6) | (bytes[offset + i] & 0x3f);
    }
    return { value, length };
}

export function findFlacSync(buffer: Uint8Array, from = 0): number {
    for (let i = Math.max(0, from); i < buffer.length - 1; i++) {
        if (buffer[i] === 0xff && (buffer[i + 1] & 0xfe) === 0xf8) {
            return i;
        }
    }
    return -1;
}

export function parseFlacHeader(
    buffer: Uint8Array,
    streamSampleRate: number,
): FlacHeaderInfo | null {
    if (buffer.length < 16 || buffer[0] !== 0xff || (buffer[1] & 0xfe) !== 0xf8) {
        return null;
    }

    const blockingStrategy = buffer[1] & 0x01;
    const blockSizeCode = buffer[2] >> 4;
    const sampleRateCode = buffer[2] & 0x0f;
    const channelAssignment = buffer[3] >> 4;
    const sampleSizeCode = (buffer[3] >> 1) & 0x07;

    if (blockSizeCode === 0 || blockSizeCode > 7) {
        return null;
    }
    if (sampleRateCode > 12) {
        return null;
    }
    if (sampleSizeCode === 0 || sampleSizeCode > 5) {
        return null;
    }

    let position = 4;
    const coded = readFlacCodedNumber(buffer, position);
    position += coded.length;

    let blockSamples: number;
    if (blockSizeCode === 1) {
        blockSamples = 192;
    } else if (blockSizeCode >= 2 && blockSizeCode <= 5) {
        blockSamples = 576 * 2 ** (blockSizeCode - 2);
    } else if (blockSizeCode === 6) {
        if (position >= buffer.length) {
            return null;
        }
        blockSamples = buffer[position] + 1;
        position += 1;
    } else {
        if (position + 2 > buffer.length) {
            return null;
        }
        blockSamples = readU16LE(buffer, position) + 1;
        position += 2;
    }

    let sampleRate = FLAC_SAMPLE_RATES[sampleRateCode] || streamSampleRate;
    if (sampleRateCode === 12) {
        if (position + 2 > buffer.length) {
            return null;
        }
        sampleRate = readU16LE(buffer, position) * 10;
        position += 2;
    }

    const crcIndex = position;
    if (crcIndex >= buffer.length || flacCrc8(buffer.subarray(0, crcIndex)) !== buffer[crcIndex]) {
        return null;
    }

    const firstSample = blockingStrategy === 1 ? coded.value : coded.value * blockSamples;
    return {
        headerLength: crcIndex + 1,
        firstSample,
        blockSamples,
        sampleRate,
        channels: channelAssignment <= 7 ? channelAssignment + 1 : 2,
    };
}

class FlacFrameScanner {
    private carry = new Uint8Array(0);
    private eof = false;
    private readonly pull: ChunkPull;

    constructor(pull: ChunkPull) {
        this.pull = pull;
    }

    async nextFrame(streamSampleRate: number): Promise<{ data: Uint8Array; header: FlacHeaderInfo } | null> {
        for (;;) {
            let sync = findFlacSync(this.carry, 0);
            if (sync > 0) {
                this.carry = this.carry.subarray(sync);
                sync = 0;
            }

            if (sync === -1) {
                if (this.eof) {
                    return null;
                }
                const chunk = await this.pull();
                if (!chunk) {
                    this.eof = true;
                    continue;
                }
                this.carry = concatBytes([this.carry, chunk]);
                continue;
            }

            if (this.carry.length < 64) {
                const chunk = await this.pull();
                if (!chunk) {
                    this.eof = true;
                    continue;
                }
                this.carry = concatBytes([this.carry, chunk]);
                continue;
            }

            const header = parseFlacHeader(this.carry, streamSampleRate);
            if (!header) {
                this.carry = this.carry.subarray(1);
                continue;
            }

            let nextStart = -1;
            for (let candidate = header.headerLength; candidate < this.carry.length - 1; ) {
                const candidateSync = findFlacSync(this.carry, candidate);
                if (candidateSync === -1) {
                    break;
                }
                const nextHeader = parseFlacHeader(this.carry.subarray(candidateSync), streamSampleRate);
                if (nextHeader) {
                    nextStart = candidateSync;
                    break;
                }
                candidate = candidateSync + 2;
            }

            if (nextStart === -1) {
                if (this.eof) {
                    const data = this.carry;
                    this.carry = new Uint8Array(0);
                    return { data, header };
                }
                const chunk = await this.pull();
                if (!chunk) {
                    this.eof = true;
                    continue;
                }
                this.carry = concatBytes([this.carry, chunk]);
                continue;
            }

            const data = this.carry.subarray(0, nextStart);
            this.carry = this.carry.subarray(nextStart);
            return { data, header };
        }
    }
}

async function flacWebCodecsSupported(sampleRate: number, channels: number): Promise<boolean> {
    const AudioDecoderCtor = (globalThis as { AudioDecoder?: any }).AudioDecoder;
    if (!AudioDecoderCtor?.isConfigSupported) {
        return false;
    }

    for (const codec of ['flac', 'audio/flac']) {
        try {
            const support = await AudioDecoderCtor.isConfigSupported({
                codec,
                sampleRate,
                numberOfChannels: channels,
            });
            if (support?.supported) {
                return true;
            }
        } catch {
            // Try the next codec spelling.
        }
    }
    return false;
}

function copyAudioDataPlane(audioData: any, planeIndex: number, frames: number, channels: number): Float32Array {
    const format = String(audioData.format ?? 'f32-planar');

    if (format.startsWith('f32')) {
        if (format.includes('planar')) {
            const plane = new Float32Array(frames);
            audioData.copyTo(plane, { planeIndex });
            return plane;
        }
        const interleaved = new Float32Array(frames * channels);
        audioData.copyTo(interleaved, { planeIndex: 0 });
        const plane = new Float32Array(frames);
        for (let frame = 0; frame < frames; frame++) {
            plane[frame] = interleaved[frame * channels + planeIndex];
        }
        return plane;
    }

    if (format.startsWith('s16')) {
        const source = format.includes('planar')
            ? new Int16Array(frames)
            : new Int16Array(frames * channels);
        audioData.copyTo(source, { planeIndex: format.includes('planar') ? planeIndex : 0 });
        const plane = new Float32Array(frames);
        for (let frame = 0; frame < frames; frame++) {
            plane[frame] =
                source[format.includes('planar') ? frame : frame * channels + planeIndex] / 32768;
        }
        return plane;
    }

    if (format.startsWith('s32')) {
        const source = format.includes('planar')
            ? new Int32Array(frames)
            : new Int32Array(frames * channels);
        audioData.copyTo(source, { planeIndex: format.includes('planar') ? planeIndex : 0 });
        const plane = new Float32Array(frames);
        for (let frame = 0; frame < frames; frame++) {
            plane[frame] =
                source[format.includes('planar') ? frame : frame * channels + planeIndex] /
                2147483648;
        }
        return plane;
    }

    const source = new Uint8Array(frames * channels);
    audioData.copyTo(source, { planeIndex: 0 });
    const plane = new Float32Array(frames);
    for (let frame = 0; frame < frames; frame++) {
        plane[frame] = (source[frame * channels + planeIndex] - 128) / 128;
    }
    return plane;
}

export class FlacWebCodecsReader implements TrackReader {
    sampleRate: number;
    channels: number;
    durationFrames: number;

    private readonly track: GaplessTrackDescriptor;
    private readonly fetchImpl: FetchLike;
    private abortController: AbortController | null = null;
    private streamReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    private queue = new ByteQueue();
    private scanner: FlacFrameScanner | null = null;
    private decoder: any = null;
    private blocks: PcmBlock[] = [];
    private waiters: Array<{
        reject: (error: unknown) => void;
        resolve: (block: PcmBlock | null) => void;
    }> = [];
    private offsetQueue: number[] = [];
    private seekPoints: FlacSeekPoint[] = [];
    private firstFrameOffset = 0;
    private bytesConsumed = 0;
    private cancelled = false;
    private finished = false;
    private pumpGeneration = 0;
    private decoderPending = 0;
    private pumpFinished = false;
    private readerError: unknown = null;

    constructor(track: GaplessTrackDescriptor, fetchImpl: FetchLike = fetch) {
        this.track = track;
        this.fetchImpl = fetchImpl;
        this.sampleRate = track.sampleRate ?? 44100;
        this.channels = track.channels ?? 2;
        this.durationFrames = track.durationSec
            ? Math.round(track.durationSec * this.sampleRate)
            : 0;
    }

    async open(): Promise<void> {
        await this.startAt(0, 0);
    }

    private pull: ChunkPull = async () => {
        if (!this.streamReader) {
            return null;
        }
        const result = await this.streamReader.read();
        return result.done ? null : result.value;
    };

    private async readMetadata(length: number): Promise<Uint8Array> {
        const block = await this.queue.readUpTo(length, this.pull);
        this.bytesConsumed += block.length;
        return block;
    }

    private async startAt(byteOffset: number, seekSample: number): Promise<void> {
        const pumpGeneration = ++this.pumpGeneration;
        this.cancelDecoder();
        this.abortController?.abort();
        this.streamReader?.cancel().catch(() => {});
        this.abortController = new AbortController();
        this.queue.clear();
        this.blocks = [];
        this.offsetQueue = [];
        this.cancelled = false;
        this.finished = false;
        this.pumpFinished = false;
        this.decoderPending = 0;
        this.readerError = null;

        const headers: Record<string, string> = {};
        if (byteOffset > 0) {
            headers.Range = `bytes=${byteOffset}-`;
        }

        const response = await this.fetchImpl(this.track.url, {
            headers,
            signal: this.abortController.signal,
        });
        if (!response.ok || !response.body) {
            throw new Error(`FLAC stream failed: HTTP ${response.status}`);
        }

        this.streamReader = response.body.getReader();

        if (byteOffset === 0 && response.status !== 206) {
            const marker = await this.readMetadata(4);
            if (String.fromCharCode(...marker) !== 'fLaC') {
                throw new Error('Unsupported FLAC container');
            }

            for (;;) {
                const header = await this.readMetadata(4);
                if (header.length < 4) {
                    throw new Error('Truncated FLAC metadata');
                }
                const lastBlock = (header[0] & 0x80) !== 0;
                const type = header[0] & 0x7f;
                const length = (header[1] << 16) | (header[2] << 8) | header[3];

                if (type === 0) {
                    const info = await this.readMetadata(Math.min(length, 34));
                    this.parseStreamInfo(info);
                    if (length > 34) {
                        await this.queue.skip(length - 34, this.pull);
                        this.bytesConsumed += length - 34;
                    }
                } else if (type === 3) {
                    const table = await this.readMetadata(length);
                    this.parseSeekTable(table);
                } else {
                    await this.queue.skip(length, this.pull);
                    this.bytesConsumed += length;
                }

                if (lastBlock) {
                    break;
                }
            }

            this.firstFrameOffset = this.bytesConsumed;
        }

        // Metadata parsing may have buffered the first frame bytes inside ByteQueue.
        // The scanner must drain that queue before reading the underlying stream.
        const framePull: ChunkPull = async () => {
            const chunk = await this.queue.readUpTo(65536, this.pull);
            return chunk.length > 0 ? chunk : null;
        };
        this.scanner = new FlacFrameScanner(framePull);
        const AudioDecoderCtor = (globalThis as { AudioDecoder?: any }).AudioDecoder;
        this.decoder = new AudioDecoderCtor({
            output: (audioData: any) => this.handleDecoderOutput(audioData),
            error: (error: Error) => {
                this.failWaiters(error);
            },
        });
        this.decoder.configure({
            codec: this.track.container?.toLowerCase().includes('flac') ? 'flac' : 'flac',
            sampleRate: this.sampleRate,
            numberOfChannels: this.channels,
        });

        void this.pump(seekSample, pumpGeneration);
    }

    private parseStreamInfo(data: Uint8Array): void {
        if (data.length < 18) {
            return;
        }
        const rate = (data[10] << 12) | (data[11] << 4) | (data[12] >> 4);
        if (rate > 0) {
            this.sampleRate = rate;
        }
        const channels = ((data[12] >> 1) & 0x07) + 1;
        this.channels = channels;

        const high = data[13] & 0x0f;
        const low = new DataView(data.buffer, data.byteOffset + 14, 4).getUint32(0, false);
        const totalSamples = Number((BigInt(high) << 32n) | BigInt(low));
        if (totalSamples > 0) {
            this.durationFrames = totalSamples;
        }
    }

    private parseSeekTable(data: Uint8Array): void {
        const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
        for (let offset = 0; offset + 18 <= data.length; offset += 18) {
            const sample = Number(view.getBigUint64(offset, false));
            const frameOffset = Number(view.getBigUint64(offset + 8, false));
            if (sample !== 0xffffffffffffffff && Number.isFinite(sample)) {
                this.seekPoints.push({ sample, offset: frameOffset });
            }
        }
        this.seekPoints.sort((a, b) => a.sample - b.sample);
    }

    private async pump(seekSample: number, generation: number): Promise<void> {
        try {
            while (!this.cancelled && generation === this.pumpGeneration && this.scanner) {
                const frame = await this.scanner.nextFrame(this.sampleRate);
                if (generation !== this.pumpGeneration) {
                    return;
                }
                if (this.cancelled || !this.decoder) {
                    return;
                }
                if (!frame) {
                    this.finished = true;
                    this.pumpFinished = true;
                    if (this.decoderPending === 0) {
                        this.resolveWaiters(null);
                    }
                    return;
                }

                if (seekSample > 0 && frame.header.firstSample + frame.header.blockSamples <= seekSample) {
                    continue;
                }

                this.offsetQueue.push(frame.header.firstSample);
                this.decoderPending += 1;
                const EncodedAudioChunkCtor = (globalThis as { EncodedAudioChunk?: any })
                    .EncodedAudioChunk;
                this.decoder.decode(
                    new EncodedAudioChunkCtor({
                        type: 'key',
                        timestamp: Math.round((frame.header.firstSample / this.sampleRate) * 1_000_000),
                        duration: Math.round(
                            (frame.header.blockSamples / this.sampleRate) * 1_000_000,
                        ),
                        data: frame.data,
                    }),
                );

                let queueSize = this.decoder.decodeQueueSize ?? 0;
                while (queueSize > 12 && !this.cancelled && generation === this.pumpGeneration) {
                    await new Promise((resolve) => setTimeout(resolve, 10));
                    queueSize = this.decoder.decodeQueueSize ?? 0;
                }
            }
        } catch (error) {
            this.failWaiters(error);
        }
    }

    private handleDecoderOutput(audioData: any): void {
        try {
            const frames = audioData.numberOfFrames as number;
            const channels = (audioData.numberOfChannels as number) || this.channels;
            const sampleRate = (audioData.sampleRate as number) || this.sampleRate;
            const frameOffset = this.offsetQueue.shift() ?? 0;
            const planes = Array.from({ length: channels }, (_, index) =>
                copyAudioDataPlane(audioData, index, frames, channels),
            );
            audioData.close?.();

            const block: PcmBlock = { sampleRate, channels, frameOffset, frames, planes };
            const waiter = this.waiters.shift();
            if (waiter) {
                waiter.resolve(block);
            } else {
                this.blocks.push(block);
            }
        } catch (error) {
            this.failWaiters(error);
        } finally {
            this.decoderPending = Math.max(0, this.decoderPending - 1);
            if (this.pumpFinished && this.decoderPending === 0 && this.blocks.length === 0 && this.waiters.length > 0) {
                this.resolveWaiters(null);
            }
        }
    }

    private resolveWaiters(block: PcmBlock | null): void {
        const waiters = this.waiters;
        this.waiters = [];
        for (const waiter of waiters) {
            waiter.resolve(block);
        }
    }

    private failWaiters(error: unknown): void {
        this.readerError = error;
        const waiters = this.waiters;
        this.waiters = [];
        for (const waiter of waiters) {
            waiter.reject(error);
        }
        this.blocks = [];
    }

    async readBlock(): Promise<PcmBlock | null> {
        if (this.blocks.length > 0) {
            const block = this.blocks.shift();
            return block ?? null;
        }
        if (this.readerError) {
            throw this.readerError;
        }
        if (this.finished) {
            return null;
        }
        return await new Promise<PcmBlock | null>((resolve, reject) => {
            this.waiters.push({ resolve, reject });
        });
    }

    async seekFrame(frame: number): Promise<number> {
        const target = Math.max(0, Math.floor(frame));
        const point = [...this.seekPoints].reverse().find((entry) => entry.sample <= target);
        const byteOffset = this.firstFrameOffset + (point?.offset ?? 0);
        await this.startAt(byteOffset, point?.sample ?? 0);
        return point?.sample ?? target;
    }

    private cancelDecoder(): void {
        try {
            this.decoder?.close?.();
        } catch {
            // The decoder may already be closed.
        }
        this.decoder = null;
    }

    cancel(): void {
        this.cancelled = true;
        this.pumpGeneration += 1;
        this.abortController?.abort();
        this.streamReader?.cancel().catch(() => {});
        this.streamReader = null;
        this.cancelDecoder();
        this.failWaiters(new Error('FLAC reader cancelled'));
        this.queue.clear();
    }
}

export class DecodeBufferTrackReader implements TrackReader {
    readonly sampleRate: number;
    readonly channels: number;
    readonly durationFrames: number;

    private readonly audioBuffer: AudioBuffer;
    private cursor = 0;

    private constructor(context: BaseAudioContext, audioBuffer: AudioBuffer) {
        this.audioBuffer = audioBuffer;
        this.sampleRate = audioBuffer.sampleRate;
        this.channels = audioBuffer.numberOfChannels;
        this.durationFrames = audioBuffer.length;
        void context;
    }

    static async create(
        context: BaseAudioContext,
        track: GaplessTrackDescriptor,
        fetchImpl: FetchLike,
    ): Promise<DecodeBufferTrackReader> {
        const response = await fetchImpl(track.url);
        if (!response.ok) {
            throw new Error(`Audio stream failed: HTTP ${response.status}`);
        }
        const data = await response.arrayBuffer();
        const audioBuffer = await context.decodeAudioData(data);
        return new DecodeBufferTrackReader(context, audioBuffer);
    }

    async open(): Promise<void> {}

    async readBlock(): Promise<PcmBlock | null> {
        if (this.cursor >= this.audioBuffer.length) {
            return null;
        }
        const frames = Math.min(BLOCK_FRAMES, this.audioBuffer.length - this.cursor);
        const frameOffset = this.cursor;
        const planes = Array.from({ length: this.channels }, (_, channel) =>
            this.audioBuffer.getChannelData(channel).subarray(this.cursor, this.cursor + frames),
        );
        this.cursor += frames;
        return { sampleRate: this.sampleRate, channels: this.channels, frameOffset, frames, planes };
    }

    async seekFrame(frame: number): Promise<number> {
        this.cursor = Math.max(0, Math.min(this.audioBuffer.length, Math.floor(frame)));
        return this.cursor;
    }

    cancel(): void {}
}

export async function createTrackReader(
    track: GaplessTrackDescriptor,
    context?: BaseAudioContext,
    fetchImpl: FetchLike = fetch,
): Promise<TrackReader> {
    const kind = detectAudioKind(track);
    if (kind === 'wav') {
        const reader = new WavTrackReader(track, fetchImpl);
        await reader.open();
        return reader;
    }

    if (kind === 'flac') {
        const sampleRate = track.sampleRate ?? 44100;
        const channels = track.channels ?? 2;
        if (await flacWebCodecsSupported(sampleRate, channels)) {
            const reader = new FlacWebCodecsReader(track, fetchImpl);
            await reader.open();
            return reader;
        }
        if (context) {
            return await DecodeBufferTrackReader.create(context, track, fetchImpl);
        }
        throw new Error('FLAC WebCodecs is unavailable and no AudioContext was provided');
    }

    if (context) {
        return await DecodeBufferTrackReader.create(context, track, fetchImpl);
    }
    throw new Error(`Unsupported audio container: ${track.container ?? track.url}`);
}
