import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parsePartialIsoDate, parsePartialIsoDateFromApi } from '/@/shared/api/partial-iso-date';

import { Library, StaleLibraryVersionError } from './library';

let checks = 0;

const check = (condition: boolean, label: string): void => {
    checks += 1;
    assert(condition, label);
    console.log(`ok ${checks} - ${label}`);
};

const writeTrack = async (
    root: string,
    name: string,
    metadata: Record<string, unknown>,
): Promise<string> => {
    const filePath = path.join(root, name);
    await fs.writeFile(filePath, '');
    await fs.writeFile(`${filePath}.meta.json`, JSON.stringify(metadata));
    return filePath;
};

const printScan = (scan: ReturnType<Library['getScanRecords']>[number]): void => {
    const batches = scan.batches
        .map((batch) => `b${batch.index}@v${batch.version}(${batch.fileCount} files)`)
        .join(', ');
    console.log(
        `scan #${scan.id} ${scan.status} start=v${scan.startVersion} end=v${scan.version} ` +
            `scanned=${scan.scanned} added=${scan.added} updated=${scan.updated} ` +
            `removed=${scan.removed} quarantined=${scan.quarantined} batches=[${batches}]`,
    );
};

const run = async (): Promise<void> => {
    check(parsePartialIsoDate('2023-02-31').date === null, 'rejects a nonexistent February day');
    check(parsePartialIsoDate('2024-02-29').date === '2024-02-29', 'accepts a real leap day');
    check(
        parsePartialIsoDateFromApi('2023-02-31T23:59:59Z').date === null,
        'rejects a full timestamp with a nonexistent date',
    );
    check(
        parsePartialIsoDateFromApi('2023-02-31T08:15:00Z').date === null,
        'does not collapse different bad timestamps into one date',
    );

    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'feishin-library-'));
    console.log(`Library root: ${root}`);

    await writeTrack(root, '01-invalid-day.mp3', {
        artist: 'Anomaly Artist',
        releaseDate: '2023-02-31',
        title: 'Invalid February Day',
    });
    await writeTrack(root, '02-invalid-month.mp3', {
        artist: 'Anomaly Artist',
        releaseDate: '2023-13-01',
        title: 'Invalid Month',
    });
    await writeTrack(root, '03-invalid-timestamp.mp3', {
        artist: 'Anomaly Artist',
        releaseDate: '2023-02-31T23:59:59Z',
        title: 'Invalid Timestamp Late',
    });
    await writeTrack(root, '04-invalid-timestamp.mp3', {
        artist: 'Anomaly Artist',
        releaseDate: '2023-02-31T08:15:00Z',
        title: 'Invalid Timestamp Early',
    });

    const library = new Library({ root });
    const versionBeforeScan = library.version;

    // Batch 1 and 2 both contain impossible calendar dates.
    const anomalies = await library.scan({ batchSize: 2 });
    printScan(anomalies);
    check(anomalies.status === 'completed', 'anomaly scan completed');
    check(anomalies.batches.length === 2, 'anomaly scan produced two committed batches');
    check(
        anomalies.batches.every((batch) => batch.version > anomalies.startVersion),
        'each batch has a newer versioned commit',
    );
    check(library.getSongs().songs.length === 0, 'invalid release dates are not published');
    check(library.getQuarantine().length === 4, 'all invalid release dates entered quarantine');
    check(
        library
            .getQuarantine()
            .every((entry) => entry.reason === 'invalid-date' && entry.retryable),
        'quarantine entries are retryable invalid-date failures',
    );

    // A filter result pinned to the pre-scan version must not survive the scan.
    assert.throws(
        () => library.filterSongs({ releaseDate: '2023-02-31' }, versionBeforeScan),
        StaleLibraryVersionError,
    );
    console.log(`ok ${++checks} - stale pre-scan filter version is rejected`);

    const impossibleDateFilter = library.filterSongs({
        releaseDate: '2023-02-31',
    });
    check(impossibleDateFilter.songs.length === 0, 'Feb 31 never matches a published song');
    check(
        impossibleDateFilter.version === library.getSongs().version,
        'song list and filter result share the current commit version',
    );

    await writeTrack(root, '10-leap.mp3', {
        artist: 'Valid Artist',
        releaseDate: '2024-02-29',
        title: 'Leap Day',
    });
    await writeTrack(root, '11-valid.mp3', {
        artist: 'Valid Artist',
        releaseDate: '2023-07-15',
        title: 'Summer Song',
    });
    await writeTrack(root, '12-year.mp3', {
        artist: 'Valid Artist',
        releaseDate: '2023',
        title: 'Year Only',
    });
    await writeTrack(root, '13-valid-timestamp.mp3', {
        artist: 'Valid Artist',
        releaseDate: '2023-12-31T23:59:59Z',
        title: 'New Year Timestamp',
    });

    const valid = await library.scan({ batchSize: 2 });
    printScan(valid);
    check(valid.status === 'completed', 'valid scan completed');
    check(library.getSongs().songs.length === 4, 'valid dates are published');
    check(
        library.getSongs().songs.find((song) => song.id.endsWith('13-valid-timestamp.mp3'))
            ?.releaseDate === '2023-12-31',
        'valid full timestamp keeps its validated date',
    );

    const yearFilter = library.filterSongs({ releaseYear: 2023 });
    check(
        yearFilter.songs.length === 3,
        'release-year filter is rebuilt from the published commit',
    );
    check(
        library.searchSongs('leap').songs.length === 1,
        'search index is rebuilt from the published commit',
    );
    check(
        yearFilter.version === library.searchSongs('leap').version &&
            yearFilter.version === library.getSongs().version,
        'song list, filters and search all report the same version',
    );
    check(
        valid.batches[valid.batches.length - 1].version === yearFilter.version,
        'latest committed batch version matches the song list version',
    );

    await writeTrack(root, '000-interrupt-valid.mp3', {
        artist: 'Interrupt Artist',
        releaseDate: '2025-01-15',
        title: 'Interrupted Valid',
    });
    await writeTrack(root, '001-interrupt-invalid.mp3', {
        artist: 'Interrupt Artist',
        releaseDate: '2024-02-31',
        title: 'Interrupted Invalid',
    });

    const controller = new AbortController();
    const interrupted = await library.scan({
        batchSize: 1,
        onBatch: () => controller.abort(),
        signal: controller.signal,
    });
    printScan(interrupted);
    check(interrupted.status === 'interrupted', 'scan stops when interrupted');
    check(interrupted.batches.length === 1, 'committed batches survive an interrupted scan');
    check(
        library.getSongs().songs.some((song) => song.id.endsWith('000-interrupt-valid.mp3')),
        'batch committed before interruption is published',
    );
    check(
        !library.getQuarantine().some((entry) => entry.path.endsWith('001-interrupt-invalid.mp3')),
        'discarded in-flight anomaly is not quarantined',
    );

    const deletedPath = path.join(root, '11-valid.mp3');
    await fs.unlink(deletedPath);
    const abortedBeforeBatch = new AbortController();
    abortedBeforeBatch.abort();

    const deletionScan = await library.scan({
        batchSize: 1,
        signal: abortedBeforeBatch.signal,
    });
    printScan(deletionScan);
    check(
        deletionScan.status === 'interrupted',
        'deletion reconciliation also survives interruption',
    );
    check(deletionScan.batches.length === 0, 'interrupted scan before a batch commits no batch');
    check(deletionScan.removed === 1, 'deleted source is reflected in the scan record');
    check(
        !library.getSongs().songs.some((song) => song.id.endsWith('11-valid.mp3')),
        'deleted source file is removed from the song list',
    );
    check(
        library.filterSongs({ releaseYear: 2023 }).songs.length === 2,
        'deleted source file is removed from filter results',
    );
    check(
        deletionScan.version === library.getSongs().version,
        'deletion commit is shared by song list and scan record',
    );

    await writeTrack(root, '01-invalid-day.mp3', {
        artist: 'Anomaly Artist',
        releaseDate: '2024-02-29',
        title: 'Fixed February Day',
    });
    await writeTrack(root, '03-invalid-timestamp.mp3', {
        artist: 'Anomaly Artist',
        releaseDate: '2024-02-29T12:00:00Z',
        title: 'Fixed Timestamp',
    });

    const retry = await library.retryQuarantine();
    check(retry.retried === 4, 'retry examines the whole quarantine');
    check(retry.recovered.length === 2, 'fixed metadata recovers from quarantine');
    check(retry.stillQuarantined.length === 2, 'remaining bad metadata stays retryable');
    check(library.getQuarantine().length === 2, 'recovered entries leave quarantine');
    check(library.getSongs().songs.length === 6, 'recovered metadata joins the published commit');
    check(
        retry.version === library.getSongs().version,
        'retry recovery publishes one shared version',
    );
    check(
        retry.stillQuarantined.every((entry) => entry.attempts > 1),
        'unrecovered entries record their retry attempt',
    );

    const finalVersion = library.getSongs().version;
    const finalFilter = library.filterSongs({ releaseYear: 2023 }, finalVersion);
    const finalSearch = library.searchSongs('leap', finalVersion);
    check(finalFilter.version === finalVersion, 'final filter uses the current version');
    check(finalSearch.version === finalVersion, 'final search uses the current version');

    console.log('\n=== Final view ===');
    console.log(`version: ${finalVersion}`);
    console.log(
        `songs: ${library
            .getSongs()
            .songs.map((song) => song.title)
            .join(' | ')}`,
    );
    console.log(
        `filter releaseYear=2023: ${finalFilter.songs.map((song) => song.title).join(' | ')}`,
    );
    console.log(`search "leap": ${finalSearch.songs.map((song) => song.title).join(' | ')}`);
    console.log('\n=== Scan records ===');
    for (const scan of library.getScanRecords()) {
        printScan(scan);
    }
    console.log('\n=== Quarantine ===');
    for (const entry of library.getQuarantine()) {
        console.log(
            `${path.basename(entry.path)} ${entry.reason} attempts=${entry.attempts} ` +
                `raw=${JSON.stringify(entry.rawValue)}`,
        );
    }
    console.log(`\nAssertions passed: ${checks}`);
};

run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
