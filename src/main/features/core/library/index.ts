import { ipcMain } from 'electron';

import log from '/@/main/logger';

import { Library, type LibraryFilter, type ScanOptions } from './library';

let activeController: AbortController | null = null;
let library: Library | null = null;

const getLibrary = (): Library => {
    if (!library) {
        throw new Error('No library has been opened');
    }

    return library;
};

ipcMain.handle('library-open', (_event, root: string) => {
    library = new Library({ root });
    activeController?.abort();
    log.info('Opened media library', { root });
    return { root, version: library.version };
});

ipcMain.handle('library-scan', async (_event, options?: Pick<ScanOptions, 'batchSize'>) => {
    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;

    try {
        log.info('Starting media library scan', {
            batchSize: options?.batchSize,
            root: getLibrary().root,
        });
        const scan = await getLibrary().scan({
            batchSize: options?.batchSize,
            signal: controller.signal,
        });
        log.info('Finished media library scan', {
            scanId: scan.id,
            status: scan.status,
            version: scan.version,
        });
        return scan;
    } catch (error) {
        log.error('Media library scan failed', { error });
        throw error;
    } finally {
        if (activeController === controller) {
            activeController = null;
        }
    }
});

ipcMain.handle('library-interrupt', () => {
    activeController?.abort();
    return true;
});

ipcMain.handle('library-songs', (_event, version?: number) => {
    return getLibrary().getSongs(version);
});

ipcMain.handle('library-filter', (_event, filter: LibraryFilter, version?: number) => {
    return getLibrary().filterSongs(filter, version);
});

ipcMain.handle('library-search', (_event, query: string, version?: number) => {
    return getLibrary().searchSongs(query, version);
});

ipcMain.handle('library-scan-records', () => {
    return getLibrary().getScanRecords();
});

ipcMain.handle('library-quarantine', () => {
    return getLibrary().getQuarantine();
});

ipcMain.handle('library-retry-quarantine', () => {
    return getLibrary().retryQuarantine();
});
