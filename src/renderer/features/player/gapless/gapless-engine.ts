import {
    createTrackReader,
    GaplessTrackDescriptor,
    PcmBlock,
    TrackReader,
} from './gapless-format';

const SCHEDULE_INTERVAL_MS = 25;
const LOOKAHEAD_SEC = 0.75;
const FIRST_LEAD_SEC = 0.06;
const POSITION_EMIT_INTERVAL_MS = 100;

export interface GaplessPositionEvent {
    key: string;
    seconds: number;
    duration: number;
}

export interface GaplessBoundaryEvent {
    fromKey: string;
    toKey: string | null;
    atContextTime: number;
}

export interface GaplessEngineCallbacks {
    onPosition?: (event: GaplessPositionEvent) => void;
    onBoundary?: (event: GaplessBoundaryEvent) => void;
    onEnded?: (key: string) => void;
    onError?: (error: unknown, key: string) => void;
}

export interface GaplessLoadOptions {
    positionSec?: number;
    autoplay?: boolean;
}

export interface GaplessDebugState {
    contextTime: number;
    paused: boolean;
    playing: boolean;
    generation: number;
    segments: Array<{
        key: string;
        startTime: number | null;
        endTime: number | null;
        completed: boolean;
        sources: number;
    }>;
    cursorKey: string | null;
    cursorTime: number | null;
}

interface Segment {
    id: number;
    track: GaplessTrackDescriptor;
    reader: TrackReader | null;
    startSec: number;
    startFrame: number;
    startTime: number | null;
    endTime: number | null;
    completed: boolean;
    boundaryEmitted: boolean;
    sources: Set<AudioBufferSourceNode>;
}

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

export class GaplessEngine {
    private readonly context: AudioContext;
    private readonly master: GainNode;
    private readonly callbacks: GaplessEngineCallbacks;
    private readonly fetchImpl: typeof fetch;

    private segments: Segment[] = [];
    private cursorSegment: Segment | null = null;
    private cursorTime: number | null = null;
    private timer: ReturnType<typeof setInterval> | null = null;
    private scheduleLock = false;
    private generation = 0;
    private nextSegmentId = 1;
    private disposed = false;
    private playing = false;
    private paused = true;
    private volume = 1;
    private muted = false;
    private replayGain = 1;
    private rate = 1;
    private loopOne = false;
    private lastPositionEmitAt = 0;

    constructor(options: {
        context: AudioContext;
        output?: AudioNode | null;
        callbacks?: GaplessEngineCallbacks;
        fetchImpl?: typeof fetch;
    }) {
        this.context = options.context;
        this.callbacks = options.callbacks ?? {};
        this.fetchImpl = options.fetchImpl ?? fetch;

        this.master = this.context.createGain();
        this.master.gain.value = this.currentGain();
        if (options.output) {
            this.master.connect(options.output);
        } else {
            this.master.connect(this.context.destination);
        }
    }

    private currentGain(): number {
        if (this.muted) {
            return 0;
        }
        return clamp(this.volume * this.replayGain, 0, 1);
    }

    setVolume(volume01: number, muted: boolean, replayGain = 1): void {
        this.volume = clamp(Number.isFinite(volume01) ? volume01 : 1, 0, 1);
        this.muted = muted;
        this.replayGain = clamp(Number.isFinite(replayGain) ? replayGain : 1, 0, 4);
        const now = this.context.currentTime;
        this.master.gain.cancelScheduledValues(now);
        this.master.gain.setTargetAtTime(this.currentGain(), now, 0.01);
    }

    setRate(rate: number): void {
        this.rate = clamp(Number.isFinite(rate) ? rate : 1, 0.25, 4);
        for (const segment of this.segments) {
            for (const source of segment.sources) {
                try {
                    source.playbackRate.value = this.rate;
                } catch {
                    // The source may have just ended.
                }
            }
        }
    }

    setLoopOne(enabled: boolean): void {
        this.loopOne = enabled;
    }

    load(track: GaplessTrackDescriptor, options: GaplessLoadOptions = {}): void {
        if (this.disposed) {
            return;
        }

        const generation = ++this.generation;
        this.stopTimer();
        this.teardownSegments();

        const startSec = Math.max(0, options.positionSec ?? 0);
        const segment = this.createSegment(track, startSec);
        this.segments = [segment];
        this.cursorSegment = segment;
        this.cursorTime = null;
        this.playing = options.autoplay ?? false;
        this.paused = !this.playing;

        if (this.playing) {
            void this.startPlaying(generation);
        } else {
            void this.prepareSegment(segment, generation);
            this.emitPosition(true);
        }
    }

