import type { Song } from '/@/shared/types/domain-types';

export type PlaylistSyncStatus =
    | 'cancelled'
    | 'completed'
    | 'failed'
    | 'interrupted'
    | 'running';

export type PlaylistSyncMode = 'merge' | 'replace';

export type PlaylistSyncSnapshot<TTrack> = {
    tracks: TTrack[];
    version: number;
};

/**
 * A stable page from one remote playlist. `batchId` is the idempotency key:
 * replaying a batch that was already applied is a no-op.
 */
export type RemotePlaylistBatch<TTrack> = {
    batchId: string;
    items: TTrack[];
    serverId: string;
    sourcePlaylistId: string;
};

export type PlaylistBatchRecord = {
    accepted: number;
    batchId: string;
    duplicates: number;
    replayed: boolean;
    serverId: string;
    sourcePlaylistId: string;
    trackCount: number;
};

export type PlaylistSyncRecord = {
    batches: PlaylistBatchRecord[];
    committedVersion: number;
    error: null | string;
    finishedAt: null | string;
    id: string;
    playlistId: string;
    previousTrackCount: number;
    snapshotVersion: number;
    startedAt: string;
    status: PlaylistSyncStatus;
    trackCount: number;
};

export type PlaylistSyncApplyResult = {
    accepted: number;
    duplicates: number;
    replayed: boolean;
};

/**
 * Stable identity for a playlist track.
 *
 * A MusicBrainz recording id is shared by mirror servers and de-duplicates the
 * same recording across a two-server merge. Otherwise the server id is part of
 * the key because local track ids are only unique within one server.
 */
export const getPlaylistTrackIdentity = (song: Song): string => {
    const mbzRecordingId = song.mbzRecordingId?.trim();
    const mbzTrackId = song.mbzTrackId?.trim();

    if (mbzRecordingId) {
        return `mbz::recording::${mbzRecordingId}`;
    }

    if (mbzTrackId) {
        return `mbz::track::${mbzTrackId}`;
    }

    return `${song._serverId}::track::${song.id}`;
};

export type PlaylistSyncTransactionOptions<TTrack> = {
    /** Used to keep the committed playlist isolated from caller-owned objects. */
    cloneTrack?: (track: TTrack) => TTrack;
    id?: string;
    /** Return the stable identity used to de-duplicate retried batches. */
    identify: (track: TTrack) => string;
    /**
     * `replace` stages an empty playlist (save-and-replace semantics).
     * `merge` starts from the committed playlist and appends new identities.
     */
    mode?: PlaylistSyncMode;
    now?: () => Date;
    playlistId?: string;
    snapshot: PlaylistSyncSnapshot<TTrack>;
};

let syncSequence = 0;

const createSyncId = (playlistId: string, now: Date): string =>
    `${playlistId}:${now.getTime()}:${syncSequence++}`;

const cloneRecord = (record: PlaylistSyncRecord): PlaylistSyncRecord => ({
    ...record,
    batches: record.batches.map((batch) => ({ ...batch })),
});

/**
 * A staging transaction for one playlist sync run.
 *
 * Remote batches are appended to staging, never to the visible playlist. The
 * visible playlist is only replaced by {@link commit}; {@link abort} (or a
 * network failure) leaves the previous playlist untouched. Batch ids and track
 * identities make retries idempotent.
 */
export class PlaylistSyncTransaction<TTrack = Song> {
    readonly id: string;

    private readonly appliedBatchKeys = new Set<string>();
    private readonly batchRecords: PlaylistBatchRecord[] = [];
    private readonly cloneTrack: (track: TTrack) => TTrack;
    private readonly identify: (track: TTrack) => string;
    private readonly mode: PlaylistSyncMode;
    private readonly now: () => Date;
    private readonly originalTracks: TTrack[];
    private readonly originalVersion: number;
    private readonly playlistId: string;
    private readonly seenTrackIds = new Set<string>();
    private readonly startedAt: string;

    private committedTracks: TTrack[];
    private committedVersion: number;
    private error: null | string = null;
    private finishedAt: null | string = null;
    private stagingTracks: TTrack[] = [];
    private status: PlaylistSyncStatus = 'running';

    constructor(options: PlaylistSyncTransactionOptions<TTrack>) {
        const { cloneTrack, id, identify, mode, now, playlistId, snapshot } = options;
        const clock = now ?? (() => new Date());

        this.cloneTrack = cloneTrack ?? ((track) => track);
        this.identify = identify;
        this.mode = mode ?? 'replace';
        this.now = clock;
        this.playlistId = playlistId ?? '';
        this.id = id ?? createSyncId(this.playlistId, clock());
        this.originalTracks = [...snapshot.tracks];
        this.originalVersion = snapshot.version;
        this.committedTracks = [...snapshot.tracks];
        this.committedVersion = snapshot.version;
        this.startedAt = clock().toISOString();

        if (this.mode === 'merge') {
            this.stagingTracks = this.originalTracks.map((track) => this.cloneTrack(track));
            for (const track of this.stagingTracks) {
                this.seenTrackIds.add(this.identify(track));
            }
        }
    }

    get isRunning(): boolean {
        return this.status === 'running';
    }

    /** The committed (visible) playlist. Staging is never exposed here. */
    get tracks(): TTrack[] {
        return [...this.committedTracks];
    }

