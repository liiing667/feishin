import { del, get, set } from 'idb-keyval';

import type { PlaylistSyncRecord } from './playlist-sync';

const MAX_RECORDS = 25;

export type PlaylistSyncCheckpoint = {
    playlistId: string;
    serverId: string;
    startedAt: string;
    trackIds: string[];
    version: number;
};

const recordsKey = (serverId: string, playlistId: string): string =>
    `playlist-sync-records:${serverId}:${playlistId}`;

const checkpointKey = (serverId: string, playlistId: string): string =>
    `playlist-sync-checkpoint:${serverId}:${playlistId}`;

export const readPlaylistSyncRecords = async (
    serverId: string,
    playlistId: string,
): Promise<PlaylistSyncRecord[]> => {
    try {
        const records = await get<PlaylistSyncRecord[]>(recordsKey(serverId, playlistId));
        return Array.isArray(records) ? records : [];
    } catch {
        return [];
    }
};

export const appendPlaylistSyncRecord = async (
    serverId: string,
    playlistId: string,
    record: PlaylistSyncRecord,
): Promise<void> => {
    try {
        const records = await readPlaylistSyncRecords(serverId, playlistId);
        await set(recordsKey(serverId, playlistId), [record, ...records].slice(0, MAX_RECORDS));
    } catch {
        // Sync history is diagnostic; failing to persist it must not fail the sync.
    }
};

export const writePlaylistSyncCheckpoint = async (
    checkpoint: PlaylistSyncCheckpoint,
): Promise<void> => {
    try {
        await set(checkpointKey(checkpoint.serverId, checkpoint.playlistId), checkpoint);
    } catch {
        // Best effort; the in-memory snapshot still covers this session.
    }
};

export const readPlaylistSyncCheckpoint = async (
    serverId: string,
    playlistId: string,
): Promise<PlaylistSyncCheckpoint | null> => {
    try {
        return (await get<PlaylistSyncCheckpoint>(checkpointKey(serverId, playlistId))) ?? null;
    } catch {
        return null;
    }
};

export const clearPlaylistSyncCheckpoint = async (
    serverId: string,
    playlistId: string,
): Promise<void> => {
    try {
        await del(checkpointKey(serverId, playlistId));
    } catch {
        // Best effort.
    }
};
