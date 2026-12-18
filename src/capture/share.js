// Download / Web Share helper for exported blobs.

/**
 * Share a blob via the Web Share API when file sharing is available
 * (one-tap mobile sharing), otherwise trigger a regular download.
 * @param {Blob} blob
 * @param {string} filename
 * @param {{url?: string}} [options] url: a link to the moment, shared with the file where supported
 * @returns {Promise<'shared'|'downloaded'|'aborted'>}
 */
export async function shareOrDownload(blob, filename, { url } = {}) {
    const file = new File([blob], filename, { type: blob.type });
    if (typeof navigator !== 'undefined' && navigator.canShare?.({ files: [file] })) {
        try {
            /** @type {ShareData} */
            const data = { files: [file], title: filename };
            if (url && navigator.canShare({ files: [file], url })) data.url = url;
            await navigator.share(data);
            return 'shared';
        } catch (error) {
            if (/** @type {Error|undefined} */ (error)?.name === 'AbortError') return 'aborted';
            // Fall through to a regular download on share failure.
        }
    }

    const objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 5000);
    return 'downloaded';
}

/**
 * Share a link to a moment: the Web Share sheet where there is one, else the
 * clipboard. The link carries only what the hash encodes (see app/share-state.js).
 * @param {string} url
 * @param {string} [title]
 * @returns {Promise<'shared'|'copied'|'aborted'|'failed'>}
 */
export async function shareLink(url, title = document.title) {
    if (typeof navigator !== 'undefined' && navigator.share && navigator.canShare?.({ url })) {
        try {
            await navigator.share({ url, title });
            return 'shared';
        } catch (error) {
            if (/** @type {Error} */ (error)?.name === 'AbortError') return 'aborted';
        }
    }
    try {
        await navigator.clipboard.writeText(url);
        return 'copied';
    } catch {
        return 'failed';
    }
}
