import type { SyncedWordCue, SynchronizedLyrics } from '/@/shared/types/domain-types';

export const KARAOKE_EDITOR_STORAGE_KEY = 'feishin:karaoke-editor:v1';
export const KARAOKE_EDITOR_SCHEMA_VERSION = 1 as const;

export interface KaraokeSongRef {
    artist?: null | string;
    songId: string;
    serverId: string;
    title: string;
}

export interface KaraokeLineBoundary {
    endMs: number;
    lineIndex: number;
    playbackEndMs: number;
    playbackStartMs: number;
    startMs: number;
}

export interface KaraokeWordBoundary {
    cueLineIndex: number;
    endMs: number;
    id: string;
    lineIndex: number;
    playbackEndMs: number;
    playbackStartMs: number;
    startMs: number;
    text: string;
    wordIndex: number;
}

export interface KaraokeBoundarySet {
    lineBoundaries: KaraokeLineBoundary[];
    wordBoundaries: KaraokeWordBoundary[];
}

export interface KaraokeVersionSnapshot extends KaraokeBoundarySet {
    id: string;
    lyrics: SynchronizedLyrics;
    offsetMs: number;
    publishedAt: string;
    source: string;
    version: number;
}

export interface KaraokeDraft extends KaraokeBoundarySet {
    baseVersion: null | number;
    lyrics: SynchronizedLyrics;
    offsetMs: number;
    updatedAt: string;
}

export interface KaraokeEditorRecord {
    draft: KaraokeDraft | null;
    published: KaraokeVersionSnapshot | null;
    schemaVersion: typeof KARAOKE_EDITOR_SCHEMA_VERSION;
    song: KaraokeSongRef;
    updatedAt: string;
}

export type KaraokeEditorStore = Record<string, KaraokeEditorRecord>;

export interface KaraokeWordLocation {
    cueLineIndex: number;
    lineIndex: number;
    wordIndex: number;
}

export interface TailWordLocation extends KaraokeWordLocation {
    lineText: string;
    word: SyncedWordCue;
}

const finiteNumber = (value: unknown, fallback = 0): number =>
    typeof value === 'number' && Number.isFinite(value) ? value : fallback;

const nonNegativeMs = (value: unknown, fallback = 0): number =>
    Math.max(0, finiteNumber(value, fallback));

export const getKaraokeSongKey = (song: { _serverId?: null | string; id: string }): string =>
    `${song._serverId || 'local'}::${song.id}`;

export const getKaraokeSongRef = (song: {
    artistName?: null | string;
    name: string;
    _serverId?: null | string;
    id: string;
}): KaraokeSongRef => ({
    artist: song.artistName,
    songId: song.id,
    serverId: song._serverId || 'local',
    title: song.name,
});

const normalizeWordCue = (value: unknown): SyncedWordCue => {
    const raw = (value ?? {}) as Partial<SyncedWordCue>;
    const startMs = nonNegativeMs(raw.startMs);
    const endMs = Math.max(startMs, finiteNumber(raw.endMs, startMs));

    return {
        endMs,
        startMs,
        text: typeof raw.text === 'string' ? raw.text : '',
    };
};

export const normalizeKaraokeLyrics = (input: unknown): SynchronizedLyrics => {
    if (!Array.isArray(input)) {
        return [];
    }

    return input
        .map((rawLine, lineIndex): SynchronizedLyrics[number] | null => {
            if (Array.isArray(rawLine)) {
                return {
                    startMs: nonNegativeMs(rawLine[0]),
                    text: typeof rawLine[1] === 'string' ? rawLine[1] : '',
                };
            }

            if (!rawLine || typeof rawLine !== 'object') {
                return null;
            }

            const raw = rawLine as Record<string, unknown>;
            const startMs = nonNegativeMs(raw.startMs);
            const text = typeof raw.text === 'string' ? raw.text : '';
            const cueLines = Array.isArray(raw.cueLines)
                ? raw.cueLines.map((rawCueLine, cueLineIndex) => {
                      const cue = (rawCueLine ?? {}) as Record<string, unknown>;
                      const words = Array.isArray(cue.words) ? cue.words.map(normalizeWordCue) : [];
                      const cueStartMs = nonNegativeMs(cue.startMs, startMs);
                      const cueEndMs = Math.max(
                          nonNegativeMs(cue.endMs, cueStartMs),
                          cueStartMs,
                          ...words.map((word) => word.endMs),
                      );

                      return {
                          endMs: cueEndMs,
                          index: finiteNumber(cue.index, cueLineIndex),
                          startMs: cueStartMs,
                          value:
                              typeof cue.value === 'string'
                                  ? cue.value
                                  : words.map((word) => word.text).join(''),
                          words,
                      };
                  })
                : undefined;

            if (!text && !cueLines?.some((cueLine) => cueLine.words.length > 0)) {
                return null;
            }

            return {
                cueLines: cueLines && cueLines.length > 0 ? cueLines : undefined,
                startMs,
                text,
            };
        })
        .filter((line): line is SynchronizedLyrics[number] => line !== null);
};

