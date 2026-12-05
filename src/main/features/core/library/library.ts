import { constants, promises as fs } from 'fs';
import path from 'path';

import { coerceYear, parsePartialIsoDateFromApi } from '/@/shared/api/partial-iso-date';

const AUDIO_EXTENSIONS = new Set([
    '.aac',
    '.aiff',
    '.alac',
    '.ape',
    '.dsf',
    '.flac',
    '.m4a',
    '.mp3',
    '.ogg',
    '.opus',
    '.wav',
    '.wma',
]);

const DEFAULT_BATCH_SIZE = 50;

export type LibrarySong = {
    album: string;
    artist: string;
    duration: null | number;
    genre: null | string;
    id: string;
    path: string;
    releaseDate: null | string;
    releaseYear: null | number;
    title: string;
    updatedAt: string;
};

export type LibraryFilter = {
    artist?: string;
    genre?: string;
    releaseDate?: string;
    releaseYear?: number;
    text?: string;
};

export type LibraryQueryResult = {
    songs: LibrarySong[];
    version: number;
};

export type QuarantineReason = 'invalid-date' | 'invalid-metadata' | 'unreadable';

export type QuarantineEntry = {
    attempts: number;
    detail: string;
    firstSeenAt: string;
    id: string;
    lastAttemptAt: string;
    path: string;
    rawValue: null | string;
    reason: QuarantineReason;
    retryable: true;
};

export type RetryQuarantineResult = {
    recovered: LibrarySong[];
    retried: number;
    stillQuarantined: QuarantineEntry[];
    version: number;
};

export type ScanBatchRecord = {
    added: number;
    fileCount: number;
    index: number;
    quarantined: number;
    removed: number;
    status: 'committed';
    updated: number;
    version: number;
};

export type ScanRecord = {
    added: number;
    batches: ScanBatchRecord[];
    finishedAt: null | string;
    id: number;
    quarantined: number;
    removed: number;
    root: string;
    scanned: number;
    startVersion: number;
    startedAt: string;
    status: 'completed' | 'failed' | 'interrupted' | 'running';
    updated: number;
    version: number;
};

export type ScanOptions = {
    batchSize?: number;
    onBatch?: (batch: ScanBatchRecord, scan: ScanRecord) => void;
    signal?: AbortSignal;
};

type MetadataReadResult =
    | {
          ok: false;
          detail: string;
          rawValue: null | string;
          reason: QuarantineReason;
      }
    | {
          ok: true;
          song: LibrarySong;
      };

type QuarantineInput = {
    detail: string;
    path: string;
    rawValue: null | string;
    reason: QuarantineReason;
};

type BatchResult = {
    aborted: boolean;
    added: number;
    quarantine: QuarantineInput[];
    recovered: string[];
    removeIds: string[];
    songs: LibrarySong[];
    updated: number;
};

type SearchIndex = Map<string, Set<string>>;

type PublishedState = {
    searchIndex: SearchIndex;
    songById: Map<string, LibrarySong>;
    songs: LibrarySong[];
    version: number;
};

export class StaleLibraryVersionError extends Error {
    constructor(expected: number, actual: number) {
        super(`Library version ${expected} is stale; current version is ${actual}`);
        this.name = 'StaleLibraryVersionError';
    }
}

const asNumber = (value: unknown): null | number => {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
    }

    if (typeof value === 'string' && value.trim()) {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : null;
    }

    return null;
};

const asString = (value: unknown): null | string => {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
};

const cloneSong = (song: LibrarySong): LibrarySong => ({ ...song });

const cloneScanRecord = (record: ScanRecord): ScanRecord => ({
    ...record,
    batches: record.batches.map((batch) => ({ ...batch })),
});

const tokenize = (value: string): string[] => {
    return value
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean);
};

const buildSearchIndex = (songs: LibrarySong[]): SearchIndex => {
    const index: SearchIndex = new Map();
    for (const song of songs) {
        const text = [
            song.title,
            song.artist,
            song.album,
            song.genre ?? '',
            song.releaseDate ?? '',
            song.releaseYear === null ? '' : String(song.releaseYear),
        ].join(' ');

        for (const token of tokenize(text)) {
            const ids = index.get(token) ?? new Set<string>();
            ids.add(song.id);
            index.set(token, ids);
        }
    }

    return index;
};

