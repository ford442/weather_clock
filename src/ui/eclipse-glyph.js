/**
 * The one graphic that marks an eclipse day on a timeline column or forecast
 * card. No text: a solar eclipse is a sun with the moon's disk across it (a
 * ring for annular, a black disk in a white corona for total); a lunar
 * eclipse is a moon with the Earth's shadow on it (copper when total).
 */

/**
 * @param {CanvasRenderingContext2D} ctx
 * @param {number} x - Centre.
 * @param {number} y
 * @param {number} r - Disk radius.
 * @param {{type: 'solar'|'lunar', kind: string}} eclipse
 */
export function drawEclipseGlyph(ctx, x, y, r, eclipse) {
    ctx.save();
    if (eclipse.type === 'solar') {
        if (eclipse.kind === 'total' || eclipse.kind === 'hybrid') {
            const corona = ctx.createRadialGradient(x, y, r * 0.9, x, y, r * 2.1);
            corona.addColorStop(0, 'rgba(235,240,255,0.95)');
            corona.addColorStop(1, 'rgba(200,215,255,0)');
            ctx.fillStyle = corona;
            ctx.beginPath();
            ctx.arc(x, y, r * 2.1, 0, Math.PI * 2);
            ctx.fill();
        }
        ctx.fillStyle = '#fde047';
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
        // The moon's disk: centred for a central eclipse, offset for a partial.
        const offset = eclipse.kind === 'partial' ? r * 0.55 : 0;
        const moonR = eclipse.kind === 'annular' ? r * 0.78 : r * (eclipse.kind === 'partial' ? 0.95 : 1.02);
        ctx.fillStyle = '#0b1020';
        ctx.beginPath();
        ctx.arc(x + offset, y - offset * 0.4, moonR, 0, Math.PI * 2);
        ctx.fill();
    } else {
        ctx.fillStyle = '#e2e8f0';
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.clip();
        // The Earth's shadow: a larger disk sliding across (covering it when total).
        const shadowR = r * 2.6;
        const offset = eclipse.kind === 'total' ? 0 : eclipse.kind === 'partial' ? r * 2.6 : r * 3.4;
        ctx.fillStyle = eclipse.kind === 'penumbral' ? 'rgba(60,50,60,0.45)' : 'rgba(160,62,28,0.92)';
        ctx.beginPath();
        ctx.arc(x - offset, y + offset * 0.25, shadowR, 0, Math.PI * 2);
        ctx.fill();
    }
    ctx.restore();
}
