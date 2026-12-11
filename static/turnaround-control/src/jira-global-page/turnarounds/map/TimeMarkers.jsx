/**
 * Vertical markers across the whole map:
 *   - scheduled on-block (thin, dashed);
 *   - scheduled off-block (dark, dashed): the departure the airline planned;
 *   - predicted off-block (solid; green when on time, red when late);
 *   - a red band between the two when late, labelled "+9 min";
 *   - "now" (blue), or the simulated time during a what-if.
 *
 * `MarkerBand` is drawn behind the bars and `MarkerLines` on top of them.
 */
import React from 'react';
import { formatTime } from '../../lib/format';

const iso = (ms) => new Date(ms).toISOString();

/** The late band, behind everything. */
export function MarkerBand({ layout }) {
  const band = layout.markers.delayBand;
  if (!band) return null;
  return (
    <g className="map-band" aria-hidden="true">
      <rect x={band.x1} y={layout.plot.top} width={Math.max(1, band.x2 - band.x1)} height={layout.plot.bottom - layout.plot.top} />
      <text x={(band.x1 + band.x2) / 2} y={layout.plot.top + 12} textAnchor="middle">
        +{band.minutes} min
      </text>
    </g>
  );
}

/**
 * The marker lines, above the bars.
 * @param {{ layout: object, nowLabel: string }} props `nowLabel` is "Now" or "What-if".
 */
export function MarkerLines({ layout, nowLabel }) {
  const { onBlock, scheduledOffBlock, predictedOffBlock, now } = layout.markers;
  const top = layout.plot.top - 4;
  const bottom = layout.plot.bottom;
  const line = (marker, className, title) =>
    marker && (
      <line className={className} x1={marker.x} x2={marker.x} y1={top} y2={bottom}>
        <title>{title}</title>
      </line>
    );
  return (
    <g className="map-markers">
      {line(onBlock, 'map-marker map-marker-onblock', `Scheduled on-block ${onBlock && formatTime(iso(onBlock.ms))}`)}
      {line(scheduledOffBlock, 'map-marker map-marker-scheduled', `Scheduled off-block ${scheduledOffBlock && formatTime(iso(scheduledOffBlock.ms))}`)}
      {line(
        predictedOffBlock,
        `map-marker map-marker-predicted map-marker-${predictedOffBlock?.tone}`,
        `Predicted off-block ${predictedOffBlock && formatTime(iso(predictedOffBlock.ms))}`,
      )}
      {now && (
        <g className="map-now">
          <line x1={now.x} x2={now.x} y1={top - 6} y2={bottom}>
            <title>{`${nowLabel} ${formatTime(iso(now.ms))}`}</title>
          </line>
          <rect x={now.x - 18} y={top - 18} width="36" height="14" rx="3" />
          <text x={now.x} y={top - 7} textAnchor="middle">
            {nowLabel}
          </text>
        </g>
      )}
    </g>
  );
}
