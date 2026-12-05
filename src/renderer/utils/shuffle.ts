export function shuffle<T>(array: T[]): T[] {
    return shuffleInPlace(array.slice());
}

export function shuffleInPlace<T>(array: T[]): T[] {
    for (let i = array.length - 1; i > 0; i--) {
        const j = Math.floor(cryptoRandom() * (i + 1));
        [array[i], array[j]] = [array[j], array[i]];
    }
    return array;
}

/**
 * A shuffle order is valid when it is a permutation of every queue position.
 * Persisted orders can outlive the queue they were made for, so callers must
 * check this before mapping an index through the order.
 */
export function isValidShuffleOrder(shuffled: readonly number[], length: number): boolean {
    if (shuffled.length !== length) {
        return false;
    }

    const seen = new Set<number>();
    for (const index of shuffled) {
        if (!Number.isInteger(index) || index < 0 || index >= length || seen.has(index)) {
            return false;
        }
        seen.add(index);
    }

    return true;
}

/**
 * Builds a shuffle order with an optional queue position in the first slot.
 * Keeping the playing track first makes "enable shuffle" and "shuffle again"
 * safe to repeat without moving playback to another track.
 */
export function createShuffleOrder(length: number, firstIndex?: number): number[] {
    const indexes = Array.from({ length }, (_, i) => i);

    if (firstIndex === undefined || firstIndex < 0 || firstIndex >= length) {
        return shuffleInPlace(indexes);
    }

    const [anchor] = indexes.splice(firstIndex, 1);
    return [anchor, ...shuffleInPlace(indexes)];
}

export function findShufflePosition(
    queueIndex: number,
    shuffled: readonly number[],
): number | undefined {
    const position = shuffled.findIndex((index) => index === queueIndex);
    return position === -1 ? undefined : position;
}

const randomBuffer = new Uint32Array(1);

/**
 * Returns a cryptographically secure random float in [0, 1),
 * matching the contract of Math.random().
 */
function cryptoRandom(): number {
    crypto.getRandomValues(randomBuffer);
    return randomBuffer[0] / 0x100000000;
}
