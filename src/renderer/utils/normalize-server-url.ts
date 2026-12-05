import { ServerListItem } from '/@/shared/types/domain-types';

export const normalizeServerUrl = (url: string) => {
    // Remove all trailing slashes so concatenated paths never end up with
    // consecutive separators (e.g. "https://host/subpath//" + "/rest")
    return url.trim().replace(/\/+$/, '');
};

export const getServerUrl = (
    server: null | ServerListItem | undefined,
    forceRemoteUrl?: boolean,
): string | undefined => {
    if (!server) {
        return undefined;
    }

    if (!forceRemoteUrl && !server.preferRemoteUrl) {
        return server.url;
    }

    if (!server.remoteUrl) {
        return server.url;
    }

    return server.remoteUrl;
};