const listAudioFiles = async (root: string): Promise<string[]> => {
    const files: string[] = [];

    const visit = async (dir: string): Promise<void> => {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (!entry.name.startsWith('.')) {
                    await visit(fullPath);
                }
            } else if (
                entry.isFile() &&
                AUDIO_EXTENSIONS.has(path.extname(entry.name).toLowerCase())
            ) {
                files.push(fullPath);
            }
        }
    };

    await visit(root);
    return files.sort((a, b) => a.localeCompare(b));
};

export type LibraryOptions = {
    now?: () => Date;
    root: string;
};

export class Library {
    readonly root: string;

    private activeScan: null | ScanRecord = null;
    private readonly now: () => Date;
    private published: PublishedState = {
        searchIndex: new Map(),
        songById: new Map(),
        songs: [],
        version: 0,
    };
    private quarantine = new Map<string, QuarantineEntry>();
    private scanId = 0;
    private scans: ScanRecord[] = [];

    constructor(options: LibraryOptions) {
        this.root = options.root;
        this.now = options.now ?? (() => new Date());
    }

    get version(): number {
        return this.published.version;
    }

    getSongs(expectedVersion?: number): LibraryQueryResult {
        this.assertVersion(expectedVersion);
        return {
            songs: this.published.songs.map(cloneSong),
            version: this.published.version,
        };
    }

    filterSongs(filter: LibraryFilter, expectedVersion?: number): LibraryQueryResult {
        this.assertVersion(expectedVersion);
        const textTokens = filter.text ? tokenize(filter.text) : [];

        const songs = this.published.songs.filter((song) => {
            if (filter.releaseDate && song.releaseDate !== filter.releaseDate) {
                return false;
            }

            if (filter.releaseYear !== undefined && song.releaseYear !== filter.releaseYear) {
                return false;
            }

            if (filter.artist && !song.artist.toLowerCase().includes(filter.artist.toLowerCase())) {
                return false;
            }

            if (
                filter.genre &&
                !(song.genre ?? '').toLowerCase().includes(filter.genre.toLowerCase())
            ) {
                return false;
            }

            if (textTokens.length) {
                const songTokens = tokenize(
                    [song.title, song.artist, song.album, song.genre ?? ''].join(' '),
                );
                if (!textTokens.every((token) => songTokens.includes(token))) {
                    return false;
                }
            }

            return true;
        });

        return {
            songs: songs.map(cloneSong),
            version: this.published.version,
        };
    }

    searchSongs(query: string, expectedVersion?: number): LibraryQueryResult {
        this.assertVersion(expectedVersion);
        const tokens = tokenize(query);
        if (!tokens.length) {
            return { songs: [], version: this.published.version };
        }

        const ids = this.matchTokenIds(tokens);
        const songs = this.published.songs.filter((song) => ids.has(song.id));
        return {
            songs: songs.map(cloneSong),
            version: this.published.version,
        };
    }

    getScanRecords(): ScanRecord[] {
        return this.scans.map(cloneScanRecord);
    }

    getQuarantine(): QuarantineEntry[] {
        return [...this.quarantine.values()].map((entry) => ({ ...entry }));
    }

    async retryQuarantine(): Promise<RetryQuarantineResult> {
        if (this.activeScan) {
            throw new Error('Cannot retry quarantined metadata while a scan is running');
        }

        const entries = [...this.quarantine.values()];
        const recovered: LibrarySong[] = [];
        const stillQuarantined: QuarantineEntry[] = [];

        for (const entry of entries) {
            const result = await this.readSong(entry.path);
            if (result.ok) {
                this.quarantine.delete(entry.path);
                recovered.push(result.song);
            } else {
                stillQuarantined.push(
                    this.upsertQuarantine({
                        detail: result.detail,
                        path: entry.path,
                        rawValue: result.rawValue,
                        reason: result.reason,
                    }),
                );
            }
        }

        let version = this.published.version;
        if (recovered.length) {
            version = this.publish((songs) => {
                for (const song of recovered) {
                    songs.set(song.id, song);
                }
            });
        }

        return {
            recovered: recovered.map(cloneSong),
            retried: entries.length,
            stillQuarantined,
            version,
        };
    }

