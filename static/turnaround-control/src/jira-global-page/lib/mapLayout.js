/**
 * Layout of the Live Dependency Map: turns a turnaround view (from the
 * `getTurnaround` resolver) into plain numbers for the SVG: where each task
 * bar, dependency arrow, time tick and marker goes.
 *
 * Pure (no React, no DOM, explicit `.js` imports), so the geometry is unit
 * tested from the project root (tests/mapLayout.test.mjs) and the React
 * components only draw what this returns.
 *
 * Coordinate system: x grows with time from left to right, y grows downward.
 * The left `labelWidth` pixels hold task names; the time axis is at the top.
 */

const MINUTE_MS = 60 * 1000;

/** Vertical sizes in pixels. */
export const ROW_HEIGHT = 32;
export const AXIS_HEIGHT = 34;
export const BAR_HEIGHT = 14;
const BAR_TOP = 6; // bar offset within its row
const GHOST_TOP = BAR_TOP + BAR_HEIGHT + 3; // the thin baseline bar sits under the main bar
export const GHOST_HEIGHT = 4;
const BOTTOM_PAD = 10;

/** Horizontal sizes in pixels. */
const LABEL_WIDTH_WIDE = 184;
const LABEL_WIDTH_NARROW = 112;
const NARROW_BELOW_PX = 640;
const RIGHT_PAD = 64; // room for the off-block marker labels
const MIN_TOTAL_WIDTH = 320;

/** Below this many pixels per minute the map scrolls sideways instead of squeezing. */
export const MIN_PX_PER_MIN = 8;

/** Empty minutes shown before the first and after the last time. */
const DOMAIN_PADDING_MIN = 5;

/**
 * "Now" is only drawn (and only stretches the time axis) when it is within
 * this many minutes of the turnaround. Looking at this morning's turnaround in
 * the evening should not squash it into a sliver.
 */
const NOW_NEAR_MIN = 60;

/** Two times within this much count as touching (a "driving" dependency). Matches the engine. */
const DRIVING_TOLERANCE_MS = 0.5 * MINUTE_MS;

/** Tick spacing candidates (minutes) and the smallest gap between tick labels (px). */
const TICK_STEPS_MIN = [1, 2, 5, 10, 15, 30, 60, 120];
const MIN_TICK_GAP_PX = 56;

const parse = (iso) => (iso ? Date.parse(iso) : Number.NaN);
const finite = (value) => Number.isFinite(value);

/**
 * The colour group of a task, from its state and flags. The SVG uses it as a
 * CSS class (`map-bar-<colour>`), coloured with Atlassian design tokens.
 *
 * @param {{ state: string, flags?: string[] }} task
 * @returns {'done'|'running'|'pending'|'late'|'overrun'}
 */
export function taskColour(task) {
  const flags = new Set(task.flags ?? []);
  if (task.state === 'done') return 'done';
  if (task.state === 'inProgress') {
    if (flags.has('overrunning')) return 'overrun';
    if (flags.has('behindPlan') || flags.has('delayReported')) return 'late';
    return 'running';
  }
  if (flags.has('lateStart') || flags.has('behindPlan') || flags.has('delayReported')) return 'late';
  return 'pending';
}

/**
 * Picks a tick spacing so labels are at least MIN_TICK_GAP_PX apart.
 * @param {number} pxPerMin
 */
function tickStepMin(pxPerMin) {
  return TICK_STEPS_MIN.find((step) => step * pxPerMin >= MIN_TICK_GAP_PX) ?? TICK_STEPS_MIN.at(-1);
}

/**
 * An orthogonal arrow path from the end of one bar to the start of another.
 * Normal case: right, down (or up), right. When the successor starts before
 * the predecessor ends (overlap, or a task started early) the path loops
 * around between the rows so the arrow head still points into the bar.
 */
function elbowPath(x1, y1, x2, y2) {
  if (x2 - x1 >= 12) {
    const xm = x2 - 6;
    return `M ${x1} ${y1} H ${xm} V ${y2} H ${x2}`;
  }
  const between = y2 + (y2 >= y1 ? -1 : 1) * (ROW_HEIGHT / 2);
  return `M ${x1} ${y1} H ${x1 + 6} V ${between} H ${x2 - 6} V ${y2} H ${x2}`;
}