export const buildKaraokeBoundaries = (
    lyrics: SynchronizedLyrics,
    offsetMs = 0,
): KaraokeBoundarySet => {
    const lineBoundaries: KaraokeLineBoundary[] = [];
    const wordBoundaries: KaraokeWordBoundary[] = [];

    lyrics.forEach((line, lineIndex) => {
        let lineEndMs = line.startMs;
        const cueLines = line.cueLines?.length
            ? line.cueLines
            : [
                  {
                      endMs: line.startMs,
                      index: 0,
                      startMs: line.startMs,
                      value: line.text,
                      words: [],
                  },
              ];

        cueLines.forEach((cueLine, cueLineIndex) => {
            lineEndMs = Math.max(lineEndMs, cueLine.startMs, cueLine.endMs);

            cueLine.words.forEach((word, wordIndex) => {
                lineEndMs = Math.max(lineEndMs, word.endMs);
                wordBoundaries.push({
                    cueLineIndex,
                    endMs: word.endMs,
                    id: `${lineIndex}:${cueLineIndex}:${wordIndex}`,
                    lineIndex,
                    playbackEndMs: word.endMs - offsetMs,
                    playbackStartMs: word.startMs - offsetMs,
                    startMs: word.startMs,
                    text: word.text,
                    wordIndex,
                });
            });
        });

        lineBoundaries.push({
            endMs: lineEndMs,
            lineIndex,
            playbackEndMs: lineEndMs - offsetMs,
            playbackStartMs: line.startMs - offsetMs,
            startMs: line.startMs,
        });
    });

    return { lineBoundaries, wordBoundaries };
};

export const createKaraokeDraft = (
    lyrics: SynchronizedLyrics,
    offsetMs: number,
    baseVersion: null | number,
    updatedAt: string,
): KaraokeDraft => ({
    baseVersion,
    lyrics,
    offsetMs,
    updatedAt,
    ...buildKaraokeBoundaries(lyrics, offsetMs),
});

export const createKaraokePublishedVersion = (
    draft: KaraokeDraft,
    version: number,
    id: string,
    publishedAt: string,
): KaraokeVersionSnapshot => ({
    id,
    lyrics: JSON.parse(JSON.stringify(draft.lyrics)) as SynchronizedLyrics,
    offsetMs: draft.offsetMs,
    publishedAt,
    source: 'karaoke-editor',
    version,
    ...buildKaraokeBoundaries(draft.lyrics, draft.offsetMs),
});

export const getTailWordLocations = (lyrics: SynchronizedLyrics): TailWordLocation[] =>
    lyrics.flatMap((line, lineIndex) => {
        const cueLineIndex = (line.cueLines?.length ?? 1) - 1;
        const cueLine = line.cueLines?.[cueLineIndex];
        const wordIndex = (cueLine?.words.length ?? 1) - 1;
        const word = cueLine?.words[wordIndex];

        if (!cueLine || !word) {
            return [];
        }

        return [
            {
                cueLineIndex,
                lineIndex,
                lineText: line.text,
                word,
                wordIndex,
            },
        ];
    });

