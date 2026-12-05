import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AxiosError } from 'axios';
import chunk from 'lodash/chunk';

import { api } from '/@/renderer/api';
import { queryKeys } from '/@/renderer/api/query-keys';
import {
    type PlaylistSyncRecord,
    PlaylistSyncTransaction,
} from '/@/renderer/features/playlists/sync/playlist-sync';
import {
    appendPlaylistSyncRecord,
    clearPlaylistSyncCheckpoint,
    readPlaylistSyncCheckpoint,
    writePlaylistSyncCheckpoint,
} from '/@/renderer/features/playlists/sync/playlist-sync-store';
import { MutationHookArgs } from '/@/renderer/lib/react-query';
import { PlaylistSongListResponse, SetPlaylistSongsArgs } from '/@/shared/types/domain-types';

type PlaylistUpdateContext = {
    playlistId: string;
    previousData: PlaylistSongListResponse | undefined;
    previousSongIds: null | string[];
    serverId: string;
    transaction: PlaylistSyncTransaction<string>;
};

const MAX_TRACKS_PER_BATCH = 50;

export const useUpdatePlaylistTracks = (args: MutationHookArgs) => {
    const { options } = args || {};
    const queryClient = useQueryClient();

    return useMutation<null | undefined, AxiosError, SetPlaylistSongsArgs, PlaylistUpdateContext>(
        {
            ...options,
            mutationFn: (variables) => {
                const serverId = variables.apiClientProps.serverId;

                return api.controller.replacePlaylist({
                    apiClientProps: { ...variables.apiClientProps, serverId },
                    body: { songId: variables.body.songIds },
                    query: { id: variables.body.id },
                });
            },
            onError: async (error, variables, context) => {
                const serverId = variables.apiClientProps.serverId;
                const playlistId = variables.body.id;

                if (serverId && context) {
                    const record = context.transaction.interrupt(error.message);
                    await appendPlaylistSyncRecord(serverId, playlistId, record);
                }

                if (!serverId) {
                    options?.onError?.(error, variables, context);
                    return;
                }

                if (context?.previousData) {
                    queryClient.setQueryData(
                        queryKeys.playlists.songList(serverId, playlistId),
                        context.previousData,
                    );
                }

                // A failed replace can leave the remote playlist partially written.
                // Put the old ordering back so a cancel/network drop does not lose it.
                if (context?.previousSongIds) {
                    try {
                        await api.controller.replacePlaylist({
                            apiClientProps: { serverId },
                            body: { songId: context.previousSongIds },
                            query: { id: playlistId },
                        });
                        await clearPlaylistSyncCheckpoint(serverId, playlistId);
                    } catch {
                        // Keep the checkpoint so the next sync can recover it.
                    }
                }

                queryClient.invalidateQueries({
                    queryKey: queryKeys.playlists.list(serverId),
                });
                queryClient.invalidateQueries({
                    queryKey: queryKeys.playlists.detail(serverId, playlistId),
                });
                queryClient.invalidateQueries({
                    queryKey: queryKeys.playlists.songList(serverId, playlistId),
                });

                options?.onError?.(error, variables, context);
            },
            onMutate: async (variables) => {
                const serverId = variables.apiClientProps.serverId;
                const playlistId = variables.body.id;
                const songListKey = queryKeys.playlists.songList(serverId, playlistId);

                await queryClient.cancelQueries({ queryKey: songListKey });

                let previousData = queryClient.getQueryData<PlaylistSongListResponse>(songListKey);
                let previousSongIds = previousData?.items.map((song) => song.id) ?? null;

                if (!previousSongIds) {
                    try {
                        previousData = await api.controller.getPlaylistSongList({
                            apiClientProps: { serverId },
                            query: { id: playlistId },
                        });
                        previousSongIds = previousData.items.map((song) => song.id);
                    } catch {
                        // Without a snapshot there is nothing safe to restore.
                    }
                }

                const checkpoint = await readPlaylistSyncCheckpoint(serverId, playlistId);
                if (checkpoint) {
                    // A previous run never cleared its checkpoint, so its saved
                    // ordering is the state a cancel/interruption must restore.
                    previousSongIds = checkpoint.trackIds;
                }

                const transaction = new PlaylistSyncTransaction<string>({
                    identify: (songId) => songId,
                    playlistId,
                    snapshot: { tracks: previousSongIds ?? [], version: 0 },
                });

                for (const [index, trackIds] of chunk(
                    variables.body.songIds,
                    MAX_TRACKS_PER_BATCH,
                ).entries()) {
                    transaction.applyBatch({
                        batchId: `replace:${playlistId}:${index}`,
                        items: trackIds,
                        serverId,
                        sourcePlaylistId: playlistId,
                    });
                }

                if (previousSongIds) {
                    await writePlaylistSyncCheckpoint({
                        playlistId,
                        serverId,
                        startedAt: transaction.record.startedAt,
                        trackIds: previousSongIds,
                        version: transaction.record.snapshotVersion,
                    });
                }

                return { playlistId, previousData, previousSongIds, serverId, transaction };
            },
            onSuccess: async (_data, variables, context) => {
                const serverId = variables.apiClientProps.serverId;
                const playlistId = variables.body.id;

                if (serverId && context) {
                    const record: PlaylistSyncRecord = context.transaction.commit();
                    await appendPlaylistSyncRecord(serverId, playlistId, record);
                    await clearPlaylistSyncCheckpoint(serverId, playlistId);
                }

                queryClient.invalidateQueries({
                    queryKey: queryKeys.playlists.list(serverId),
                });
                queryClient.invalidateQueries({
                    queryKey: queryKeys.playlists.detail(serverId, playlistId),
                });
                queryClient.invalidateQueries({
                    queryKey: queryKeys.playlists.songList(serverId, playlistId),
                });

                options?.onSuccess?.(_data, variables, context);
            },
        },
    );
};
