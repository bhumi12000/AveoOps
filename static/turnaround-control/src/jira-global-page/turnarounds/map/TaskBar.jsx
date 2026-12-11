/**
 * One task on the map:
 *   - a thin grey bar under it at its planned (baseline) time;
 *   - a solid part for what already happened (done, or running until now);
 *   - a lighter, dashed part for what is still forecast;
 *   - a red outline when the task is on the critical path;
 *   - a small "!" when the crew reported a delay;
 *   - a small flag when AveoOps flagged the task in Jira (Phase 3: not
 *     started on time).
 *
 * It is a keyboard-focusable button: Enter or Space selects it, which opens
 * the task's actions below the map.
 */
import React from 'react';
import { formatTime, STATE_LABELS } from '../../lib/format';

/**
 * @param {{ bar: object, task: object, selected: boolean, onSelect: (key: string) => void }} props
 */
export default function TaskBar({ bar, task, selected, onSelect }) {
  const label =
    `${task.code} ${task.name}, ${STATE_LABELS[task.state] ?? task.state}, ` +
    `forecast ${formatTime(task.forecastStart)} to ${formatTime(task.forecastFinish)}` +
    `${task.critical ? ', critical path' : ''}${task.flags.includes('delayReported') ? ', delay reported' : ''}` +
    `${task.flags.includes('flaggedByAveoOps') ? ', flagged in Jira: not started on time' : ''}`;
  // The hit area spans both the forecast bar and the planned (ghost) bar.
  const hitLeft = Math.min(bar.startX, bar.ghost?.x ?? bar.startX) - 4;
  const hitRight = Math.max(bar.endX, bar.ghost ? bar.ghost.x + bar.ghost.width : bar.endX) + 4;
  const onKeyDown = (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelect(task.key);
    }
  };

  return (
    <g
      className={`map-task map-bar-${bar.colour}${bar.critical ? ' map-critical' : ''}${selected ? ' map-selected' : ''}`}
      role="button"
      tabIndex={0}
      aria-label={label}
      aria-pressed={selected}
      onClick={() => onSelect(task.key)}
      onKeyDown={onKeyDown}
    >
      <title>{label}</title>
      {/* An invisible, row-wide hit area makes small bars easy to tap. */}
      <rect className="map-hit" x={hitLeft} y={bar.y - 6} width={hitRight - hitLeft} height={bar.height + 16} />
      {bar.ghost && <rect className="map-ghost" x={bar.ghost.x} y={bar.ghost.y} width={bar.ghost.width} height={bar.ghost.height} rx="1" />}
      {bar.actual && <rect className="map-actual" x={bar.actual.x} y={bar.y} width={bar.actual.width} height={bar.height} rx="3" />}
      {bar.forecast && <rect className="map-forecast" x={bar.forecast.x} y={bar.y} width={bar.forecast.width} height={bar.height} rx="3" />}
      <rect className="map-outline" x={bar.startX} y={bar.y} width={Math.max(2, bar.endX - bar.startX)} height={bar.height} rx="3" />
      {task.flags.includes('delayReported') && (
        <g className="map-delay-badge" transform={`translate(${bar.endX + 9}, ${bar.centerY - 3})`}>
          <circle r="7" />
          <text y="4" textAnchor="middle">
            !
          </text>
        </g>
      )}
      {task.flags.includes('flaggedByAveoOps') && (
        // A small pennant left of the bar: the Jira Flagged marker.
        <g className="map-flag-badge" transform={`translate(${bar.startX - 12}, ${bar.y - 1})`}>
          <line x1="0" y1="0" x2="0" y2={bar.height + 2} />
          <path d={`M0 0 L8 3 L0 6 Z`} />
        </g>
      )}
    </g>
  );
}
