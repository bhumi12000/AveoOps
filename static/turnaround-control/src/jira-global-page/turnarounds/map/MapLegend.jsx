/**
 * Legend for the map's colours and line styles, as plain HTML so it wraps on
 * narrow screens and is read by screen readers.
 */
import React from 'react';

const ITEMS = [
  { className: 'legend-swatch map-bar-done', label: 'Done' },
  { className: 'legend-swatch map-bar-running', label: 'Running' },
  { className: 'legend-swatch map-bar-pending', label: 'Waiting' },
  { className: 'legend-swatch map-bar-late', label: 'Late or delayed' },
  { className: 'legend-swatch map-bar-overrun', label: 'Overrunning' },
  { className: 'legend-swatch legend-forecast', label: 'Forecast' },
  { className: 'legend-swatch legend-ghost', label: 'Plan' },
  { className: 'legend-line legend-critical', label: 'Critical path' },
  { className: 'legend-line legend-now', label: 'Now' },
  { className: 'legend-line legend-scheduled', label: 'Scheduled off-block' },
  { className: 'legend-line legend-predicted', label: 'Predicted off-block' },
];

export default function MapLegend() {
  return (
    <ul className="map-legend" aria-label="Map legend">
      {ITEMS.map((item) => (
        <li key={item.label}>
          <span className={item.className} aria-hidden="true" />
          {item.label}
        </li>
      ))}
    </ul>
  );
}