    async play(): Promise<void> {
        if (this.disposed) {
            return;
        }

        this.playing = true;
        this.paused = false;
        try {
            if (this.context.state === 'suspended' || this.context.state === 'closed') {
                await this.context.resume();
            }
        } catch {
            // Autoplay policy or a closed context is reported through the next read/schedule error.
        }

        if (this.disposed) {
            return;
        }

        this.startTimer();
        void this.schedule();
        this.emitPosition(true);
    }

    pause(): void {
        if (this.disposed) {
            return;
        }

        this.playing = false;
        this.paused = true;
        this.stopTimer();
        this.emitPosition(true);
        void this.context.suspend().catch(() => {});
    }

    stop(): void {
        if (this.disposed) {
            return;
        }

        this.playing = false;
        this.paused = true;
        this.stopTimer();
        this.generation += 1;
        this.teardownSegments();
        this.segments = [];
        this.cursorSegment = null;
        this.cursorTime = null;
        void this.context.resume().catch(() => {});
    }

    seek(positionSec: number, autoplay?: boolean): void {
        if (this.disposed || !this.cursorSegment) {
            return;
        }

        const targetSeconds = Math.max(0, Number.isFinite(positionSec) ? positionSec : 0);
        const audible = this.findAudibleSegment() ?? this.cursorSegment;
        const track = audible.track;

        // Seeking the audible segment keeps a boundary race from restarting the stale track.
        this.load(track, {
            positionSec: targetSeconds,
            autoplay: autoplay ?? this.playing,
        });
    }

    syncCurrent(track: GaplessTrackDescriptor, options: GaplessLoadOptions = {}): boolean {
        const existing = this.segments.find((segment) => segment.track.key === track.key);
        if (existing) {
            this.promoteSegment(existing);
            return true;
        }

        this.load(track, options);
        return false;
    }

    setNext(track: GaplessTrackDescriptor | null): void {
        if (this.disposed) {
            return;
        }

        if (!track) {
            const upcoming = this.segments[1];
            if (upcoming && upcoming.startTime === null) {
                this.removeSegment(upcoming);
            }
            return;
        }

        if (this.segments.length === 0) {
            this.load(track, { autoplay: this.playing });
            return;
        }

        const existing = this.segments[1];
        if (existing?.track.key === track.key && existing.track.url === track.url) {
            return;
        }

        if (existing) {
            this.removeSegment(existing);
        }

        this.segments.push(this.createSegment(track, 0));
    }

    private scheduleLoopClone(segment: Segment): Segment {
        const loopSegment = this.createSegment(segment.track, 0);
        this.segments.push(loopSegment);
        this.cursorSegment = loopSegment;
        this.cursorTime = segment.endTime;
        return loopSegment;
    }

    getCurrentKey(): string | null {
        return (this.findAudibleSegment() ?? this.cursorSegment)?.track.key ?? null;
    }

    getPositionSeconds(): number {
        const segment = this.findAudibleSegment() ?? this.cursorSegment;
        if (!segment?.startTime || !segment.reader) {
            return segment?.startSec ?? 0;
        }

        const elapsed = this.context.currentTime - segment.startTime;
        return clamp(
            segment.startFrame / segment.reader.sampleRate + elapsed * this.rate,
            0,
            segment.reader.durationFrames / segment.reader.sampleRate ||
                segment.track.durationSec ||
                Number.MAX_SAFE_INTEGER,
        );
    }