    async scan(options: ScanOptions = {}): Promise<ScanRecord> {
        if (this.activeScan) {
            throw new Error('A library scan is already running');
        }

        const batchSize = Math.max(1, Math.floor(options.batchSize ?? DEFAULT_BATCH_SIZE));
        const record: ScanRecord = {
            added: 0,
            batches: [],
            finishedAt: null,
            id: this.scanId++,
            quarantined: 0,
            removed: 0,
            root: this.root,
            scanned: 0,
            startVersion: this.published.version,
            startedAt: this.now().toISOString(),
            status: 'running',
            updated: 0,
            version: this.published.version,
        };

        this.scans.push(record);
        this.activeScan = record;
        let interrupted = false;

        try {
            const files = await listAudioFiles(this.root);
            const fileSet = new Set(files);
            const removedAtStart: string[] = [];
            const startVersion = this.publish((songs) => {
                for (const song of [...songs.values()]) {
                    if (!fileSet.has(song.path)) {
                        songs.delete(song.id);
                        removedAtStart.push(song.id);
                    }
                }
            });

            record.startVersion = startVersion;
            record.removed += removedAtStart.length;
            record.version = startVersion;

            let batchIndex = 0;
            for (let offset = 0; offset < files.length; offset += batchSize) {
                if (options.signal?.aborted) {
                    interrupted = true;
                    break;
                }

                const chunk = files.slice(offset, offset + batchSize);
                const result = await this.processBatch(chunk, options.signal);
                if (result.aborted) {
                    interrupted = true;
                    break;
                }

                for (const entry of result.quarantine) {
                    this.upsertQuarantine(entry);
                }
                for (const filePath of result.recovered) {
                    this.quarantine.delete(filePath);
                }

                const version = this.publish((songs) => {
                    for (const song of result.songs) {
                        songs.set(song.id, song);
                    }
                    for (const id of result.removeIds) {
                        songs.delete(id);
                    }
                });

                const batch: ScanBatchRecord = {
                    added: result.added,
                    fileCount: chunk.length,
                    index: batchIndex++,
                    quarantined: result.quarantine.length,
                    removed: result.removeIds.length,
                    status: 'committed',
                    updated: result.updated,
                    version,
                };

                record.batches.push(batch);
                record.added += batch.added;
                record.updated += batch.updated;
                record.removed += batch.removed;
                record.quarantined += batch.quarantined;
                record.scanned += chunk.length;
                record.version = version;
                options.onBatch?.(batch, cloneScanRecord(record));
            }

            const reconciled = await this.reconcileMissingSources();
            record.removed += reconciled.count;
            if (reconciled.version !== null) {
                record.version = reconciled.version;
            }

            record.status = interrupted ? 'interrupted' : 'completed';
        } catch (error) {
            record.status = 'failed';
            throw error;
        } finally {
            record.finishedAt = this.now().toISOString();
            this.activeScan = null;
        }

        return cloneScanRecord(record);
    }

    private assertVersion(expectedVersion?: number): void {
        if (expectedVersion !== undefined && expectedVersion !== this.published.version) {
            throw new StaleLibraryVersionError(expectedVersion, this.published.version);
        }
    }

    private matchTokenIds(tokens: string[]): Set<string> {
        let matched: null | Set<string> = null;

        for (const token of tokens) {
            const ids = this.published.searchIndex.get(token);
            if (!ids) {
                return new Set();
            }

            if (matched === null) {
                matched = new Set(ids);
            } else {
                const current: Set<string> = matched;
                matched = new Set([...current].filter((id) => ids.has(id)));
            }
        }

        return matched ?? new Set();
    }

    private async processBatch(files: string[], signal?: AbortSignal): Promise<BatchResult> {
        const added: string[] = [];
        const quarantine: QuarantineInput[] = [];
        const recovered: string[] = [];
        const removeIds: string[] = [];
        const songs: LibrarySong[] = [];
        const updated: string[] = [];

        for (const filePath of files) {
            if (signal?.aborted) {
                return {
                    aborted: true,
                    added: 0,
                    quarantine: [],
                    recovered: [],
                    removeIds: [],
                    songs: [],
                    updated: 0,
                };
            }

            const result = await this.readSong(filePath);
            if (result.ok) {
                songs.push(result.song);
                if (this.quarantine.has(filePath)) {
                    recovered.push(filePath);
                }
                if (this.published.songById.has(filePath)) {
                    updated.push(filePath);
                } else {
                    added.push(filePath);
                }
            } else {
                quarantine.push({
                    detail: result.detail,
                    path: filePath,
                    rawValue: result.rawValue,
                    reason: result.reason,
                });
                if (this.published.songById.has(filePath)) {
                    removeIds.push(filePath);
                }
            }
        }

        return {
            aborted: false,
            added: added.length,
            quarantine,
            recovered,
            removeIds,
            songs,
            updated: updated.length,
        };
    }

