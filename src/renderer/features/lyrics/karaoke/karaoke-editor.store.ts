import { nanoid } from 'nanoid';
import { useSyncExternalStore } from 'react';

import {
    buildKaraokeBoundaries,
    createKaraokeDraft,
    createKaraokePublishedVersion,
    getKaraokeSongRef,
    KARAOKE_EDITOR_STORAGE_KEY,
    KARAOKE_EDITOR_SCHEMA_VERSION,
    parseKaraokeBatchInput,
    parseKaraokeEditorStore,
    updateKaraokeWord,
    type KaraokeDraft,
    type KaraokeEditorRecord,
    type KaraokeEditorStore,
    type KaraokeSongRef,
    type KaraokeWordLocation,
} from './karaoke-document';
import type { QueueSong } from '/@/shared/types/domain-types';

const KARAOKE_EDITOR_EVENT = 'feishin:karaoke-editor-changed';

let cache: KaraokeEditorStore | null = null;

const readStore = (): KaraokeEditorStore => {
    if (cache) {
        return cache;
    }

    try {
        cache = parseKaraokeEditorStore(window.localStorage.getItem(KARAOKE_EDITOR_STORAGE_KEY));
    } catch {
        cache = {};
    }

    return cache;
};

const emitChange = (key?: string): void => {
    window.dispatchEvent(new CustomEvent(KARAOKE_EDITOR_EVENT, { detail: { key } }));
};

const writeStore = (store: KaraokeEditorStore): void => {
    cache = store;
    try {
        window.localStorage.setItem(KARAOKE_EDITOR_STORAGE_KEY, JSON.stringify(store));
    } catch {
        // Storage can be full or blocked in privacy mode. The in-memory cache
        // still keeps the current session consistent; reload loses the draft.
    }
    emitChange();
};

export const subscribeKaraokeEditor = (callback: () => void): (() => void) => {
    window.addEventListener(KARAOKE_EDITOR_EVENT, callback);
    window.addEventListener('storage', callback);

    return () => {
        window.removeEventListener(KARAOKE_EDITOR_EVENT, callback);
        window.removeEventListener('storage', callback);
    };
};

export const getKaraokeEditorRecordSnapshot = (key: string): KaraokeEditorRecord | null =>
    readStore()[key] ?? null;

export const useKaraokeEditorRecord = (
    key: null | string | undefined,
): KaraokeEditorRecord | null =>
    useSyncExternalStore(
        subscribeKaraokeEditor,
        () => (key ? getKaraokeEditorRecordSnapshot(key) : null),
        () => null,
    );

const songRefFromSong = (song: QueueSong | KaraokeSongRef): KaraokeSongRef =>
    'songId' in song ? song : getKaraokeSongRef(song);

const emptyRecord = (song: KaraokeSongRef): KaraokeEditorRecord => ({
    draft: null,
    published: null,
    schemaVersion: KARAOKE_EDITOR_SCHEMA_VERSION,
    song,
    updatedAt: new Date().toISOString(),
});

const mutateRecord = (
    key: string,
    song: QueueSong | KaraokeSongRef,
    produce: (record: KaraokeEditorRecord) => KaraokeEditorRecord,
): KaraokeEditorRecord => {
    const store = readStore();
    const songRef = songRefFromSong(song);
    const current = store[key] ?? emptyRecord(songRef);
    const nextRecord = produce({ ...current, song: songRef });
    const nextStore: KaraokeEditorStore = { ...store, [key]: nextRecord };

    writeStore(nextStore);
    return nextRecord;
};

export const importKaraokeBatch = (
    key: string,
    song: QueueSong | KaraokeSongRef,
    input: string,
): KaraokeDraft => {
    const batch = parseKaraokeBatchInput(input);
    const now = new Date().toISOString();

    const record = mutateRecord(key, song, (current) => ({
        ...current,
        draft: createKaraokeDraft(
            batch.lyrics,
            batch.offsetMs,
            current.published?.version ?? null,
            now,
        ),
        updatedAt: now,
    }));

    return record.draft as KaraokeDraft;
};

export const updateKaraokeDraftOffset = (key: string, offsetMs: number): void => {
    if (!Number.isFinite(offsetMs)) {
        return;
    }

    mutateRecord(
        key,
        readStore()[key]?.song ??
            emptyRecord({
                artist: null,
                songId: key.split('::').pop() || key,
                serverId: key.split('::')[0] || 'local',
                title: key,
            }).song,
        (current) => {
            if (!current.draft) {
                return current;
            }

            const draft: KaraokeDraft = {
                ...current.draft,
                offsetMs,
                updatedAt: new Date().toISOString(),
                ...buildKaraokeBoundaries(current.draft.lyrics, offsetMs),
            };

            return { ...current, draft, updatedAt: draft.updatedAt };
        },
    );
};

export const updateKaraokeDraftWord = (
    key: string,
    location: KaraokeWordLocation,
    patch: { endMs?: number; startMs?: number; text?: string },
): void => {
    mutateRecord(
        key,
        readStore()[key]?.song ??
            emptyRecord({
                artist: null,
                songId: key.split('::').pop() || key,
                serverId: key.split('::')[0] || 'local',
                title: key,
            }).song,
        (current) => {
            if (!current.draft) {
                return current;
            }

            const lyrics = updateKaraokeWord(current.draft.lyrics, location, patch);
            const draft: KaraokeDraft = {
                ...current.draft,
                lyrics,
                updatedAt: new Date().toISOString(),
                ...buildKaraokeBoundaries(lyrics, current.draft.offsetMs),
            };

            return { ...current, draft, updatedAt: draft.updatedAt };
        },
    );
};

export const publishKaraokeDraft = (key: string): KaraokeEditorRecord | null => {
    const current = readStore()[key];
    if (!current?.draft) {
        return null;
    }

    const publishedAt = new Date().toISOString();
    const published = createKaraokePublishedVersion(
        current.draft,
        (current.published?.version ?? 0) + 1,
        nanoid(),
        publishedAt,
    );

    const nextRecord: KaraokeEditorRecord = {
        ...current,
        draft: null,
        published,
        updatedAt: publishedAt,
    };

    writeStore({ ...readStore(), [key]: nextRecord });
    return nextRecord;
};

export const discardKaraokeDraft = (key: string): void => {
    mutateRecord(
        key,
        readStore()[key]?.song ??
            emptyRecord({
                artist: null,
                songId: key.split('::').pop() || key,
                serverId: key.split('::')[0] || 'local',
                title: key,
            }).song,
        (current) => ({ ...current, draft: null, updatedAt: new Date().toISOString() }),
    );
};

export const clearKaraokeEditorRecord = (key: string): void => {
    const store = readStore();
    if (!(key in store)) {
        return;
    }

    const nextStore = { ...store };
    delete nextStore[key];
    writeStore(nextStore);
};

// Test/verification helper: reload the persisted document without reading the
// module cache. The UI always uses the reactive hook above.
export const reloadKaraokeEditorStoreForVerification = (): KaraokeEditorStore => {
    cache = parseKaraokeEditorStore(window.localStorage.getItem(KARAOKE_EDITOR_STORAGE_KEY));
    return cache;
};
