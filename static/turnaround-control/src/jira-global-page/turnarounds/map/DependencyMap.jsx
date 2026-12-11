/**
 * The Live Dependency Map: every ground task on a time axis, with its
 * dependencies, the critical path, the scheduled and predicted off-block
 * times, and a "now" line.
 *
 * All geometry comes from the pure `computeMapLayout` (lib/mapLayout.js, unit
 * tested); this component measures the space, keeps its own clock for the
 * "now" line, and draws. Selecting a task (click, tap, Enter or Space) tells
 * the page, which shows that task's actions.
 *
 * On narrow screens the plot scrolls sideways; the task names stay put in a
 * separate overlay so you always know which row is which.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { computeMapLayout, ROW_HEIGHT } from '../../lib/mapLayout';
import { formatTime } from '../../lib/format';
import TimeAxis from './TimeAxis';
import DependencyEdges, { EdgeMarkerDefs } from './DependencyEdges';
import TaskBar from './TaskBar';
import { MarkerBand, MarkerLines } from './TimeMarkers';
import MapLegend from './MapLegend';

/** How often the "now" line moves (the data itself is refreshed by polling). */
const NOW_TICK_MS = 30 * 1000;

/** Measures an element's width and follows it as the window or panel resizes. */
function useWidth() {
  const ref = useRef(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    setWidth(element.clientWidth);
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

/** The current time, corrected for the browser clock's offset from the server, re-read every 30 s. */
function useNow(clockOffsetMs) {
  const [now, setNow] = useState(() => Date.now() + clockOffsetMs);
  useEffect(() => {
    setNow(Date.now() + clockOffsetMs);
    const timer = setInterval(() => setNow(Date.now() + clockOffsetMs), NOW_TICK_MS);
    return () => clearInterval(timer);
  }, [clockOffsetMs]);
  return now;
}

/** Cuts a label to fit the label column (SVG text does not wrap or ellipsize). */
function fitText(text, maxChars) {
  return text.length <= maxChars ? text : `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

/**
 * @param {{
 *   view: object,
 *   simulatedAt: string|null,
 *   clockOffsetMs: number,
 *   selectedKey: string|null,
 *   onSelect: (key: string) => void,
 * }} props
 */
export default function DependencyMap({ view, simulatedAt, clockOffsetMs, selectedKey, onSelect }) {
  const [containerRef, width] = useWidth();
  const liveNow = useNow(clockOffsetMs);
  // During a what-if, the "now" line is the simulated time.
  const nowMs = simulatedAt ? Date.parse(simulatedAt) : liveNow;
  const layout = useMemo(() => computeMapLayout({ view, width, nowMs }), [view, width, nowMs]);
  const taskByKey = useMemo(() => new Map(view.tasks.map((task) => [task.key, task])), [view.tasks]);
  const nameChars = Math.floor((layout.labelWidth - 48) / 6.5);
  const forecast = view.forecast;

  return (
    <section className={`card map-card${simulatedAt ? ' map-card-sim' : ''}`} aria-label="Live dependency map">
      <div className="card-header">
        <div>
          <h3 className="flush">{simulatedAt ? 'Dependency map (what-if)' : 'Live dependency map'}</h3>
          <p className="muted small">
            Scheduled off-block <strong>{formatTime(view.scheduledOffBlock)}</strong>
            {forecast && (
              <>
                {' '}
                · predicted <strong className={forecast.delayMin > 0 ? 'text-danger' : 'text-success'}>{formatTime(forecast.predictedOffBlock)}</strong>
                {forecast.delayMin > 0 ? ` (${forecast.delayMin} min late)` : ''}
              </>
            )}
            {layout.markers.nowOutside === 'after' && ' · this turnaround is in the past'}
            {layout.markers.nowOutside === 'before' && ' · this turnaround has not started yet'}
            {' '}· select a task to update it
          </p>
        </div>
      </div>
      <MapLegend />

      <div className="map-frame" ref={containerRef}>
        {width > 0 && (
          <>
            <div className={`map-scroll${layout.scrollable ? ' map-scroll-active' : ''}`}>
              <svg className="map-svg" width={layout.width} height={layout.height} role="group" aria-label="Ground tasks on a time axis">
                <defs>
                  <EdgeMarkerDefs />
                </defs>
                <TimeAxis layout={layout} />
                <MarkerBand layout={layout} />
                {layout.rows.map((row) => (
                  <rect
                    key={row.key}
                    className={`map-row${row.key === selectedKey ? ' map-row-selected' : ''}`}
                    x={layout.plot.left}
                    y={row.y}
                    width={layout.width - layout.plot.left}
                    height={ROW_HEIGHT}
                  />
                ))}
                <DependencyEdges edges={layout.edges} selectedKey={selectedKey} />
                {layout.bars.map((bar) => (
                  <TaskBar key={bar.key} bar={bar} task={taskByKey.get(bar.key)} selected={bar.key === selectedKey} onSelect={onSelect} />
                ))}
                <MarkerLines layout={layout} nowLabel={simulatedAt ? 'What-if' : 'Now'} />
              </svg>
            </div>

            {/* Task names, pinned to the left while the plot scrolls. */}
            <svg className="map-labels" width={layout.labelWidth} height={layout.height} aria-hidden="true">
              <rect className="map-labels-bg" x="0" y="0" width={layout.labelWidth} height={layout.height} />
              {layout.rows.map((row) => (
                <g key={row.key} className={`map-label${row.key === selectedKey ? ' map-label-selected' : ''}`} onClick={() => onSelect(row.key)}>
                  <title>{`${row.code} ${row.name} (${row.team})`}</title>
                  <rect className={`map-label-dot map-bar-${row.colour}`} x="8" y={row.centerY - 5} width="10" height="10" rx="2" />
                  <text x="24" y={row.centerY + 4}>
                    <tspan className="map-label-code">{row.code}</tspan>
                    {nameChars > 4 && <tspan className="map-label-name"> {fitText(row.name, nameChars)}</tspan>}
                  </text>
                </g>
              ))}
            </svg>
          </>
        )}
      </div>
    </section>
  );
}
