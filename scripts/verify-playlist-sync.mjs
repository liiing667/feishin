import assert from 'node:assert/strict';

import { playlistSongsToAlbums } from '../src/renderer/features/playlists/playlist-albums.ts';
import {
    getPlaylistTrackIdentity,
    PlaylistSyncManager,
} from '../src/renderer/features/playlists/sync/playlist-sync.ts';

const makeSong = ({
    album,
    albumId,
    duration,
    id,
    lastPlayedAt = null,
    mbzAlbumId = null,
    mbzRecordingId = null,
    mbzReleaseGroupId = null,
    mbzTrackId = null,
    playCount,
    serverId,
}) => ({
    _itemType: 'song',
    _serverId: serverId,
    _serverType: 'navidrome',
    album,
    albumArtistName: 'The Artist',
    albumArtists: [],
    albumId,
    artistName: 'The Artist',
    artists: [],
    bitDepth: null,
    bitRate: 320,
    blurHash: null,
    bpm: null,
    channels: 2,
    codec: 'mp3',
    comment: null,
    compilation: false,
    container: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    date: null,
    discNumber: 1,
    discSubtitle: null,
    duration,
    explicitStatus: null,
    folderId: null,
    gain: null,
    genres: [],
    id,
    imageId: null,
    imageUrl: null,
    lastPlayedAt,
    libraryId: null,
    libraryName: null,
    lyrics: null,
    mbzAlbumId,
    mbzAlbumType: null,
    mbzRecordingId,
    mbzReleaseGroupId,
    mbzTrackId,
    missing: false,
    name: `track-${id}`,
    originalDate: null,
    originalYear: null,
    participants: null,
    path: null,
    peak: null,
    playCount,
    releaseDate: null,
    releaseYear: 2024,
    sampleRate: 44100,
    size: 1,
    sortName: `track-${id}`,
    tags: null,
    thumbHash: null,
    trackNumber: 1,
    trackSubtitle: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
    userFavorite: false,
    userRating: null,
    year: 2024,
});

const batch = (serverId, sourcePlaylistId, batchId, items) => ({
    batchId,
    items,
    serverId,
    sourcePlaylistId,
});

const describeAlbumRows = (rows) =>
    rows.map((row) => ({
        id: row.id,
        name: row.name,
        playCount: row.playCount,
        songCount: row.songCount,
        songs: row._playlistSongs.map((song) => song.id),
    }));

const assertAlbumSummaryMatchesTracks = (label, tracks, rows) => {
    assert.equal(
        rows.reduce((total, row) => total + row.songCount, 0),
        tracks.length,
        `${label}: album track counts cover every playlist reference`,
    );
    assert.equal(
        rows.reduce((total, row) => total + row.duration, 0),
        tracks.reduce((total, track) => total + track.duration, 0),
        `${label}: album durations match track references`,
    );
    assert.equal(
        rows.reduce((total, row) => total + row.playCount, 0),
        tracks.reduce((total, track) => total + track.playCount, 0),
        `${label}: album play counts match track references`,
    );

    const referenced = rows.flatMap((row) => row._playlistSongs);
    assert.equal(referenced.length, tracks.length, `${label}: no lost references`);
};

let checks = 0;
const check = (label, fn) => {
    checks += 1;
    fn();
    console.log(`ok ${checks} - ${label}`);
};

// --- playlist detail: the interleaved playlist from one server -----------------
const aX1 = makeSong({
    album: 'Album X',
    albumId: 'album-x',
    duration: 120,
    id: 'a-x1',
    playCount: 3,
    serverId: 'server-a',
});
const aY1 = makeSong({
    album: 'Album Y',
    albumId: 'album-y',
    duration: 60,
    id: 'a-y1',
    playCount: 1,
    serverId: 'server-a',
});
const aX2 = makeSong({
    album: 'Album X',
    albumId: 'album-x',
    duration: 90,
    id: 'a-x2',
    lastPlayedAt: '2026-02-01T00:00:00.000Z',
    playCount: 2,
    serverId: 'server-a',
});

const interleaved = [aX1, aY1, aX2];
const interleavedRows = playlistSongsToAlbums(interleaved);
check('interleaved album is one row, not one row per block', () => {
    assert.equal(interleavedRows.length, 2, 'Album X and Album Y');
    assert.deepEqual(describeAlbumRows(interleavedRows), [
        { id: 'album-x', name: 'Album X', playCount: 5, songCount: 2, songs: ['a-x1', 'a-x2'] },
        { id: 'album-y', name: 'Album Y', playCount: 1, songCount: 1, songs: ['a-y1'] },
    ]);
});
check('interleaved album summary stays equal to its track references', () => {
    assertAlbumSummaryMatchesTracks('interleaved', interleaved, interleavedRows);
    assert.equal(
        interleavedRows[0].lastPlayedAt,
        '2026-02-01T00:00:00.000Z',
        'most recent play date is kept',
    );
});

