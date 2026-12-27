/**
 * Finds the next byte that a line based scan has to look at. Nearly all bytes of a message
 * are plain content, so a scan spends its time in here instead of in its own checks
 *
 * @param chunk Bytes to scan
 * @param from Offset to start from
 * @param limit Bytes above this value are skipped
 * @returns Offset of the first byte that is not above the limit, the length of the chunk if there is none
 */
export const skipAbove = (chunk: Uint8Array, from: number, limit: number): number => {
    const { length } = chunk;
    let i = from;
    while (i < length && chunk[i] > limit) {
        i++;
    }
    return i;
};