export const updateKaraokeWord = (
    lyrics: SynchronizedLyrics,
    location: KaraokeWordLocation,
    patch: Partial<SyncedWordCue>,
): SynchronizedLyrics =>
    normalizeKaraokeLyrics(
        lyrics.map((line, lineIndex) => {
            if (lineIndex !== location.lineIndex || !line.cueLines?.length) {
                return line;
            }

            return {
                ...line,
                cueLines: line.cueLines.map((cueLine, cueLineIndex) => {
                    if (cueLineIndex !== location.cueLineIndex) {
                        return cueLine;
                    }

                    return {
                        ...cueLine,
                        words: cueLine.words.map((word, wordIndex) =>
                            wordIndex === location.wordIndex
                                ? normalizeWordCue({ ...word, ...patch })
                                : word,
                        ),
                    };
                }),
            };
        }),
    );

export const findActiveWordBoundary = (
    boundaries: KaraokeWordBoundary[],
    timeMs: number,
    coordinate: 'lyric' | 'playback' = 'lyric',
): KaraokeWordBoundary | null => {
    if (!boundaries.length) {
        return null;
    }

    for (const boundary of boundaries) {
        const startMs = coordinate === 'playback' ? boundary.playbackStartMs : boundary.startMs;
        const endMs = coordinate === 'playback' ? boundary.playbackEndMs : boundary.endMs;

        if (timeMs >= startMs && timeMs < endMs) {
            return boundary;
        }
    }

    // The final cue owns the end boundary too. A half-open interval makes the
    // last word report -1 exactly at its endMs and drops its completed state.
    const last = boundaries[boundaries.length - 1];
    const lastStartMs = coordinate === 'playback' ? last.playbackStartMs : last.startMs;
    return timeMs >= lastStartMs ? last : null;
};

const LRC_TIME_TAG_RE = /\[(\d{1,2,}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const LRC_OFFSET_RE = /\[offset:(-?\d+)\]/i;

const tokenizeBatchText = (text: string, startMs: number, endMs: number): SyncedWordCue[] => {
    let tokens: string[];

    try {
        tokens = Array.from(new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text))
            .map((segment) => segment.segment)
            .filter((token) => token.trim().length > 0);
    } catch {
        tokens = text.split(/\s+/u).filter(Boolean);
    }

    if (!tokens.length) {
        tokens = [text];
    }

    const durationMs = Math.max(0, endMs - startMs);
    const perTokenMs = durationMs / tokens.length;

    return tokens.map((token, index) => ({
        endMs: startMs + (index + 1) * perTokenMs,
        startMs: startMs + index * perTokenMs,
        text: token,
    }));
};

const parseLrcBatch = (input: string): { lyrics: SynchronizedLyrics; offsetMs: number } => {
    const offsetMatch = input.match(LRC_OFFSET_RE);
    const offsetMs = offsetMatch ? Number(offsetMatch[1]) : 0;
    const timedLines: Array<{ startMs: number; text: string }> = [];

    for (const rawLine of input.split(/\r?\n/)) {
        const tags = Array.from(rawLine.matchAll(LRC_TIME_TAG_RE));
        if (!tags.length) {
            continue;
        }

        const text = rawLine.replace(LRC_TIME_TAG_RE, '').trim();
        for (const tag of tags) {
            const minutes = Number(tag[1]);
            const seconds = Number(tag[2]);
            const fraction = tag[3];
            const fractionMs = fraction
                ? fraction.length === 3
                    ? Number(fraction)
                    : Number(fraction) * 10
                : 0;

            timedLines.push({
                startMs: (minutes * 60 + seconds) * 1000 + fractionMs,
                text,
            });
        }
    }

    timedLines.sort((a, b) => a.startMs - b.startMs);
    const lyrics = timedLines.map((entry, lineIndex) => {
        const nextStartMs = timedLines[lineIndex + 1]?.startMs;
        const lineEndMs =
            nextStartMs && nextStartMs > entry.startMs
                ? nextStartMs
                : entry.startMs + Math.max(1500, entry.text.length * 220);
        const words = tokenizeBatchText(entry.text, entry.startMs, lineEndMs);

        return {
            cueLines: [
                {
                    endMs: lineEndMs,
                    index: 0,
                    startMs: entry.startMs,
                    value: entry.text,
                    words,
                },
            ],
            startMs: entry.startMs,
            text: entry.text,
        };
    });

    return { lyrics, offsetMs };
};

export const parseKaraokeBatchInput = (
    input: string,
): { lyrics: SynchronizedLyrics; offsetMs: number } => {
    const trimmed = input.trim();

    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
        try {
            const parsed: unknown = JSON.parse(trimmed);
            if (Array.isArray(parsed)) {
                return { lyrics: normalizeKaraokeLyrics(parsed), offsetMs: 0 };
            }

            if (parsed && typeof parsed === 'object') {
                const record = parsed as Record<string, unknown>;
                const candidate = Array.isArray(record.lyrics)
                    ? record.lyrics
                    : Array.isArray(record.data)
                      ? record.data
                      : null;

                if (candidate) {
                    return {
                        lyrics: normalizeKaraokeLyrics(candidate),
                        offsetMs: finiteNumber(record.offsetMs, 0),
                    };
                }
            }
        } catch {
            // Fall through to LRC parsing for bracketed LRC tags.
        }
    }

    const result = parseLrcBatch(trimmed);
    if (!result.lyrics.length) {
        throw new Error('No karaoke lines found. Paste JSON word cues or timestamped LRC lines.');
    }

    return result;
};