    private publish(mutate: (songs: Map<string, LibrarySong>) => void): number {
        const next = new Map(this.published.songById);
        mutate(next);

        const songs = [...next.values()].sort(
            (a, b) => a.path.localeCompare(b.path) || a.id.localeCompare(b.id),
        );
        const songById = new Map(songs.map((song) => [song.id, song]));
        const version = this.published.version + 1;

        this.published = {
            searchIndex: buildSearchIndex(songs),
            songById,
            songs,
            version,
        };

        return version;
    }

    private async readSong(filePath: string): Promise<MetadataReadResult> {
        try {
            await fs.access(filePath, constants.F_OK);
        } catch {
            return {
                detail: 'Source file not found',
                ok: false,
                rawValue: null,
                reason: 'unreadable',
            };
        }

        // Metadata provider for the library scanner. Audio-tag extraction belongs here too.
        const sidecarPath = `${filePath}.meta.json`;
        let sidecar: null | string = null;
        try {
            sidecar = await fs.readFile(sidecarPath, 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                return {
                    detail: error instanceof Error ? error.message : String(error),
                    ok: false,
                    rawValue: null,
                    reason: 'unreadable',
                };
            }
        }

        let metadata: Record<string, unknown> = {};
        if (sidecar !== null) {
            try {
                const parsed: unknown = JSON.parse(sidecar);
                if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
                    throw new Error('Sidecar metadata must be a JSON object');
                }
                metadata = parsed as Record<string, unknown>;
            } catch (error) {
                return {
                    detail: error instanceof Error ? error.message : String(error),
                    ok: false,
                    rawValue: sidecar.slice(0, 200),
                    reason: 'invalid-metadata',
                };
            }
        }

        const rawDate =
            asString(metadata.releaseDate) ??
            asString(metadata.date) ??
            asString(metadata.originalDate);
        let releaseDate: null | string = null;
        let releaseYear =
            coerceYear(asNumber(metadata.releaseYear)) ?? coerceYear(asNumber(metadata.year));

        if (rawDate !== null) {
            const parsed = parsePartialIsoDateFromApi(rawDate);
            if (!parsed.date) {
                return {
                    detail: `Invalid release date "${rawDate}"`,
                    ok: false,
                    rawValue: rawDate,
                    reason: 'invalid-date',
                };
            }
            releaseDate = parsed.date;
            releaseYear = parsed.year;
        }

        return {
            ok: true,
            song: {
                album: asString(metadata.album) ?? 'Unknown Album',
                artist: asString(metadata.artist) ?? 'Unknown Artist',
                duration: asNumber(metadata.duration),
                genre: asString(metadata.genre),
                id: filePath,
                path: filePath,
                releaseDate,
                releaseYear,
                title: asString(metadata.title) ?? path.basename(filePath, path.extname(filePath)),
                updatedAt: this.now().toISOString(),
            },
        };
    }

    private async reconcileMissingSources(): Promise<{ count: number; version: null | number }> {
        const missing: string[] = [];

        await Promise.all(
            this.published.songs.map(async (song) => {
                try {
                    await fs.access(song.path, constants.F_OK);
                } catch {
                    missing.push(song.id);
                }
            }),
        );

        if (!missing.length) {
            return { count: 0, version: null };
        }

        const version = this.publish((songs) => {
            for (const id of missing) {
                songs.delete(id);
            }
        });

        return { count: missing.length, version };
    }

    private upsertQuarantine(input: QuarantineInput): QuarantineEntry {
        const existing = this.quarantine.get(input.path);
        const now = this.now().toISOString();
        const entry: QuarantineEntry = {
            attempts: (existing?.attempts ?? 0) + 1,
            detail: input.detail,
            firstSeenAt: existing?.firstSeenAt ?? now,
            id: input.path,
            lastAttemptAt: now,
            path: input.path,
            rawValue: input.rawValue,
            reason: input.reason,
            retryable: true,
        };
        this.quarantine.set(input.path, entry);
        return entry;
    }
}
