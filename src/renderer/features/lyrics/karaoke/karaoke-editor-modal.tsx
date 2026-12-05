import { closeAllModals, openModal } from '@mantine/modals';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import styles from './karaoke-editor.module.css';

import {
    KARAOKE_SAMPLE_INPUT,
    findActiveWordBoundary,
    getTailWordLocations,
    parseKaraokeBatchInput,
    type KaraokeWordBoundary,
} from './karaoke-document';
import {
    discardKaraokeDraft,
    importKaraokeBatch,
    publishKaraokeDraft,
    updateKaraokeDraftOffset,
    updateKaraokeDraftWord,
    useKaraokeEditorRecord,
} from './karaoke-editor.store';
import { Button } from '/@/shared/components/button/button';
import { Badge } from '/@/shared/components/badge/badge';
import { FileInput } from '/@/shared/components/file-input/file-input';
import { Group } from '/@/shared/components/group/group';
import { NumberInput } from '/@/shared/components/number-input/number-input';
import { Stack } from '/@/shared/components/stack/stack';
import { TextInput } from '/@/shared/components/text-input/text-input';
import { Tabs } from '/@/shared/components/tabs/tabs';
import { Text } from '/@/shared/components/text/text';
import { Textarea } from '/@/shared/components/textarea/textarea';
import { toast } from '/@/shared/components/toast/toast';
import type { QueueSong } from '/@/shared/types/domain-types';

type EditorTab = 'batch' | 'draft' | 'published';

const formatTime = (ms: number): string => `${Math.round(ms)} ms`;

interface BoundaryInspectorProps {
    boundaries: KaraokeWordBoundary[];
    initialTimeMs?: number;
}

const BoundaryInspector = ({ boundaries, initialTimeMs = 0 }: BoundaryInspectorProps) => {
    const maxTimeMs = useMemo(
        () => boundaries.reduce((max, boundary) => Math.max(max, boundary.endMs), 0) + 250,
        [boundaries],
    );
    const [timeMs, setTimeMs] = useState(initialTimeMs);
    const [isPlaying, setIsPlaying] = useState(false);
    const timeRef = useRef(initialTimeMs);
    const frameRef = useRef<number | null>(null);
    const lastFrameRef = useRef<number | null>(null);

    useEffect(() => {
        timeRef.current = Math.min(timeRef.current, maxTimeMs);
        setTimeMs(timeRef.current);
    }, [maxTimeMs]);

    useEffect(() => {
        if (!isPlaying) {
            if (frameRef.current !== null) {
                cancelAnimationFrame(frameRef.current);
                frameRef.current = null;
            }
            lastFrameRef.current = null;
            return;
        }

        const tick = (now: number) => {
            const deltaMs = lastFrameRef.current === null ? 0 : now - lastFrameRef.current;
            lastFrameRef.current = now;
            timeRef.current = Math.min(maxTimeMs, timeRef.current + deltaMs);
            setTimeMs(timeRef.current);

            if (timeRef.current >= maxTimeMs) {
                setIsPlaying(false);
                return;
            }

            frameRef.current = requestAnimationFrame(tick);
        };

        frameRef.current = requestAnimationFrame(tick);

        return () => {
            if (frameRef.current !== null) {
                cancelAnimationFrame(frameRef.current);
            }
            frameRef.current = null;
            lastFrameRef.current = null;
        };
    }, [isPlaying, maxTimeMs]);

    const activeBoundary = findActiveWordBoundary(boundaries, timeMs, 'lyric');

    const togglePlayback = () => {
        if (!isPlaying && timeRef.current >= maxTimeMs) {
            timeRef.current = 0;
            setTimeMs(0);
        }
        setIsPlaying((current) => !current);
    };

    return (
        <Stack gap="sm">
            <Group justify="space-between">
                <Text fw={600} size="sm">
                    Playback boundary check
                </Text>
                <Badge
                    color={activeBoundary ? undefined : 'red'}
                    data-testid="karaoke-word-index"
                    variant={activeBoundary ? 'light' : 'filled'}
                >
                    word index: {activeBoundary?.wordIndex ?? -1}
                </Badge>
            </Group>
            <Group gap="xs">
                <Button
                    data-testid="karaoke-boundary-play"
                    onClick={togglePlayback}
                    size="compact-sm"
                    variant="default"
                >
                    {isPlaying ? 'Pause clock' : 'Play clock'}
                </Button>
                <input
                    aria-label="Boundary preview time in milliseconds"
                    data-testid="karaoke-boundary-time"
                    max={maxTimeMs}
                    min={0}
                    onChange={(event) => {
                        const next = Number(event.target.value);
                        timeRef.current = next;
                        setTimeMs(next);
                        setIsPlaying(false);
                    }}
                    step={10}
                    style={{ flex: 1 }}
                    type="range"
                    value={Math.round(timeMs)}
                />
                <Text className={styles.boundaryReadout} size="sm">
                    {formatTime(timeMs)}
                </Text>
            </Group>
            <div className={styles.boundaryTrack}>
                {boundaries.map((boundary) => {
                    const state =
                        timeMs >= boundary.endMs
                            ? 'completed'
                            : timeMs >= boundary.startMs
                              ? 'active'
                              : 'upcoming';

                    return (
                        <span
                            className={styles.wordChip}
                            data-state={state}
                            key={boundary.id}
                            title={`Line ${boundary.lineIndex + 1}, word ${boundary.wordIndex}: ${formatTime(
                                boundary.startMs,
                            )} - ${formatTime(boundary.endMs)}`}
                        >
                            {boundary.text || `word ${boundary.wordIndex + 1}`}
                        </span>
                    );
                })}
            </div>
            <Text isMuted size="xs">
                At the final end time the last word keeps its completed state and the index stays
                valid instead of becoming -1.
            </Text>
        </Stack>
    );
};