    getDebugState(): GaplessDebugState {
        return {
            contextTime: this.context.currentTime,
            paused: this.paused,
            playing: this.playing,
            generation: this.generation,
            cursorKey: this.cursorSegment?.track.key ?? null,
            cursorTime: this.cursorTime,
            segments: this.segments.map((segment) => ({
                key: segment.track.key,
                startTime: segment.startTime,
                endTime: segment.endTime,
                completed: segment.completed,
                sources: segment.sources.size,
            })),
        };
    }

    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.generation += 1;
        this.stopTimer();
        this.teardownSegments();
        try {
            this.master.disconnect();
        } catch {
            // Already disconnected.
        }
    }

    /**
     * Stop all network reads and scheduled audio when the page is closed.
     * The final position is reported before readers/sources are torn down.
     */
    handlePageHide(): void {
        if (this.disposed) {
            return;
        }

        this.playing = false;
        this.paused = true;
        this.stopTimer();

        const segment = this.findAudibleSegment() ?? this.cursorSegment;
        if (segment?.reader && segment.startTime !== null) {
            const sampleRate = segment.reader.sampleRate;
            this.callbacks.onPosition?.({
                key: segment.track.key,
                seconds: this.getPositionSeconds(),
                duration: segment.reader.durationFrames / sampleRate || segment.track.durationSec || 0,
            });
        }

        this.teardownSegments();
    }

    private createSegment(track: GaplessTrackDescriptor, startSec: number): Segment {
        return {
            id: this.nextSegmentId++,
            track,
            reader: null,
            startSec,
            startFrame: Math.round(startSec * (track.sampleRate ?? 44100)),
            startTime: null,
            endTime: null,
            completed: false,
            boundaryEmitted: false,
            sources: new Set(),
        };
    }

    private async startPlaying(generation: number): Promise<void> {
        try {
            if (this.context.state === 'suspended') {
                await this.context.resume();
            }
        } catch {
            // schedule() will surface a reader error if audio is unavailable.
        }

        if (this.disposed || generation !== this.generation) {
            return;
        }

        this.startTimer();
        void this.schedule();
        this.emitPosition(true);
    }

    private startTimer(): void {
        if (this.timer !== null || this.disposed) {
            return;
        }
        this.timer = setInterval(() => {
            void this.schedule();
            this.checkBoundary();
            this.emitPosition();
        }, SCHEDULE_INTERVAL_MS);
    }

    private stopTimer(): void {
        if (this.timer !== null) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    private async prepareSegment(segment: Segment, generation: number): Promise<void> {
        try {
            segment.reader = await createTrackReader(segment.track, this.context, this.fetchImpl);
            segment.startFrame = Math.round(segment.startSec * segment.reader.sampleRate);
            if (segment.startSec > 0) {
                await segment.reader.seekFrame(segment.startFrame);
            }
        } catch (error) {
            if (generation === this.generation && !this.disposed) {
                this.callbacks.onError?.(error, segment.track.key);
            }
        }
    }

    private async schedule(): Promise<void> {
        if (this.scheduleLock || this.disposed || this.paused) {
            return;
        }

        this.scheduleLock = true;
        const generation = this.generation;
        try {
            while (!this.disposed && generation === this.generation && !this.paused) {
                const segment = this.cursorSegment;
                if (!segment) {
                    break;
                }

                if (!segment.reader) {
                    segment.reader = await createTrackReader(
                        segment.track,
                        this.context,
                        this.fetchImpl,
                    );
                    segment.startFrame = Math.round(segment.startSec * segment.reader.sampleRate);
                    if (segment.startSec > 0) {
                        await segment.reader.seekFrame(segment.startFrame);
                    }
                    if (this.isStale(generation)) {
                        return;
                    }
                }

                if (this.cursorTime === null) {
                    this.cursorTime = this.context.currentTime + FIRST_LEAD_SEC;
                }

                const isFirstBlock = segment.startTime === null;
                const horizon = this.context.currentTime + LOOKAHEAD_SEC;
                if (!isFirstBlock && this.cursorTime > horizon) {
                    break;
                }

                const block = await segment.reader.readBlock();
                if (this.isStale(generation)) {
                    return;
                }

                if (!block) {
                    segment.completed = true;
                    const next = this.segments[this.segments.indexOf(segment) + 1];
                    if (next) {
                        this.cursorSegment = next;
                        this.cursorTime = segment.endTime ?? this.cursorTime;
                    }
                    break;
                }

                const skipFrames = isFirstBlock
                    ? Math.max(0, segment.startFrame - block.frameOffset)
                    : 0;
                const offsetSec = skipFrames / block.sampleRate;
                const when = Math.max(this.cursorTime, this.context.currentTime + 0.015);

                const source = this.scheduleBlock(segment, block, when, offsetSec);
                if (!source) {
                    continue;
                }

                const remainingFrames = Math.max(0, block.frames - skipFrames);
                const blockDuration = remainingFrames / block.sampleRate / this.rate;
                const endTime = when + blockDuration;
                segment.startTime ??= when;
                segment.endTime = Math.max(segment.endTime ?? endTime, endTime);
                segment.startFrame = block.frameOffset + skipFrames;
                this.cursorTime = endTime;

                const reachesEnd =
                    segment.reader.durationFrames > 0 &&
                    block.frameOffset + block.frames >= segment.reader.durationFrames;
                if (reachesEnd) {
                    segment.completed = true;
                    const next = this.segments[this.segments.indexOf(segment) + 1];
                    if (next) {
                        this.cursorSegment = next;
                        this.cursorTime = segment.endTime;
                    } else if (this.loopOne) {
                        this.scheduleLoopClone(segment);
                    }
                }
            }
        } catch (error) {
            if (!this.isStale(generation)) {
                this.callbacks.onError?.(error, this.cursorSegment?.track.key ?? '');
            }
        } finally {
            this.scheduleLock = false;
        }
    }

    private scheduleBlock(
        segment: Segment,
        block: PcmBlock,
        when: number,
        offsetSec: number,
    ): AudioBufferSourceNode | null {
        try {
            const buffer = this.context.createBuffer(block.channels, block.frames, block.sampleRate);
            for (let channel = 0; channel < block.channels; channel++) {
                const data = block.planes[channel];
                if (data && data.length === block.frames) {
                    buffer.getChannelData(channel).set(data);
                }
            }

            const source = this.context.createBufferSource();
            source.buffer = buffer;
            source.playbackRate.value = this.rate;
            source.connect(this.master);
            source.onended = () => {
                segment.sources.delete(source);
                try {
                    source.disconnect();
                } catch {
                    // Already disconnected.
                }
            };

            segment.sources.add(source);
            source.start(when, offsetSec);
            return source;
        } catch (error) {
            this.callbacks.onError?.(error, segment.track.key);
            return null;
        }
    }

    private emitPosition(force = false): void {
        const now = performance.now();
        if (!force && now - this.lastPositionEmitAt < POSITION_EMIT_INTERVAL_MS) {
            return;
        }
        this.lastPositionEmitAt = now;

        const segment = this.findAudibleSegment() ?? this.cursorSegment;
        if (!segment?.reader || segment.startTime === null) {
            return;
        }

        const sampleRate = segment.reader.sampleRate;
        const duration = segment.reader.durationFrames / sampleRate || segment.track.durationSec || 0;
        const seconds = clamp(
            segment.startFrame / sampleRate + (this.context.currentTime - segment.startTime) * this.rate,
            0,
            duration || Number.MAX_SAFE_INTEGER,
        );

        this.callbacks.onPosition?.({ key: segment.track.key, seconds, duration });
        this.checkBoundary();
    }

    private checkBoundary(): void {
        // A pause confirmed at/near the boundary wins over the automatic queue advance.
        if (this.paused) {
            return;
        }

        const now = this.context.currentTime;
        for (const segment of this.segments) {
            if (segment.boundaryEmitted || segment.endTime === null || now < segment.endTime - 0.001) {
                continue;
            }

            segment.boundaryEmitted = true;
            const index = this.segments.indexOf(segment);
            const next = this.segments[index + 1] ?? null;
            if (next) {
                this.callbacks.onBoundary?.({
                    fromKey: segment.track.key,
                    toKey: next.track.key,
                    atContextTime: now,
                });
                this.promoteSegment(next);
            } else {
                this.callbacks.onEnded?.(segment.track.key);
            }
        }
    }

    private findAudibleSegment(): Segment | null {
        const now = this.context.currentTime;
        return (
            this.segments.find(
                (segment) =>
                    segment.startTime !== null &&
                    segment.endTime !== null &&
                    now >= segment.startTime - 0.002 &&
                    now <= segment.endTime + 0.002,
            ) ?? null
        );
    }

    private promoteSegment(segment: Segment): void {
        const index = this.segments.indexOf(segment);
        if (index > 0) {
            const completed = this.segments.splice(0, index);
            for (const oldSegment of completed) {
                this.teardownSegment(oldSegment);
            }
        }
        this.cursorSegment = segment;
    }

    private removeSegment(segment: Segment): void {
        this.teardownSegment(segment);
        const index = this.segments.indexOf(segment);
        if (index !== -1) {
            this.segments.splice(index, 1);
        }
        if (this.cursorSegment === segment) {
            this.cursorSegment = this.segments[0] ?? null;
            this.cursorTime = null;
        }
    }

    private teardownSegments(): void {
        for (const segment of this.segments) {
            this.teardownSegment(segment);
        }
    }

    private teardownSegment(segment: Segment): void {
        for (const source of segment.sources) {
            source.onended = null;
            try {
                source.stop();
            } catch {
                // Already stopped or never started.
            }
            try {
                source.disconnect();
            } catch {
                // Already disconnected.
            }
        }
        segment.sources.clear();
        segment.reader?.cancel();
        segment.reader = null;
    }

    private isStale(generation: number): boolean {
        return this.disposed || generation !== this.generation;
    }
}