// --- local playlist before the sync ------------------------------------------
const oldA = makeSong({
    album: 'Old Album',
    albumId: 'album-old',
    duration: 100,
    id: 'old-a',
    playCount: 4,
    serverId: 'server-a',
});
const oldB = makeSong({
    album: 'Old Album',
    albumId: 'album-old',
    duration: 80,
    id: 'old-b',
    playCount: 0,
    serverId: 'server-a',
});

const manager = new PlaylistSyncManager(
    { tracks: [oldA, oldB], version: 7 },
    {
        cloneTrack: (song) => ({ ...song }),
        identify: getPlaylistTrackIdentity,
        playlistId: 'target-playlist',
    },
);

const batchA1 = batch('server-a', 'source-playlist-a', 'page-1', [aX1, aY1]);
const batchA2 = batch('server-a', 'source-playlist-a', 'page-2', [aX2]);

// --- interrupt one sync ------------------------------------------------------
const interrupted = manager.begin();
const interruptedResult = interrupted.applyBatch(batchA1);
assert.equal(interruptedResult.accepted, 2);

let interruptionRecord;
check('network interruption restores the old playlist', () => {
    try {
        throw new Error('socket closed after page 1');
    } catch (error) {
        interruptionRecord = manager.abort(interrupted, 'interrupted', error.message);
    }

    assert.equal(interruptionRecord.status, 'interrupted');
    assert.equal(interruptionRecord.error, 'socket closed after page 1');
    assert.deepEqual(
        interrupted.tracks.map((song) => song.id),
        ['old-a', 'old-b'],
        'staged page is discarded',
    );
    assert.deepEqual(
        manager.snapshot.tracks.map((song) => song.id),
        ['old-a', 'old-b'],
        'committed playlist is untouched',
    );
    assert.equal(manager.snapshot.version, 7, 'version is unchanged');
    assert.equal(interruptionRecord.committedVersion, 7);
    assert.equal(interruptionRecord.trackCount, 2);

    const restoredRows = playlistSongsToAlbums(manager.snapshot.tracks);
    assert.equal(restoredRows.length, 1, 'old playlist still has one album row');
    assert.deepEqual(describeAlbumRows(restoredRows), [
        {
            id: 'album-old',
            name: 'Old Album',
            playCount: 4,
            songCount: 2,
            songs: ['old-a', 'old-b'],
        },
    ]);
    assertAlbumSummaryMatchesTracks('restored', manager.snapshot.tracks, restoredRows);
});

// --- retry: replay the same page, then finish --------------------------------
const retry = manager.begin();
const firstReplay = retry.applyBatch(batchA1);
const secondReplay = retry.applyBatch(batchA1);
const pageTwo = retry.applyBatch(batchA2);

check('replayed remote batch is idempotent', () => {
    assert.equal(firstReplay.replayed, false);
    assert.equal(secondReplay.replayed, true);
    assert.equal(secondReplay.accepted, 0);
    assert.equal(pageTwo.accepted, 1);
});

const completedRecord = manager.commit(retry);
const completedRows = playlistSongsToAlbums(retry.tracks);

check('retry commits without duplicate track references', () => {
    assert.equal(completedRecord.status, 'completed');
    assert.equal(completedRecord.snapshotVersion, 7);
    assert.equal(completedRecord.committedVersion, 8);
    assert.deepEqual(
        retry.tracks.map((song) => song.id),
        ['a-x1', 'a-y1', 'a-x2'],
        'one copy of each track',
    );
    assert.deepEqual(describeAlbumRows(completedRows), [
        { id: 'album-x', name: 'Album X', playCount: 5, songCount: 2, songs: ['a-x1', 'a-x2'] },
        { id: 'album-y', name: 'Album Y', playCount: 1, songCount: 1, songs: ['a-y1'] },
    ]);
    assertAlbumSummaryMatchesTracks('committed', retry.tracks, completedRows);
});

check('completed sync history is retained', () => {
    const records = manager.syncRecords;
    assert.equal(records.length, 2);
    assert.equal(records[0].status, 'completed');
    assert.equal(records[1].status, 'interrupted');
    assert.equal(records[0].batches.length, 3, 'page 1, its replay, and page 2');
});

// --- merge a second server mirror into the local playlist --------------------
const bX1 = makeSong({
    album: 'Album X',
    albumId: 'album-x',
    duration: 30,
    id: 'b-x1',
    playCount: 2,
    serverId: 'server-b',
});
const bY1 = makeSong({
    album: 'Album Y',
    albumId: 'album-y',
    duration: 45,
    id: 'b-y1',
    playCount: 1,
    serverId: 'server-b',
});

const merge = manager.begin(undefined, 'merge');
merge.applyBatch(batch('server-b', 'source-playlist-b', 'page-1', [bX1, bY1]));
merge.applyBatch(batch('server-a', 'source-playlist-a', 'page-1', [aX1, aY1]));
merge.applyBatch(batch('server-a', 'source-playlist-a', 'page-2', [aX2]));

