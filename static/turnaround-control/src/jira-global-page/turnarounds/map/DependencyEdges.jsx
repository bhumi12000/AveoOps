/**
 * Dependency arrows: one per Jira "Blocks" link, from the end of the blocking
 * task to the start of the task it blocks. Drawn before the bars, so bars sit
 * on top. Three styles:
 *   - plain: the successor has slack after its predecessor;
 *   - driving: the successor starts the moment the predecessor ends;
 *   - critical: driving, and both tasks are on the critical path.
 */
import React from 'react';

/** Arrow-head definitions, one per style, referenced by `marker-end`. */
export function EdgeMarkerDefs() {
  return (
    <>
      {['plain', 'driving', 'critical'].map((style) => (
        <marker
          key={style}
          id={`map-arrow-${style}`}
          className={`map-arrow map-arrow-${style}`}
          viewBox="0 0 8 8"
          refX="7"
          refY="4"
          markerWidth="7"
          markerHeight="7"
          orient="auto-start-reverse"
        >
          <path d="M 0 0 L 8 4 L 0 8 z" />
        </marker>
      ))}
    </>
  );
}

/**
 * @param {{ edges: Array<{id: string, path: string, driving: boolean, critical: boolean, fromKey: string, toKey: string}>,
 *   selectedKey: string|null }} props
 */
export default function DependencyEdges({ edges, selectedKey }) {
  return (
    <g className="map-edges" aria-hidden="true">
      {edges.map((edge) => {
        const style = edge.critical ? 'critical' : edge.driving ? 'driving' : 'plain';
        const related = selectedKey && (edge.fromKey === selectedKey || edge.toKey === selectedKey);
        return (
          <path
            key={edge.id}
            d={edge.path}
            className={`map-edge map-edge-${style}${related ? ' map-edge-related' : ''}`}
            markerEnd={`url(#map-arrow-${style})`}
          />
        );
      })}
    </g>
  );
}