    get version(): number {
        return this.committedVersion;
    }

    get record(): PlaylistSyncRecord {
        return cloneRecord({
            batches: this.batchRecords,
            committedVersion: this.committedVersion,
            error: this.error,
            finishedAt: this.finishedAt,
            id: this.id,
            playlistId: this.playlistId,
            previousTrackCount: this.originalTracks.length,
            snapshotVersion: this.originalVersion,
            startedAt: this.startedAt,
            status: this.status,
            trackCount: this.committedTracks.length,
        });
    }

    applyBatch(batch: RemotePlaylistBatch<TTrack>): PlaylistSyncApplyResult {
        this.assertRunning();

        const batchKey = `${batch.serverId}::${batch.sourcePlaylistId}::${batch.batchId}`;

        if (this.appliedBatchKeys.has(batchKey)) {
            this.batchRecords.push({
                accepted: 0,
                batchId: batch.batchId,
                duplicates: 0,
                replayed: true,
                serverId: batch.serverId,
                sourcePlaylistId: batch.sourcePlaylistId,
                trackCount: batch.items.length,
            });

            return { accepted: 0, duplicates: 0, replayed: true };
        }

        let accepted = 0;
        let duplicates = 0;

        for (const item of batch.items) {
            const identity = this.identify(item);

            if (this.seenTrackIds.has(identity)) {
                duplicates += 1;
                continue;
            }

            this.seenTrackIds.add(identity);
            this.stagingTracks.push(this.cloneTrack(item));
            accepted += 1;
        }

        this.appliedBatchKeys.add(batchKey);
        this.batchRecords.push({
            accepted,
            batchId: batch.batchId,
            duplicates,
            replayed: false,
            serverId: batch.serverId,
            sourcePlaylistId: batch.sourcePlaylistId,
            trackCount: batch.items.length,
        });

        return { accepted, duplicates, replayed: false };
    }

    commit(): PlaylistSyncRecord {
        this.assertRunning();
        this.committedTracks = [...this.stagingTracks];
        this.committedVersion = this.originalVersion + 1;
        this.finishedAt = this.now().toISOString();
        this.status = 'completed';
        return this.record;
    }

    abort(
        reason: Exclude<PlaylistSyncStatus, 'completed' | 'running'> = 'cancelled',
        error?: string,
    ): PlaylistSyncRecord {
        if (!this.isRunning) {
            return this.record;
        }

        this.stagingTracks = [];
        this.committedTracks = [...this.originalTracks];
        this.committedVersion = this.originalVersion;
        this.status = reason;
        this.error = error ?? null;
        this.finishedAt = this.now().toISOString();
        return this.record;
    }

    cancel(error?: string): PlaylistSyncRecord {
        return this.abort('cancelled', error);
    }

    fail(error: string): PlaylistSyncRecord {
        return this.abort('failed', error);
    }

    interrupt(error?: string): PlaylistSyncRecord {
        return this.abort('interrupted', error);
    }

    private assertRunning(): void {
        if (!this.isRunning) {
            throw new Error(`Playlist sync transaction ${this.id} is already ${this.status}`);
        }
    }
}

export type PlaylistSyncManagerOptions<TTrack> = Omit<
    PlaylistSyncTransactionOptions<TTrack>,
    'id' | 'snapshot'
>;

/**
 * Owns the committed playlist plus the sync history. Interrupted/failed runs
 * are recorded without replacing the committed playlist.
 */
export class PlaylistSyncManager<TTrack = Song> {
    private readonly options: PlaylistSyncManagerOptions<TTrack>;
    private readonly records: PlaylistSyncRecord[] = [];
    private playlist: PlaylistSyncSnapshot<TTrack>;

    constructor(
        initial: PlaylistSyncSnapshot<TTrack>,
        options: PlaylistSyncManagerOptions<TTrack>,
    ) {
        this.playlist = { tracks: [...initial.tracks], version: initial.version };
        this.options = options;
    }

    get snapshot(): PlaylistSyncSnapshot<TTrack> {
        return { tracks: [...this.playlist.tracks], version: this.playlist.version };
    }

    get syncRecords(): PlaylistSyncRecord[] {
        return this.records.map(cloneRecord);
    }

    begin(playlistId?: string, mode?: PlaylistSyncMode): PlaylistSyncTransaction<TTrack> {
        return new PlaylistSyncTransaction({
            ...this.options,
            mode: mode ?? this.options.mode,
            playlistId: playlistId ?? this.options.playlistId,
            snapshot: this.snapshot,
        });
    }

    commit(transaction: PlaylistSyncTransaction<TTrack>): PlaylistSyncRecord {
        const record = transaction.commit();
        this.playlist = { tracks: transaction.tracks, version: transaction.version };
        return this.record(record);
    }

    abort(
        transaction: PlaylistSyncTransaction<TTrack>,
        reason: Exclude<PlaylistSyncStatus, 'completed' | 'running'> = 'cancelled',
        error?: string,
    ): PlaylistSyncRecord {
        return this.record(transaction.abort(reason, error));
    }

    private record(record: PlaylistSyncRecord): PlaylistSyncRecord {
        this.records.unshift(record);
        this.records.splice(50);
        return cloneRecord(record);
    }
}
