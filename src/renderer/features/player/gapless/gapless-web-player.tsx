import { useEffect, useMemo, useRef, useState } from 'react';

import { usePlayerEvents } from '/@/renderer/features/player/audio-player/hooks/use-player-events';
import { useSongUrl } from '/@/renderer/features/player/audio-player/hooks/use-stream-url';
import { useWebAudio } from '/@/renderer/features/player/hooks/use-webaudio';
import {
    setTimestamp,
    useMpvSettings,
    usePlaybackSettings,
    usePlayerData,
    usePlayerMuted,
    usePlayerRepeat,
    usePlayerSpeed,
    usePlayerStoreBase,
    usePlayerVolume,
    useTimestampStoreBase,
} from '/@/renderer/store';
import { logger } from '/@/renderer/utils/logger';
import { toast } from '/@/shared/components/toast/toast';
import { QueueSong } from '/@/shared/types/domain-types';
import { PlayerRepeat, PlayerStatus } from '/@/shared/types/types';

import { GaplessEngine } from './gapless-engine';
import { GaplessTrackDescriptor } from './gapless-format';

function toTrackDescriptor(song: QueueSong, url: string): GaplessTrackDescriptor {
    return {
        key: song._uniqueId,
        url,
        container: song.container,
        codec: song.codec,
        sampleRate: song.sampleRate,
        channels: song.channels,
        durationSec: song.duration,
    };
}

function calculateReplayGain(
    song: QueueSong | undefined,
    settings: ReturnType<typeof useMpvSettings>,
): number {
    if (!song || settings.replayGainMode === 'no') {
        return 1;
    }

    let gain: number | undefined;
    let peak: number | undefined;

    if (settings.replayGainMode === 'track') {
        gain = song.gain?.track ?? song.gain?.album;
        peak = song.peak?.track ?? song.peak?.album;
    } else {
        gain = song.gain?.album ?? song.gain?.track;
        peak = song.peak?.album ?? song.peak?.track;
    }

    if (gain === undefined) {
        gain = settings.replayGainFallbackDB;
    }
    if (gain === undefined) {
        return 1;
    }

    const preAmp = settings.replayGainPreampDB ?? 0;
    const expectedGain = 10 ** ((gain + preAmp) / 20);
    if (!Number.isFinite(expectedGain)) {
        return 1;
    }

    if (settings.replayGainClip) {
        return Math.min(expectedGain, 1 / (peak ?? 1));
    }
    return expectedGain;
}

