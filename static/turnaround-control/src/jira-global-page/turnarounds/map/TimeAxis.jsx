/**
 * The time axis at the top of the map, with a faint vertical grid line per tick.
 * Times are shown in the viewer's local time zone.
 */
import React from 'react';
import { formatTime } from '../../lib/format';

/**
 * @param {{ layout: ReturnType<typeof import('../../lib/mapLayout.js').computeMapLayout> }} props
 */
export default function TimeAxis({ layout }) {
  return (
    <g className="map-axis" aria-hidden="true">
      {layout.ticks.map((tick) => (
        <g key={tick.ms}>
          <line className="map-grid" x1={tick.x} x2={tick.x} y1={layout.plot.top - 6} y2={layout.plot.bottom} />
          <text className="map-tick" x={tick.x} y={layout.plot.top - 12} textAnchor="middle">
            {formatTime(new Date(tick.ms).toISOString())}
          </text>
        </g>
      ))}
    </g>
  );
}