const mergedRecord = manager.commit(merge);
const mergedRows = playlistSongsToAlbums(merge.tracks);

check('two-server merge is identity-safe and idempotent', () => {
    assert.equal(mergedRecord.status, 'completed');
    assert.deepEqual(
        merge.tracks.map((song) => song.id),
        ['a-x1', 'a-y1', 'a-x2', 'b-x1', 'b-y1'],
        'server-a tracks are not duplicated when replaying their batches',
    );
    assert.equal(mergedRows.length, 4, 'album ids are scoped per server');
    assert.deepEqual(
        mergedRows.map((row) => `${row._serverId}:${row.id}:${row.songCount}`),
        [
            'server-a:album-x:2',
            'server-a:album-y:1',
            'server-b:album-x:1',
            'server-b:album-y:1',
        ],
    );
    assertAlbumSummaryMatchesTracks('merged', merge.tracks, mergedRows);
});

// --- mirror copies with shared MusicBrainz ids -------------------------------
const aMirror = makeSong({
    album: 'Album Z',
    albumId: 'a-album-z',
    duration: 10,
    id: 'a-z1',
    mbzRecordingId: 'recording-z1',
    mbzReleaseGroupId: 'release-group-z',
    playCount: 1,
    serverId: 'server-a',
});
const bMirror = makeSong({
    album: 'Album Z',
    albumId: 'b-album-z',
    duration: 20,
    id: 'b-z2',
    mbzRecordingId: 'recording-z2',
    mbzReleaseGroupId: 'release-group-z',
    playCount: 2,
    serverId: 'server-b',
});
const bMirrorCopy = makeSong({
    album: 'Album Z',
    albumId: 'b-album-z',
    duration: 10,
    id: 'b-z1-copy',
    mbzRecordingId: 'recording-z1',
    mbzReleaseGroupId: 'release-group-z',
    playCount: 1,
    serverId: 'server-b',
});

check('MusicBrainz identity merges mirror tracks and albums', () => {
    assert.equal(
        getPlaylistTrackIdentity(aMirror),
        getPlaylistTrackIdentity(bMirrorCopy),
        'the same recording has one identity on both servers',
    );

    const mirrorRows = playlistSongsToAlbums([aMirror, bMirror]);
    assert.equal(mirrorRows.length, 1, 'shared release group is one album row');
    assert.equal(mirrorRows[0].songCount, 2);
    assert.deepEqual(
        mirrorRows[0]._playlistSongs.map((song) => song.id),
        ['a-z1', 'b-z2'],
        'mirror album keeps both track references',
    );

    const mirrorManager = new PlaylistSyncManager(
        { tracks: [], version: 0 },
        {
            cloneTrack: (song) => ({ ...song }),
            identify: getPlaylistTrackIdentity,
            playlistId: 'mirror-playlist',
        },
    );
    const mirrorSync = mirrorManager.begin('mirror-playlist', 'merge');
    mirrorSync.applyBatch(batch('server-a', 'mirror', '1', [aMirror, bMirror]));
    mirrorSync.applyBatch(batch('server-b', 'mirror', '1', [bMirrorCopy]));
    const mirrorRecord = mirrorManager.commit(mirrorSync);

    assert.equal(mirrorRecord.trackCount, 2, 'the duplicate recording is not added');
    assert.deepEqual(
        mirrorManager.snapshot.tracks.map((song) => song.id),
        ['a-z1', 'b-z2'],
    );
});

// --- cancel: keep the newest committed playlist ------------------------------
const cancelled = manager.begin(undefined, 'merge');
cancelled.applyBatch(batch('server-b', 'source-playlist-b', 'page-2', [bX1]));
const cancelledRecord = manager.abort(cancelled, 'cancelled');

check('cancel discards staged work', () => {
    assert.equal(cancelledRecord.status, 'cancelled');
    assert.deepEqual(
        manager.snapshot.tracks.map((song) => song.id),
        ['a-x1', 'a-y1', 'a-x2', 'b-x1', 'b-y1'],
    );
    assert.equal(manager.snapshot.version, 9);
});

const finalRows = playlistSongsToAlbums(manager.snapshot.tracks);

console.log(
    JSON.stringify(
        {
            albumSummary: describeAlbumRows(finalRows),
            committedVersion: manager.snapshot.version,
            playlistDetail: manager.snapshot.tracks.map((song) => ({
                albumId: song.albumId,
                id: song.id,
                serverId: song._serverId,
            })),
            checks,
            syncRecords: manager.syncRecords.map((record) => ({
                batches: record.batches.map((item) => ({
                    accepted: item.accepted,
                    batchId: item.batchId,
                    duplicates: item.duplicates,
                    replayed: item.replayed,
                })),
                committedVersion: record.committedVersion,
                error: record.error,
                snapshotVersion: record.snapshotVersion,
                status: record.status,
                trackCount: record.trackCount,
            })),
        },
        null,
        2,
    ),
);