export function GaplessWebPlayer() {
    const playerData = usePlayerData();
    const repeat = usePlayerRepeat();
    const volume = usePlayerVolume();
    const muted = usePlayerMuted();
    const speed = usePlayerSpeed();
    const playbackSettings = usePlaybackSettings();
    const mpvSettings = useMpvSettings();
    const { webAudio } = useWebAudio();

    const engineRef = useRef<GaplessEngine | null>(null);
    const [engineReady, setEngineReady] = useState(0);
    const currentUrl = useSongUrl(
        playerData.currentSong,
        true,
        playbackSettings.transcode,
    );
    const nextUrl = useSongUrl(playerData.nextSong, false, playbackSettings.transcode);

    const currentDescriptor = useMemo(
        () =>
            playerData.currentSong && currentUrl
                ? toTrackDescriptor(playerData.currentSong, currentUrl)
                : null,
        [playerData.currentSong, currentUrl],
    );
    const nextDescriptor = useMemo(
        () =>
            playerData.nextSong && nextUrl
                ? toTrackDescriptor(playerData.nextSong, nextUrl)
                : null,
        [playerData.nextSong, nextUrl],
    );
    const replayGain = useMemo(
        () => calculateReplayGain(playerData.currentSong, mpvSettings),
        [playerData.currentSong, mpvSettings],
    );

    const sharedContext = webAudio?.context;
    const sharedOutput = webAudio?.gains?.[0] ?? null;

    useEffect(() => {
        // The shared WebAudio provider creates its context in a sibling effect.
        if (playbackSettings.webAudio && !sharedContext) {
            return undefined;
        }

        const ownsContext = !sharedContext;
        const context =
            sharedContext ??
            new AudioContext({
                latencyHint: 'playback',
            });

        const engine = new GaplessEngine({
            context,
            output: sharedOutput,
            callbacks: {
                onPosition: ({ seconds }) => {
                    setTimestamp(seconds);
                },
                onBoundary: () => {
                    // The transport has already scheduled the next track at the exact sample boundary.
                    // Let the existing store/scrobble/UI flow confirm the track change.
                    usePlayerStoreBase.getState().mediaAutoNext();
                },
                onEnded: () => {
                    usePlayerStoreBase.getState().mediaAutoNext();
                },
                onError: (error, key) => {
                    logger.error('Gapless playback error', { error, key });
                    usePlayerStoreBase.getState().mediaPause();
                    toast.error({ message: 'Playback paused due to an audio error' });
                },
            },
        });

        engineRef.current = engine;
        engine.setVolume(volume / 100, muted, replayGain);
        engine.setRate(speed);
        engine.setLoopOne(repeat === PlayerRepeat.ONE);
        (window as unknown as { __FEISHIN_GAPLESS_ENGINE__?: GaplessEngine }).__FEISHIN_GAPLESS_ENGINE__ =
            engine;
        setEngineReady((value) => value + 1);

        const handlePageHide = () => {
            engine.handlePageHide();
        };
        window.addEventListener('pagehide', handlePageHide);

        return () => {
            window.removeEventListener('pagehide', handlePageHide);
            engine.dispose();
            engineRef.current = null;
            setEngineReady((value) => value + 1);
            delete (window as unknown as { __FEISHIN_GAPLESS_ENGINE__?: GaplessEngine })
                .__FEISHIN_GAPLESS_ENGINE__;
            if (ownsContext) {
                void context.close().catch(() => {});
            }
        };
        // Volume/rate/repeat are pushed through the dedicated effects below.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [playbackSettings.webAudio, sharedContext, sharedOutput]);

    useEffect(() => {
        const engine = engineRef.current;
        if (!engine || !currentDescriptor) {
            return;
        }

        const storeStatus = usePlayerStoreBase.getState().player.status;
        const adopted = engine.syncCurrent(currentDescriptor, {
            positionSec: useTimestampStoreBase.getState().timestamp,
            autoplay: storeStatus === PlayerStatus.PLAYING,
        });
        engine.setNext(nextDescriptor);

        if (!adopted && storeStatus === PlayerStatus.PLAYING) {
            void engine.play();
        }
    }, [engineReady, currentDescriptor, nextDescriptor]);

    usePlayerEvents(
        {
            onPlayerStatus: (properties) => {
                const engine = engineRef.current;
                if (!engine) {
                    return;
                }

                if (properties.status === PlayerStatus.PLAYING) {
                    // A restored paused session can have its timestamp hydrated after the
                    // engine's initial load. Re-anchor only when the transport is still at zero.
                    const restoredTimestamp = useTimestampStoreBase.getState().timestamp;
                    if (restoredTimestamp > 1 && engine.getPositionSeconds() < 1) {
                        engine.seek(restoredTimestamp, true);
                    } else {
                        void engine.play();
                    }
                } else if (properties.status === PlayerStatus.PAUSED) {
                    engine.pause();
                } else if (properties.status === PlayerStatus.STOPPED) {
                    engine.stop();
                }
            },
            onPlayerSeekToTimestamp: (properties) => {
                engineRef.current?.seek(properties.timestamp);
            },
            onQueueCleared: () => {
                engineRef.current?.stop();
            },
        },
        [],
    );

    useEffect(() => {
        engineRef.current?.setVolume(volume / 100, muted, replayGain);
    }, [volume, muted, replayGain]);

    useEffect(() => {
        engineRef.current?.setRate(speed);
    }, [speed]);

    useEffect(() => {
        engineRef.current?.setLoopOne(repeat === PlayerRepeat.ONE);
    }, [repeat]);

    return <div id="gapless-web-player" style={{ display: 'none' }} aria-hidden="true" />;
}