/**
 * Computes the whole map layout.
 *
 * @param {object} params
 * @param {object} params.view The turnaround view: scheduledOnBlock, scheduledOffBlock,
 *   forecast { predictedOffBlock, delayMin }, tasks[] (key, code, name, team, state,
 *   plannedStart, plannedFinish, forecastStart, forecastFinish, critical, flags, blockedBy[]).
 * @param {number} params.width Available width of the container, in pixels.
 * @param {number} params.nowMs Current time (corrected for clock skew), or the simulated time.
 */
export function computeMapLayout({ view, width, nowMs }) {
  const tasks = [...(view?.tasks ?? [])]
    // Stable order: the baseline plan never changes, so rows never jump on refresh.
    .sort((a, b) => parse(a.plannedStart) - parse(b.plannedStart) || String(a.code).localeCompare(String(b.code)));

  const onBlockMs = parse(view?.scheduledOnBlock);
  const offBlockMs = parse(view?.scheduledOffBlock);
  const predictedMs = parse(view?.forecast?.predictedOffBlock);

  const spans = tasks.map((task) => {
    const start = parse(task.forecastStart ?? task.plannedStart);
    const end = parse(task.forecastFinish ?? task.plannedFinish);
    return { task, start, end, plannedStart: parse(task.plannedStart), plannedEnd: parse(task.plannedFinish) };
  });

  // --- Time domain -----------------------------------------------------------------
  const times = [onBlockMs, offBlockMs, predictedMs, ...spans.flatMap((span) => [span.start, span.end, span.plannedStart, span.plannedEnd])].filter(finite);
  const spanStart = times.length > 0 ? Math.min(...times) : nowMs;
  const spanEnd = times.length > 0 ? Math.max(...times) : nowMs + 40 * MINUTE_MS;
  const nowNear = finite(nowMs) && nowMs >= spanStart - NOW_NEAR_MIN * MINUTE_MS && nowMs <= spanEnd + NOW_NEAR_MIN * MINUTE_MS;
  const rawStart = Math.min(spanStart, nowNear ? nowMs : spanStart) - DOMAIN_PADDING_MIN * MINUTE_MS;
  const rawEnd = Math.max(spanEnd, nowNear ? nowMs : spanEnd) + DOMAIN_PADDING_MIN * MINUTE_MS;
  const domainStart = Math.floor(rawStart / MINUTE_MS) * MINUTE_MS;
  const domainEnd = Math.ceil(rawEnd / MINUTE_MS) * MINUTE_MS;
  const domainMin = Math.max(1, (domainEnd - domainStart) / MINUTE_MS);

  // --- Horizontal scale ------------------------------------------------------------------
  const containerWidth = Math.max(MIN_TOTAL_WIDTH, Math.floor(width || 0));
  const labelWidth = containerWidth < NARROW_BELOW_PX ? LABEL_WIDTH_NARROW : LABEL_WIDTH_WIDE;
  const available = containerWidth - labelWidth - RIGHT_PAD;
  const scrollable = available / domainMin < MIN_PX_PER_MIN;
  const pxPerMin = scrollable ? MIN_PX_PER_MIN : available / domainMin;
  const plotLeft = labelWidth;
  const plotRight = plotLeft + domainMin * pxPerMin;
  const svgWidth = Math.ceil(plotRight + RIGHT_PAD);
  const xOf = (ms) => Math.round((plotLeft + ((ms - domainStart) / MINUTE_MS) * pxPerMin) * 10) / 10;

  // --- Rows and bars --------------------------------------------------------------------------
  const height = AXIS_HEIGHT + tasks.length * ROW_HEIGHT + BOTTOM_PAD;
  const rows = [];
  const bars = [];
  const barByKey = new Map();
  spans.forEach((span, index) => {
    const { task } = span;
    const y = AXIS_HEIGHT + index * ROW_HEIGHT;
    const colour = taskColour(task);
    rows.push({ key: task.key, code: task.code, name: task.name, team: task.team, y, centerY: y + ROW_HEIGHT / 2, colour });

    if (!finite(span.start) || !finite(span.end)) return;
    const startX = xOf(span.start);
    const endX = Math.max(startX + 2, xOf(span.end)); // keep zero-length tasks visible
    // The solid part is what already happened; the hatched part is forecast.
    let splitMs;
    if (task.state === 'done') splitMs = span.end;
    else if (task.state === 'inProgress') splitMs = Math.min(Math.max(nowMs, span.start), span.end);
    else splitMs = span.start;
    const splitX = Math.min(endX, Math.max(startX, xOf(splitMs)));

    const bar = {
      key: task.key,
      code: task.code,
      colour,
      critical: Boolean(task.critical),
      state: task.state,
      y: y + BAR_TOP,
      height: BAR_HEIGHT,
      centerY: y + ROW_HEIGHT / 2,
      startX,
      endX,
      startMs: span.start,
      endMs: span.end,
      actual: splitX > startX ? { x: startX, width: Math.round((splitX - startX) * 10) / 10 } : null,
      forecast: endX > splitX ? { x: splitX, width: Math.round((endX - splitX) * 10) / 10 } : null,
      ghost:
        finite(span.plannedStart) && finite(span.plannedEnd)
          ? { x: xOf(span.plannedStart), width: Math.max(2, xOf(span.plannedEnd) - xOf(span.plannedStart)), y: y + GHOST_TOP, height: GHOST_HEIGHT }
          : null,
    };
    bars.push(bar);
    barByKey.set(task.key, bar);
  });

  // --- Dependency arrows ------------------------------------------------------------------------
  const edges = [];
  for (const task of tasks) {
    const to = barByKey.get(task.key);
    if (!to) continue;
    for (const blocker of task.blockedBy ?? []) {
      const from = barByKey.get(blocker.key);
      if (!from) continue;
      // "Driving": the successor starts the moment the predecessor ends, so any
      // slip in the predecessor moves the successor.
      const driving = Math.abs(to.startMs - from.endMs) <= DRIVING_TOLERANCE_MS;
      edges.push({
        id: `${from.key}->${to.key}`,
        fromKey: from.key,
        toKey: to.key,
        path: elbowPath(from.endX, from.centerY, to.startX, to.centerY),
        driving,
        critical: driving && from.critical && to.critical,
      });
    }
  }
  // Critical arrows last, so they are drawn on top.
  edges.sort((a, b) => Number(a.critical) - Number(b.critical) || Number(a.driving) - Number(b.driving));

  // --- Time ticks ----------------------------------------------------------------------------------
  const step = tickStepMin(pxPerMin) * MINUTE_MS;
  const ticks = [];
  for (let ms = Math.ceil(domainStart / step) * step; ms <= domainEnd; ms += step) ticks.push({ ms, x: xOf(ms) });

  // --- Markers ---------------------------------------------------------------------------------------
  const delayMin = view?.forecast?.delayMin;
  const markers = {
    onBlock: finite(onBlockMs) ? { ms: onBlockMs, x: xOf(onBlockMs) } : null,
    scheduledOffBlock: finite(offBlockMs) ? { ms: offBlockMs, x: xOf(offBlockMs) } : null,
    predictedOffBlock: finite(predictedMs) ? { ms: predictedMs, x: xOf(predictedMs), tone: delayMin > 0 ? 'late' : 'ok' } : null,
    delayBand:
      finite(predictedMs) && finite(offBlockMs) && delayMin > 0
        ? { x1: xOf(offBlockMs), x2: xOf(predictedMs), minutes: delayMin }
        : null,
    now: nowNear ? { ms: nowMs, x: xOf(nowMs) } : null,
    // When "now" is far away, say which side it is on instead of drawing it.
    nowOutside: !finite(nowMs) || nowNear ? null : nowMs < spanStart ? 'before' : 'after',
  };

  return {
    width: svgWidth,
    containerWidth,
    height,
    labelWidth,
    plot: { left: plotLeft, right: plotRight, top: AXIS_HEIGHT, bottom: height - BOTTOM_PAD },
    pxPerMin,
    scrollable,
    domain: { startMs: domainStart, endMs: domainEnd },
    ticks,
    rows,
    bars,
    edges,
    markers,
  };
}
