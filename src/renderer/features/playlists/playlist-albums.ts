import type { Album, Song } from '/@/shared/types/domain-types';

export type PlaylistAlbumRow = Album & { _playlistSongs?: Song[] };

// Type-only imports are erased at runtime so this module stays importable by the
// verification scripts without the renderer alias resolver.
const ALBUM_ITEM_TYPE = 'album' as Album['_itemType'];

/**
 * Stable identity for an album row inside a playlist.
 *
 * MusicBrainz release-group ids are shared by mirror servers, so they merge the
 * same album even when the servers use different local album ids. Otherwise
 * album ids are only unique per server, so the server id is part of the key. A
 * song without an album id is kept on its own row instead of being folded into
 * every other album-less song in the playlist.
 */
export const getPlaylistAlbumIdentity = (song: Song): string => {
    const mbzReleaseGroupId = song.mbzReleaseGroupId?.trim();
    const mbzAlbumId = song.mbzAlbumId?.trim();
    const albumId = song.albumId?.trim();

    if (mbzReleaseGroupId) {
        return `mbz::release-group::${mbzReleaseGroupId}`;
    }

    if (mbzAlbumId) {
        return `mbz::album::${mbzAlbumId}`;
    }

    if (albumId) {
        return `${song._serverId}::album::${albumId}`;
    }

    return `${song._serverId}::song::${song.id}`;
};

const buildPlaylistAlbumRow = (groupSongs: Song[]): PlaylistAlbumRow => {
    const song = groupSongs[0];
    const lastPlayedDates = groupSongs
        .map((s) => s.lastPlayedAt)
        .filter((d): d is string => d !== null);

    return {
        _itemType: ALBUM_ITEM_TYPE,
        _playlistSongs: groupSongs,
        _serverId: song._serverId,
        _serverType: song._serverType,
        albumArtistName: song.albumArtistName,
        albumArtists: song.albumArtists,
        artists: song.artists,
        blurHash: null,
        comment: song.comment,
        createdAt: song.createdAt,
        discs: null,
        dominantColor: null,
        duration: groupSongs.reduce((total, s) => total + s.duration, 0),
        explicitStatus: song.explicitStatus,
        gain: null,
        genres: song.genres,
        id: song.albumId || song.id,
        imageId: song.imageId,
        imageUrl: song.imageUrl,
        isCompilation: song.compilation,
        lastPlayedAt:
            lastPlayedDates.length > 0
                ? lastPlayedDates.reduce((a, b) => (a > b ? a : b))
                : null,
        mbzId: song.mbzAlbumId ?? null,
        mbzReleaseGroupId: song.mbzReleaseGroupId ?? null,
        missing: null,
        name: song.album ?? '',
        originalDate: null,
        originalYear: null,
        participants: song.participants,
        peak: null,
        playCount: groupSongs.reduce((total, s) => total + s.playCount, 0),
        ratedAt: null,
        recordLabels: [],
        releaseDate: song.releaseDate,
        releaseType: null,
        releaseTypes: [],
        releaseYear: song.releaseYear,
        size: null,
        songCount: groupSongs.length,
        sortName: song.album ?? '',
        starredAt: null,
        tags: song.tags,
        thumbHash: null,
        trackYearRange: null,
        updatedAt: song.updatedAt,
        userFavorite: false,
        userRating: null,
        version: null,
    };
};

/**
 * Build playlist album rows by album identity, not by adjacency.
 *
 * A playlist can interleave songs from the same album (for example after
 * merging two server playlists). Grouping by identity keeps one row per album
 * and aggregates duration / play count / track count over every reference,
 * so the album summary cannot drift from the playlist's track references.
 */
export function playlistSongsToAlbums(songs: Song[]): PlaylistAlbumRow[] {
    if (songs.length === 0) {
        return [];
    }

    const groups = new Map<string, Song[]>();

    for (const song of songs) {
        const identity = getPlaylistAlbumIdentity(song);
        const group = groups.get(identity);

        if (group) {
            group.push(song);
        } else {
            groups.set(identity, [song]);
        }
    }

    return Array.from(groups.values(), buildPlaylistAlbumRow);
}
