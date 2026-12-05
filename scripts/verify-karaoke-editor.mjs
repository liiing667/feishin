import assert from 'node:assert/strict';

import {
    buildKaraokeBoundaries,
    createKaraokeDraft,
    createKaraokePublishedVersion,
    findActiveWordBoundary,
    getTailWordLocations,
    KARAOKE_SAMPLE_DRAFT_EDITS,
    KARAOKE_SAMPLE_INPUT,
    parseKaraokeBatchInput,
    parseKaraokeEditorStore,
    updateKaraokeWord,
} from '../src/renderer/features/lyrics/karaoke/karaoke-document.ts';

const key = 'server-1::song-1';
const parsed = parseKaraokeBatchInput(KARAOKE_SAMPLE_INPUT);
assert.equal(parsed.lyrics.length, 2, 'two imported lines');
assert.equal(parsed.offsetMs, 0, 'sample has no LRC offset tag');

const publishedAt = '2026-12-06T01:00:00.000Z';
const initialDraft = createKaraokeDraft(parsed.lyrics, 0, null, publishedAt);
const published = createKaraokePublishedVersion(initialDraft, 1, 'version-1', publishedAt);

assert.equal(published.version, 1);
assert.equal(published.wordBoundaries[1].text, 'OK');
assert.equal(published.wordBoundaries[1].endMs, 2700);
assert.equal(published.wordBoundaries[3].text, '响起');
assert.equal(published.wordBoundaries[3].endMs, 5000);

let draft = createKaraokeDraft(published.lyrics, 0, published.version, '2026-12-06T01:05:00.000Z');

for (const edit of KARAOKE_SAMPLE_DRAFT_EDITS.words) {
    draft = createKaraokeDraft(
        updateKaraokeWord(draft.lyrics, edit.location, {
            startMs: edit.startMs,
            endMs: edit.endMs,
        }),
        draft.offsetMs,
        draft.baseVersion,
        draft.updatedAt,
    );
}

draft = createKaraokeDraft(
    draft.lyrics,
    KARAOKE_SAMPLE_DRAFT_EDITS.offsetMs,
    draft.baseVersion,
    draft.updatedAt,
);

const tails = getTailWordLocations(draft.lyrics);
assert.equal(tails.length, 2, 'two tail words are editable');
assert.equal(tails[0].word.text, 'OK');
assert.deepEqual(
    [tails[0].word.startMs, tails[0].word.endMs],
    [1800, 2900],
    'first tail word draft timing',
);
assert.deepEqual(
    [tails[1].word.startMs, tails[1].word.endMs],
    [4000, 5200],
    'second tail word draft timing',
);

const draftBoundaries = buildKaraokeBoundaries(draft.lyrics, draft.offsetMs);
const firstTail = draftBoundaries.wordBoundaries.find((item) => item.id === '0:0:1');
const secondTail = draftBoundaries.wordBoundaries.find((item) => item.id === '1:0:1');
assert.equal(firstTail.playbackStartMs, 1680, 'offset shifts playback boundary');
assert.equal(firstTail.playbackEndMs, 2780);
assert.equal(secondTail.playbackStartMs, 3880);
assert.equal(secondTail.playbackEndMs, 5080);

// Endpoint regression: at the exact final end time the last word is still active.
const publishedLastAtEnd = findActiveWordBoundary(published.wordBoundaries, 5000);
assert.ok(publishedLastAtEnd, 'published last word survives its end timestamp');
assert.equal(publishedLastAtEnd.wordIndex, 1, 'published current word index is valid');

const draftLastAtEnd = findActiveWordBoundary(draftBoundaries.wordBoundaries, 5200);
assert.ok(draftLastAtEnd, 'draft last word survives its end timestamp');
assert.equal(draftLastAtEnd.lineIndex, 1);
assert.equal(draftLastAtEnd.wordIndex, 1);

const draftLastAfterEnd = findActiveWordBoundary(draftBoundaries.wordBoundaries, 5300);
assert.equal(
    draftLastAfterEnd?.id,
    '1:0:1',
    'tail remains the current boundary after the endpoint',
);

// Published snapshot must not be mutated by draft edits.
assert.equal(published.wordBoundaries[1].endMs, 2700);
assert.equal(published.wordBoundaries[3].endMs, 5000);
assert.equal(published.offsetMs, 0);
assert.equal(published.lyrics[1].cueLines[0].words[1].endMs, 5000);

// Reopen path: serialize the version + draft together and parse the persisted record.
const persistedStore = {
    [key]: {
        schemaVersion: 1,
        song: {
            artist: 'Sample Artist',
            songId: 'song-1',
            serverId: 'server-1',
            title: 'Sample Song',
        },
        published,
        draft,
        updatedAt: draft.updatedAt,
    },
};

const reopened = parseKaraokeEditorStore(JSON.stringify(persistedStore));
assert.ok(reopened[key], 'record restores after reopen');
assert.equal(reopened[key].published.version, 1);
assert.equal(reopened[key].published.offsetMs, 0);
assert.equal(reopened[key].published.wordBoundaries[3].endMs, 5000);
assert.equal(reopened[key].draft?.offsetMs, 120);
assert.equal(reopened[key].draft?.wordBoundaries[3].endMs, 5200);
assert.equal(reopened[key].draft?.baseVersion, 1);

const corrupted = parseKaraokeEditorStore('{not-json');
assert.deepEqual(corrupted, {}, 'corrupt storage fails safe to an empty editor store');

console.log(
    JSON.stringify(
        {
            ok: true,
            checks: 14,
            published: {
                version: published.version,
                offsetMs: published.offsetMs,
                tailEndMs: 5000,
            },
            draft: { offsetMs: draft.offsetMs, tailEndMs: [2900, 5200] },
            reopened: {
                publishedVersion: reopened[key].published.version,
                draftOffset: reopened[key].draft.offsetMs,
            },
        },
        null,
        2,
    ),
);
