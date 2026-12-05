import { ipcRenderer } from 'electron';

import {
    type LibraryFilter,
    type LibraryQueryResult,
    type QuarantineEntry,
    type RetryQuarantineResult,
    type ScanRecord,
} from '../main/features/core/library/library';

export const library = {
    filter: (filter: LibraryFilter, version?: number): Promise<LibraryQueryResult> => {
        return ipcRenderer.invoke('library-filter', filter, version);
    },
    getQuarantine: (): Promise<QuarantineEntry[]> => {
        return ipcRenderer.invoke('library-quarantine');
    },
    getScanRecords: (): Promise<ScanRecord[]> => {
        return ipcRenderer.invoke('library-scan-records');
    },
    getSongs: (version?: number): Promise<LibraryQueryResult> => {
        return ipcRenderer.invoke('library-songs', version);
    },
    interrupt: (): Promise<boolean> => {
        return ipcRenderer.invoke('library-interrupt');
    },
    open: (root: string): Promise<{ root: string; version: number }> => {
        return ipcRenderer.invoke('library-open', root);
    },
    retryQuarantine: (): Promise<RetryQuarantineResult> => {
        return ipcRenderer.invoke('library-retry-quarantine');
    },
    scan: (options?: { batchSize?: number }): Promise<ScanRecord> => {
        return ipcRenderer.invoke('library-scan', options);
    },
    search: (query: string, version?: number): Promise<LibraryQueryResult> => {
        return ipcRenderer.invoke('library-search', query, version);
    },
};

export type Library = typeof library;
