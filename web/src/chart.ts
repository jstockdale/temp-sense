// The history chart: two lines on one temperature axis, a light band from each
// bucket's lowest to highest reading, and a crosshair that reads out both
// series at once.

import uPlot from 'uplot';
import 'uplot/dist/uPlot.min.css';
import type { HistoryJson } from './api.js';
import { convert, formatTemperature, type Unit } from './units.js';

type Column = (number | null)[];

export interface ChartData {
  /** x, object mean, ambient mean, object min, object max, ambient min, ambient max */
  columns: [number[], Column, Column, Column, Column, Column, Column];
  /** Readings per bucket, aligned with the columns; null on gap rows. */
  counts: (number | null)[];
  from: number;
  to: number;
}

/**
 * Lays the history out for plotting. Where consecutive buckets are further
 * apart than `gapMs`, a row of nulls goes between them so the line breaks
 * instead of bridging a stretch with no data.
 */
export function toChartData(history: HistoryJson, unit: Unit, gapMs: number): ChartData {
  const columns: ChartData['columns'] = [[], [], [], [], [], [], []];
  const counts: (number | null)[] = [];
  const sources = [
    history.object_c.mean, history.ambient_c.mean,
    history.object_c.min, history.object_c.max,
    history.ambient_c.min, history.ambient_c.max,
  ];
  for (let i = 0; i < history.time_ms.length; i++) {
    const time = history.time_ms[i]!;
    const previous = history.time_ms[i - 1];
    if (previous !== undefined && time - previous > gapMs) {
      columns[0].push(previous + history.bucket_ms);
      for (let c = 1; c <= 6; c++) columns[c as 1].push(null);
      counts.push(null);
    }
    columns[0].push(time);
    sources.forEach((source, c) => columns[(c + 1) as 1].push(convert(source[i]!, unit)));
    counts.push(history.count[i]!);
  }
  return { columns, counts, from: history.from_ms, to: history.to_ms };
}

/** How big a hole in the data has to be before the line is broken. */
export function gapThreshold(history: HistoryJson, samplePeriodMs: number | null): number {
  // Generous on purpose: a couple of missed broadcasts are not an outage.
  return Math.max(history.bucket_ms * 2.5, (samplePeriodMs ?? 5000) * 6);
}

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function withAlpha(hex: string, alpha: number): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

const FONT = '12px system-ui, -apple-system, "Segoe UI", sans-serif';
const SERIES = [
  { index: 1, name: 'Object', color: '--series-object', min: 3, max: 4 },
  { index: 2, name: 'Ambient', color: '--series-ambient', min: 5, max: 6 },
] as const;

/** Something that happened, drawn as a thin vertical line with a short label. */
export interface Marker {
  time: number;
  label: string;
}

/** The temperature axis that fits readings from `min` to `max`: room above and below, and never a span so small that sensor noise fills the plot. */
function fitRange(min: number, max: number): [number, number] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1];
  const span = Math.max(max - min, 2);
  const middle = (max + min) / 2;
  return [middle - span * 0.58, middle + span * 0.58];
}

/**
 * The fitted axis zoomed in `zoom` times, anchored on the lowest reading:
 * that reading keeps its place just above the bottom of the chart and the
 * top comes down towards it. (Anchoring on the bottom of the fitted axis
 * instead would spend the zoomed chart on the empty margin below the lowest
 * reading.) This is where the first press of "+" starts from.
 */
function zoomedRange(min: number, max: number, zoom: number): [number, number] {
  const [low, high] = fitRange(min, max);
  if (zoom <= 1 || !Number.isFinite(min)) return [low, high];
  const span = (high - low) / zoom;
  // The lowest reading sits as far up the chart as it does when everything is fitted.
  const bottom = min - span * ((min - low) / (high - low));
  return [bottom, bottom + span];
}

/** Each press of "+" shows this much less of the axis. */
const ZOOM_STEP = 1.6;
/** The axis is never zoomed to less than this many degrees from bottom to top: below that it is all sensor noise. */
const MIN_SPAN = 2;

export interface ZoomState {
  /** True while the axis shows less than everything. */
  zoomed: boolean;
  /** False once another step in would show less than MIN_SPAN degrees. */
  canZoomIn: boolean;
}