interface KaraokeEditorModalContentProps {
    recordKey: string;
    song: QueueSong;
}

export const KaraokeEditorModalContent = ({ recordKey, song }: KaraokeEditorModalContentProps) => {
    const record = useKaraokeEditorRecord(recordKey);
    const [tab, setTab] = useState<EditorTab>(record?.draft ? 'draft' : 'batch');
    const [batchText, setBatchText] = useState('');

    const draft = record?.draft ?? null;
    const published = record?.published ?? null;
    const tailLocations = useMemo(() => (draft ? getTailWordLocations(draft.lyrics) : []), [draft]);
    const tailBoundaries = useMemo(() => {
        if (!draft) {
            return [];
        }
        const ids = new Set(
            tailLocations.map(
                (location) =>
                    `${location.lineIndex}:${location.cueLineIndex}:${location.wordIndex}`,
            ),
        );
        return draft.wordBoundaries.filter((boundary) => ids.has(boundary.id));
    }, [draft, tailLocations]);

    const handleImport = useCallback(
        (input: string) => {
            try {
                const result = parseKaraokeBatchInput(input);
                const nextDraft = importKaraokeBatch(recordKey, song, input);
                setTab('draft');
                toast.success({
                    message: `Imported ${result.lyrics.length} lines as an unpublished draft. Confirmed lyrics were not changed.`,
                    title: 'Batch imported',
                });
                return nextDraft;
            } catch (error) {
                toast.error({
                    message: error instanceof Error ? error.message : 'Could not import lyrics.',
                    title: 'Import failed',
                });
                return null;
            }
        },
        [recordKey, song],
    );

    const handleLoadSample = useCallback(() => {
        setBatchText(KARAOKE_SAMPLE_INPUT);
        handleImport(KARAOKE_SAMPLE_INPUT);
    }, [handleImport]);

    const handlePublish = useCallback(() => {
        const nextRecord = publishKaraokeDraft(recordKey);
        if (!nextRecord?.published) {
            toast.error({ message: 'There is no draft to publish.', title: 'Publish failed' });
            return;
        }

        setTab('published');
        toast.success({
            message: `Published lyric version ${nextRecord.published.version}. The player and lyrics detail now use this snapshot.`,
            title: 'Lyrics published',
        });
    }, [recordKey]);

    const handleDiscard = useCallback(() => {
        discardKaraokeDraft(recordKey);
        setTab(published ? 'published' : 'batch');
        toast.info({
            message: 'Unpublished draft was discarded. Confirmed lyrics remain unchanged.',
        });
    }, [published, recordKey]);

    const handleFileChange = useCallback(async (value: File | File[] | null) => {
        const file = Array.isArray(value) ? value[0] : value;
        if (!file) {
            return;
        }

        setBatchText(await file.text());
    }, []);

    return (
        <Stack className={styles.editor} data-testid="karaoke-editor-modal" gap="sm">
            <Group className={styles.statusRow}>
                <Text fw={700} size="lg">
                    {song.name}
                    {song.artistName ? ` - ${song.artistName}` : ''}
                </Text>
                {published ? (
                    <Badge color="green" data-testid="karaoke-published-version" variant="light">
                        Published v{published.version}
                    </Badge>
                ) : (
                    <Badge color="gray" variant="light">
                        No published version
                    </Badge>
                )}
                {draft ? (
                    <Badge color="orange" data-testid="karaoke-draft-status" variant="light">
                        Draft from v{draft.baseVersion ?? 'none'} - autosaved
                    </Badge>
                ) : null}
            </Group>

            <Tabs
                className={styles.tabs}
                onChange={(value) => setTab((value as EditorTab) ?? 'batch')}
                value={tab}
            >
                <Tabs.List>
                    <Tabs.Tab value="draft">Tail words and offset</Tabs.Tab>
                    <Tabs.Tab value="published">Confirmed lyrics</Tabs.Tab>
                    <Tabs.Tab value="batch">Batch import</Tabs.Tab>
                </Tabs.List>

                <Tabs.Panel className={styles.tabPanel} value="draft">
                    {!draft ? (
                        <div className={styles.panel}>
                            <Stack align="center" justify="center" h="100%">
                                <Text isMuted>
                                    Import a batch or load the two-line sample to edit tail words.
                                </Text>
                                <Group>
                                    <Button onClick={handleLoadSample} variant="filled">
                                        Load sample
                                    </Button>
                                    <Button onClick={() => setTab('batch')} variant="default">
                                        Paste batch
                                    </Button>
                                </Group>
                            </Stack>
                        </div>
                    ) : (
                        <div className={styles.workspace}>
                            <div className={styles.panel}>
                                <Stack gap="md">
                                    <NumberInput
                                        data-testid="karaoke-offset-draft"
                                        description="Draft offset in ms. The confirmed offset stays untouched until publish."
                                        label="Offset draft"
                                        onChange={(value) =>
                                            updateKaraokeDraftOffset(recordKey, Number(value) || 0)
                                        }
                                        value={draft.offsetMs}
                                        width="180px"
                                    />
                                    {tailLocations.map((location) => {
                                        const key = `${location.lineIndex}-${location.cueLineIndex}-${location.wordIndex}`;

                                        return (
                                            <div className={styles.tailCard} key={key}>
                                                <Stack gap="sm">
                                                    <Text fw={600} size="sm">
                                                        Line {location.lineIndex + 1} - tail word
                                                    </Text>
                                                    <Text isMuted size="xs">
                                                        {location.lineText}
                                                    </Text>
                                                    <div className={styles.tailGrid}>
                                                        <TextInput
                                                            aria-label={`Line ${location.lineIndex + 1} tail word text`}
                                                            label="Word"
                                                            onChange={(value) =>
                                                                updateKaraokeDraftWord(
                                                                    recordKey,
                                                                    location,
                                                                    {
                                                                        text: value.currentTarget
                                                                            .value,
                                                                    },
                                                                )
                                                            }
                                                            value={location.word.text}
                                                        />
                                                        <NumberInput
                                                            data-testid={`karaoke-tail-start-${location.lineIndex}`}
                                                            label="Start ms"
                                                            min={0}
                                                            onChange={(value) =>
                                                                updateKaraokeDraftWord(
                                                                    recordKey,
                                                                    location,
                                                                    {
                                                                        startMs: Number(value) || 0,
                                                                    },
                                                                )
                                                            }
                                                            value={Math.round(
                                                                location.word.startMs,
                                                            )}
                                                        />
                                                        <NumberInput
                                                            data-testid={`karaoke-tail-end-${location.lineIndex}`}
                                                            label="End ms"
                                                            min={0}
                                                            onChange={(value) =>
                                                                updateKaraokeDraftWord(
                                                                    recordKey,
                                                                    location,
                                                                    {
                                                                        endMs: Number(value) || 0,
                                                                    },
                                                                )
                                                            }
                                                            value={Math.round(location.word.endMs)}
                                                        />
                                                    </div>
                                                </Stack>
                                            </div>
                                        );
                                    })}
                                </Stack>
                            </div>
                            <div className={styles.panel}>
                                <BoundaryInspector boundaries={tailBoundaries} initialTimeMs={0} />
                            </div>
                        </div>
                    )}
                </Tabs.Panel>

                <Tabs.Panel className={styles.tabPanel} value="published">
                    <div className={styles.panel}>
                        {!published ? (
                            <Stack align="center" gap="sm" justify="center" h="100%">
                                <Text isMuted>
                                    No confirmed lyric version exists. Publish a draft to make it
                                    available in the full-screen player and lyrics detail.
                                </Text>
                                <Button onClick={() => setTab('batch')} variant="filled">
                                    Import lyrics
                                </Button>
                            </Stack>
                        ) : (
                            <Stack gap="md">
                                <Group>
                                    <Badge color="green" variant="light">
                                        Version {published.version}
                                    </Badge>
                                    <Text size="sm">
                                        Published {new Date(published.publishedAt).toLocaleString()}
                                    </Text>
                                    <Text size="sm">Offset {formatTime(published.offsetMs)}</Text>
                                </Group>
                                <Text isMuted size="sm">
                                    This snapshot is the only lyrics document used by playback.
                                    Draft edits are restored separately after reopening and cannot
                                    overwrite it.
                                </Text>
                                <table className={styles.table}>
                                    <thead>
                                        <tr>
                                            <th>Line</th>
                                            <th>Raw boundary</th>
                                            <th>Playback boundary after offset</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {published.lineBoundaries.map((boundary) => (
                                            <tr key={boundary.lineIndex}>
                                                <td>{boundary.lineIndex + 1}</td>
                                                <td>
                                                    {formatTime(boundary.startMs)} -{' '}
                                                    {formatTime(boundary.endMs)}
                                                </td>
                                                <td>
                                                    {formatTime(boundary.playbackStartMs)} -{' '}
                                                    {formatTime(boundary.playbackEndMs)}
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </Stack>
                        )}
                    </div>
                </Tabs.Panel>

                <Tabs.Panel className={styles.tabPanel} value="batch">
                    <div className={styles.panel}>
                        <Stack gap="md">
                            <FileInput
                                accept=".json,.lrc,.txt,application/json,text/plain"
                                data-testid="karaoke-batch-file"
                                label="Import a batch file"
                                onChange={handleFileChange}
                            />
                            <Textarea
                                autosize
                                data-testid="karaoke-batch-text"
                                minRows={10}
                                onChange={(event) => setBatchText(event.currentTarget.value)}
                                placeholder={
                                    'Paste JSON word cues or timestamped LRC lines.\n\nJSON example:\n[{"startMs":1000,"text":"Hello","cueLines":[{"index":0,"startMs":1000,"endMs":2000,"value":"Hello world","words":[{"text":"Hello","startMs":1000,"endMs":1500},{"text":"world","startMs":1500,"endMs":2000}]}]}]'
                                }
                                value={batchText}
                            />
                            <Group justify="space-between">
                                <Button
                                    data-testid="karaoke-load-sample"
                                    onClick={handleLoadSample}
                                    variant="default"
                                >
                                    Load two-tail sample
                                </Button>
                                <Button
                                    data-testid="karaoke-import-batch"
                                    disabled={!batchText.trim()}
                                    onClick={() => handleImport(batchText)}
                                    variant="filled"
                                >
                                    Import batch as draft
                                </Button>
                            </Group>
                        </Stack>
                    </div>
                </Tabs.Panel>
            </Tabs>

            <Group className={styles.footer}>
                <Button
                    data-testid="karaoke-discard"
                    disabled={!draft}
                    onClick={handleDiscard}
                    variant="default"
                >
                    Discard draft
                </Button>
                <Button onClick={() => closeAllModals()} variant="default">
                    Close
                </Button>
                <Button
                    data-testid="karaoke-publish"
                    disabled={!draft}
                    onClick={handlePublish}
                    variant="filled"
                >
                    Publish confirmed version
                </Button>
            </Group>
        </Stack>
    );
};

export const openKaraokeEditorModal = (song: QueueSong): void => {
    const recordKey = `${song._serverId || 'local'}::${song.id}`;
    openModal({
        children: <KaraokeEditorModalContent recordKey={recordKey} song={song} />,
        size: 'xl',
        styles: {
            body: {
                height: 'min(82vh, 780px)',
            },
        },
        title: 'Karaoke editor',
    });
};