export const KARAOKE_SAMPLE_INPUT = JSON.stringify(
    [
        {
            startMs: 1000,
            text: '卡拉 OK',
            cueLines: [
                {
                    index: 0,
                    startMs: 1000,
                    endMs: 2700,
                    value: '卡拉 OK',
                    words: [
                        { text: '卡拉', startMs: 1000, endMs: 1700 },
                        { text: 'OK', startMs: 1700, endMs: 2700 },
                    ],
                },
            ],
        },
        {
            startMs: 3200,
            text: '歌声 响起',
            cueLines: [
                {
                    index: 0,
                    startMs: 3200,
                    endMs: 5000,
                    value: '歌声 响起',
                    words: [
                        { text: '歌声', startMs: 3200, endMs: 3900 },
                        { text: '响起', startMs: 3900, endMs: 5000 },
                    ],
                },
            ],
        },
    ],
    null,
    2,
);

export const KARAOKE_SAMPLE_DRAFT_EDITS = {
    offsetMs: 120,
    words: [
        {
            endMs: 2900,
            location: { cueLineIndex: 0, lineIndex: 0, wordIndex: 1 },
            startMs: 1800,
        },
        {
            endMs: 5200,
            location: { cueLineIndex: 0, lineIndex: 1, wordIndex: 1 },
            startMs: 4000,
        },
    ] satisfies Array<{
        endMs: number;
        location: KaraokeWordLocation;
        startMs: number;
    }>,
};

export const parseKaraokeEditorStore = (raw: null | string): KaraokeEditorStore => {
    if (!raw) {
        return {};
    }

    try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return {};
        }

        const store: KaraokeEditorStore = {};

        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
            if (!value || typeof value !== 'object') {
                continue;
            }

            const record = value as Partial<KaraokeEditorRecord>;
            const publishedLyrics = record.published
                ? normalizeKaraokeLyrics(record.published.lyrics)
                : null;
            const draftLyrics = record.draft ? normalizeKaraokeLyrics(record.draft.lyrics) : null;
            const published =
                record.published && publishedLyrics
                    ? {
                          ...record.published,
                          lyrics: publishedLyrics,
                          ...buildKaraokeBoundaries(
                              publishedLyrics,
                              record.published.offsetMs ?? 0,
                          ),
                      }
                    : null;
            const draft =
                record.draft && draftLyrics
                    ? {
                          ...record.draft,
                          lyrics: draftLyrics,
                          ...buildKaraokeBoundaries(draftLyrics, record.draft.offsetMs ?? 0),
                      }
                    : null;

            if (!published && !draft) {
                continue;
            }

            store[key] = {
                draft,
                published,
                schemaVersion: KARAOKE_EDITOR_SCHEMA_VERSION,
                song: record.song
                    ? {
                          artist: record.song.artist ?? null,
                          songId: record.song.songId || key.split('::').pop() || key,
                          serverId: record.song.serverId || key.split('::')[0] || 'local',
                          title: record.song.title || key,
                      }
                    : {
                          artist: null,
                          songId: key.split('::').pop() || key,
                          serverId: key.split('::')[0] || 'local',
                          title: key,
                      },
                updatedAt: record.updatedAt || new Date(0).toISOString(),
            };
        }

        return store;
    } catch {
        return {};
    }
};