export class HistoryChart {
  private plot: uPlot | null = null;
  private data: ChartData | null = null;
  private unit: Unit = 'C';
  private markers: Marker[] = [];
  /**
   * The temperature axis as the person has set it with "+", "-" or a drag,
   * or null while it fits whatever is loaded by itself ("Fit"). Once set it
   * is kept exactly, whatever readings come and go, until they change it.
   */
  private manual: { min: number; max: number } | null = null;
  /**
   * While the chart is dragged through time in "Fit", the axis is held as it
   * was when the drag began, so it does not jump about as readings load.
   */
  private held: { min: number; max: number } | null = null;
  /** Called whenever what the zoom buttons can do may have changed. */
  onZoomChange: ((state: ZoomState) => void) | null = null;
  private readonly dots: HTMLElement[];
  private readonly observer: ResizeObserver;
  /** True from the browser saying the chart's drawing surface is gone until the chart has been built again. */
  private surfaceLost = false;

  constructor(
    private readonly host: HTMLElement,
    private readonly tooltip: HTMLElement,
  ) {
    this.dots = SERIES.map(() => {
      const dot = document.createElement('div');
      dot.style.cssText =
        'position:absolute;width:12px;height:12px;border-radius:50%;margin:-6px 0 0 -6px;pointer-events:none;z-index:1';
      dot.hidden = true;
      host.parentElement!.append(dot);
      return dot;
    });
    this.observer = new ResizeObserver(() => {
      if (this.plot) this.plot.setSize({ width: this.host.clientWidth, height: this.host.clientHeight });
    });
    this.observer.observe(host);
    // The colours are read from CSS when the plot is built, so rebuild when
    // the system switches between light and dark.
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => this.rebuild());
    // Back in front after a spell in a background tab: if the drawing surface
    // went while nobody was looking and has not come back, start afresh now.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible' || !this.plot) return;
      const context = this.plot.ctx as CanvasRenderingContext2D & { isContextLost?: () => boolean };
      if (this.surfaceLost || context.isContextLost?.() === true) this.recover();
    });

    // The same read-out from the keyboard: focus the chart, then arrow keys.
    host.tabIndex = 0;
    host.addEventListener('keydown', (event) => this.onKey(event));
    host.addEventListener('blur', () => this.plot?.setCursor({ left: -10, top: -10 }));
  }

  set(data: ChartData, unit: Unit, markers: Marker[] = []): void {
    // An axis set by hand is in degrees of one unit: carry it over to the other.
    if (unit !== this.unit) {
      const convert = (c: number): number => (unit === 'F' ? (c * 9) / 5 + 32 : ((c - 32) * 5) / 9);
      const carry = (range: { min: number; max: number } | null) => range && { min: convert(range.min), max: convert(range.max) };
      this.manual = carry(this.manual);
      this.held = carry(this.held);
    }
    this.data = data;
    this.unit = unit;
    this.markers = markers;
    // For anything outside that wants to know which stretch is loaded (and for tests).
    this.host.dataset.loaded = `${Math.round(data.from)},${Math.round(data.to)}`;
    if (this.plot) {
      this.plot.batch(() => {
        this.plot!.setData(data.columns, false);
        this.plot!.setScale('x', { min: data.from, max: data.to });
        this.plot!.setScale('y', this.yRange());
      });
    } else {
      this.rebuild();
    }
    this.onZoomChange?.(this.zoomState);
  }

  /**
   * Shows the stretch of time from `from` to `to` with whatever readings are
   * loaded, for following a drag: the lines, the markers and the time labels
   * move, and the temperature axis stays where it is. Readings not loaded
   * yet are blank until they arrive.
   */
  showTime(from: number, to: number): void {
    this.plot?.setScale('x', { min: from, max: to });
  }

  /** What the zoom buttons can do right now. */
  get zoomState(): ZoomState {
    const { min, max } = this.manual ?? this.fitted();
    return { zoomed: this.manual !== null, canZoomIn: (max - min) / ZOOM_STEP >= MIN_SPAN };
  }

  /**
   * One step closer. From "Fit", the lowest reading keeps its place near the
   * bottom and the top comes down towards it; after that the bottom of the
   * axis stays exactly where it is.
   */
  zoomIn(): void {
    if (!this.zoomState.canZoomIn) return;
    if (this.manual) {
      this.setManual({ min: this.manual.min, max: this.manual.min + (this.manual.max - this.manual.min) / ZOOM_STEP });
    } else {
      const [min, max] = zoomedRange(...this.extremes(), ZOOM_STEP);
      this.setManual({ min, max });
    }
  }

  /** One step back out, keeping the bottom of the axis; once that would show everything, back to "Fit". */
  zoomOut(): void {
    if (!this.manual) return;
    const span = (this.manual.max - this.manual.min) * ZOOM_STEP;
    const fit = this.fitted();
    this.setManual(span >= (fit.max - fit.min) * 0.999 ? null : { min: this.manual.min, max: this.manual.min + span });
  }

  /** Back to fitting everything in view. */
  resetY(): void {
    this.setManual(null);
  }

  /**
   * Slides a zoomed temperature axis as the chart is dragged: `pixels` down
   * the screen brings higher temperatures into view. Does nothing in "Fit",
   * since nothing is out of view then.
   */
  panY(pixels: number): void {
    const plot = this.plot;
    if (!plot || !this.manual || plot.over.clientHeight === 0) return;
    const span = this.manual.max - this.manual.min;
    // It may be slid until half of it is beyond everything there is to see, and no further.
    const fit = this.fitted();
    const min = Math.min(fit.max - span / 2, Math.max(fit.min - span / 2, this.manual.min + (span * pixels) / plot.over.clientHeight));
    this.setManual({ min, max: min + span });
  }

  /**
   * Holds the axis as it is (true) while the chart is dragged through time,
   * and lets it fit the readings again (false) once the drag is over. An
   * axis set by hand does not move in either case.
   */
  holdY(hold: boolean): void {
    const now = this.plot?.scales.y;
    this.held = hold && !this.manual && now?.min != null && now.max != null ? { min: now.min, max: now.max } : null;
    if (!hold) this.plot?.setScale('y', this.yRange());
  }

  private setManual(range: { min: number; max: number } | null): void {
    this.manual = range;
    this.held = null;
    this.plot?.setScale('y', this.yRange());
    this.onZoomChange?.(this.zoomState);
  }

  /** The axis that fits everything loaded. */
  private fitted(): { min: number; max: number } {
    const [min, max] = fitRange(...this.extremes());
    return { min, max };
  }

  /** The lowest and highest values drawn, bands included. */
  private extremes(): [number, number] {
    let low = Infinity;
    let high = -Infinity;
    for (const column of (this.data?.columns ?? []).slice(1)) {
      for (const value of column) {
        if (typeof value !== 'number') continue;
        low = Math.min(low, value);
        high = Math.max(high, value);
      }
    }
    return [low, high];
  }

  private yRange(): { min: number; max: number } {
    return this.manual ?? this.held ?? this.fitted();
  }

  private rebuild(): void {
    this.plot?.destroy();
    this.plot = null;
    if (!this.data) return;
    const colors = SERIES.map((series) => cssVar(series.color));
    const muted = cssVar('--muted');
    const hidden: uPlot.Series = { stroke: 'transparent', width: 0, points: { show: false } };
    const line = (i: number): uPlot.Series => ({
      label: SERIES[i]!.name,
      stroke: colors[i]!,
      width: 2,
      spanGaps: false,
      points: { show: false },
    });

    const options: uPlot.Options = {
      width: this.host.clientWidth,
      height: this.host.clientHeight,
      ms: 1,
      padding: [12, 76, 0, 4],
      legend: { show: false },
      cursor: { y: false, points: { show: false }, drag: { x: false, y: false } },
      scales: {
        x: { time: true, min: this.data.from, max: this.data.to },
        y: {
          // Room above and below, and never a span so small that sensor noise fills the plot.
          // From everything loaded, not just what is in view, so that the
          // axis holds still while the chart is dragged through time.
          range: () => {
            const { min, max } = this.yRange();
            return [min, max];
          },
        },
      },
      axes: [
        { stroke: muted, font: FONT, grid: { show: false }, ticks: { stroke: cssVar('--axis'), width: 1, size: 5 } },
        {
          stroke: muted,
          font: FONT,
          size: 48,
          grid: { stroke: cssVar('--grid'), width: 1 },
          ticks: { show: false },
          values: (_plot, ticks) => ticks.map((tick) => `${Number(tick.toFixed(2))}°`),
        },
      ],
      series: [{}, line(0), line(1), hidden, hidden, hidden, hidden],
      bands: SERIES.map((series, i) => ({
        series: [series.max, series.min] as [number, number],
        fill: withAlpha(colors[i]!, 0.14),
      })),
      hooks: {
        draw: [(plot) => this.drawMarkers(plot), (plot) => this.drawEnds(plot, colors)],
        setCursor: [(plot) => this.showReadout(plot, colors)],
        // For anything outside that wants to know what the axis shows (and for tests).
        setScale: [
          (plot, key) => {
            const scale = plot.scales[key];
            if (scale?.min == null || scale.max == null) return;
            if (key === 'y') this.host.dataset.yRange = `${scale.min.toFixed(2)},${scale.max.toFixed(2)}`;
            if (key === 'x') this.host.dataset.xRange = `${Math.round(scale.min)},${Math.round(scale.max)}`;
          },
        ],
      },
    };
    this.plot = new uPlot(options, this.data.columns, this.host);
    this.surfaceLost = false;
    // When the browser's graphics process is reset, a canvas loses its
    // picture and, once the browser has given it a new surface, every
    // setting it had (colours, line widths, fonts). The chart library
    // remembers which of those it has set and does not set them again, so
    // from then on it would draw in the canvas's defaults, thin black lines
    // on this page's dark background, until the page was reloaded. A new
    // plot on a new canvas is what a reload gives; do that here instead.
    const canvas = this.plot.ctx.canvas;
    canvas.addEventListener('contextlost', () => {
      this.surfaceLost = true;
    });
    canvas.addEventListener('contextrestored', () => this.recover());
  }

  /** Builds the chart again on a new canvas, after the old one's drawing surface was lost. */
  private recover(): void {
    this.rebuild();
    // The plot starts at the stretch that is loaded; a rebuild has no reason to change what is shown.
    this.onZoomChange?.(this.zoomState);
  }

  /**
   * A hairline at each event, with a short label at the top. Events seconds
   * apart (boil, burner off, pour) would overprint each other, so labels drop
   * to a lower row when the row above is taken, and sit to the left of their
   * line when there is no room on the right. The crosshair read-out also
   * names any event under it.
   */
  private drawMarkers(plot: uPlot): void {
    if (this.markers.length === 0) return;
    const context = plot.ctx;
    const ratio = devicePixelRatio;
    const { left, top, width, height } = plot.bbox;
    const rowHeight = 14 * ratio;
    const gap = 4 * ratio;
    const rows: number[] = []; // for each row, the x its last label reaches
    context.save();
    context.font = `${11 * ratio}px system-ui, -apple-system, "Segoe UI", sans-serif`;
    context.textBaseline = 'top';
    for (const marker of [...this.markers].sort((a, b) => a.time - b.time)) {
      const x = Math.round(plot.valToPos(marker.time, 'x', true));
      if (x < left || x > left + width) continue;
      context.fillStyle = cssVar('--axis');
      context.fillRect(x, top, Math.max(1, Math.round(ratio)), height);

      const labelWidth = context.measureText(marker.label).width;
      const onLeft = x + gap + labelWidth > left + width;
      const from = onLeft ? x - gap - labelWidth : x + gap;
      let row = rows.findIndex((reached) => from >= reached + gap);
      if (row === -1) row = rows.length;
      if (row > 3) continue; // more than four deep: leave it to the read-out
      rows[row] = from + labelWidth;
      // A patch of the surface behind the text keeps it clear of the lines it crosses.
      context.fillStyle = cssVar('--surface');
      context.fillRect(from - 2 * ratio, top + row * rowHeight, labelWidth + 4 * ratio, rowHeight);
      context.fillStyle = cssVar('--text-2');
      context.textAlign = 'left';
      context.fillText(marker.label, from, top + row * rowHeight + 1 * ratio);
    }
    context.restore();
  }

  /** A dot at the newest point of each line, named when the two are far enough apart to label. */
  private drawEnds(plot: uPlot, colors: string[]): void {
    const context = plot.ctx;
    const ratio = devicePixelRatio;
    const ends = SERIES.map((series, i) => {
      const values = plot.data[series.index] as Column;
      for (let at = values.length - 1; at >= 0; at--) {
        const value = values[at];
        if (value !== null && value !== undefined) {
          const y = plot.valToPos(value, 'y', true);
          // A line that has run off the top of a zoomed axis has no end to mark.
          if (y < plot.bbox.top - 1 || y > plot.bbox.top + plot.bbox.height + 1) return null;
          return { x: plot.valToPos(plot.data[0]![at]!, 'x', true), y, name: series.name, color: colors[i]! };
        }
      }
      return null;
    });
    // Labels that would overlap are left off; the legend above the chart
    // names the lines either way.
    const [a, b] = ends;
    const labelled = !a || !b || Math.abs(a.y - b.y) >= 16 * ratio;
    context.save();
    for (const end of ends) {
      if (!end) continue;
      context.beginPath();
      context.arc(end.x, end.y, 6 * ratio, 0, 2 * Math.PI);
      context.fillStyle = cssVar('--surface');
      context.fill();
      context.beginPath();
      context.arc(end.x, end.y, 4 * ratio, 0, 2 * Math.PI);
      context.fillStyle = end.color;
      context.fill();
      if (labelled) {
        context.font = `${12 * ratio}px system-ui, -apple-system, "Segoe UI", sans-serif`;
        context.fillStyle = cssVar('--text-2');
        context.textBaseline = 'middle';
        context.textAlign = 'left';
        context.fillText(end.name, end.x + 10 * ratio, end.y);
      }
    }
    context.restore();
  }

  private showReadout(plot: uPlot, colors: string[]): void {
    const index = plot.cursor.idx;
    const time = index === null || index === undefined ? undefined : plot.data[0]![index];
    const rows = SERIES.map((series) => ({
      series,
      value: index === null || index === undefined ? null : (plot.data[series.index]![index] ?? null),
      low: index === null || index === undefined ? null : (plot.data[series.min]![index] ?? null),
      high: index === null || index === undefined ? null : (plot.data[series.max]![index] ?? null),
    }));
    if (time === undefined || rows.every((row) => row.value === null)) {
      this.tooltip.hidden = true;
      this.dots.forEach((dot) => (dot.hidden = true));
      return;
    }

    const left = plot.over.offsetLeft + plot.valToPos(time, 'x');
    rows.forEach((row, i) => {
      const dot = this.dots[i]!;
      dot.hidden = row.value === null;
      if (row.value === null) return;
      dot.style.left = `${left}px`;
      dot.style.top = `${plot.over.offsetTop + plot.valToPos(row.value, 'y')}px`;
      dot.style.background = colors[i]!;
      dot.style.boxShadow = `0 0 0 2px ${cssVar('--surface')}`;
    });

    // Built with textContent throughout: nothing here is ever parsed as HTML.
    this.tooltip.replaceChildren();
    const heading = document.createElement('div');
    heading.className = 'tooltip-time';
    heading.textContent = formatTime(time, this.data!.to - this.data!.from);
    this.tooltip.append(heading);
    const count = this.data!.counts[index!] ?? 1;
    rows.forEach((row, i) => {
      if (row.value === null) return;
      const line = document.createElement('div');
      line.className = 'tooltip-row';
      const key = document.createElement('span');
      key.className = 'key';
      key.style.borderColor = colors[i]!;
      const value = document.createElement('strong');
      value.textContent = `${row.value.toFixed(1)} °${this.unit}`;
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = row.series.name;
      line.append(key, value, name);
      if (count > 1 && row.low !== null && row.high !== null && row.high - row.low >= 0.05) {
        const range = document.createElement('span');
        range.className = 'range';
        range.textContent = `${row.low.toFixed(1)} to ${row.high.toFixed(1)}`;
        line.append(range);
      }
      this.tooltip.append(line);
    });
    // Events at this point in time: within half the spacing of the plotted points.
    const xs = plot.data[0]!;
    const spacing = xs.length > 1 ? (xs[xs.length - 1]! - xs[0]!) / (xs.length - 1) : 60_000;
    for (const marker of this.markers) {
      if (Math.abs(marker.time - time) > Math.max(spacing / 2, 2_500)) continue;
      const line = document.createElement('div');
      line.className = 'tooltip-event';
      line.textContent = `${marker.label} · ${formatTime(marker.time, 0)}`;
      this.tooltip.append(line);
    }
    this.tooltip.hidden = false;
    // Beside the crosshair, on whichever side has room.
    const width = this.tooltip.offsetWidth;
    const room = this.host.clientWidth;
    const x = left + 14 + width > room ? left - 14 - width : left + 14;
    this.tooltip.style.transform = `translate(${Math.max(0, x)}px, ${plot.over.offsetTop + 8}px)`;
  }

  private onKey(event: KeyboardEvent): void {
    const plot = this.plot;
    if (!plot || !['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Escape'].includes(event.key)) return;
    event.preventDefault();
    if (event.key === 'Escape') {
      plot.setCursor({ left: -10, top: -10 });
      return;
    }
    const xs = plot.data[0]!;
    const usable = (i: number): boolean => plot.data[1]![i] !== null && plot.data[1]![i] !== undefined;
    let index = plot.cursor.idx ?? xs.length;
    const step = event.key === 'ArrowLeft' ? -1 : 1;
    if (event.key === 'Home') index = -1;
    if (event.key === 'End') index = xs.length;
    const direction = event.key === 'End' ? -1 : event.key === 'Home' ? 1 : step;
    do index += direction;
    while (index >= 0 && index < xs.length && !usable(index));
    if (index < 0 || index >= xs.length) return;
    plot.setCursor({ left: plot.valToPos(xs[index]!, 'x'), top: 10 });
  }
}

function formatTime(ms: number, spanMs: number): string {
  const date = new Date(ms);
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: spanMs <= 3_600_000 ? '2-digit' : undefined });
  if (spanMs <= 86_400_000 && date.toDateString() === new Date().toDateString()) return time;
  return `${date.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}, ${time}`;
}

export { formatTemperature, formatTime };
