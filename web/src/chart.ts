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

export class HistoryChart {
  private plot: uPlot | null = null;
  private data: ChartData | null = null;
  private unit: Unit = 'C';
  private markers: Marker[] = [];
  /** The temperature axis as the person has zoomed it, or null while it fits the data by itself. */
  private manualY: { min: number; max: number } | null = null;
  /** Called when the temperature axis becomes zoomed or goes back to fitting by itself. */
  onZoomChange: ((zoomed: boolean) => void) | null = null;
  private readonly dots: HTMLElement[];
  private readonly observer: ResizeObserver;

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

    // The same read-out from the keyboard: focus the chart, then arrow keys.
    host.tabIndex = 0;
    host.addEventListener('keydown', (event) => this.onKey(event));
    host.addEventListener('blur', () => this.plot?.setCursor({ left: -10, top: -10 }));
  }

  set(data: ChartData, unit: Unit, markers: Marker[] = []): void {
    // A zoom is in degrees of one unit; it means nothing in the other.
    if (unit !== this.unit && this.manualY) this.setManualY(null);
    this.data = data;
    this.unit = unit;
    this.markers = markers;
    if (this.plot) {
      this.plot.batch(() => {
        this.plot!.setData(data.columns, false);
        this.plot!.setScale('x', { min: data.from, max: data.to });
        if (this.manualY) this.plot!.setScale('y', this.manualY);
      });
    } else {
      this.rebuild();
    }
  }

  /** True while the temperature axis is zoomed by hand. */
  get zoomed(): boolean {
    return this.manualY !== null;
  }

  /**
   * Zooms the temperature axis by `factor` (above 1 zooms in) about the
   * temperature at `clientY` on the screen. Without a `clientY` it zooms
   * about the newest reading, or the middle if that is out of view: the
   * usual wish is a closer look at what is happening now, with a taller
   * event earlier in the chart allowed to run off the top.
   */
  zoomY(factor: number, clientY?: number): void {
    const plot = this.plot;
    // The zoom last asked for, if any: the plot applies a change a moment
    // later, so its own figures lag behind a quick run of steps.
    const scale = this.manualY ?? plot?.scales.y;
    if (!plot || !scale || scale.min == null || scale.max == null || !(factor > 0)) return;
    const min = scale.min;
    const max = scale.max;
    let anchor = (min + max) / 2;
    if (clientY !== undefined) {
      const value = plot.posToVal(clientY - plot.over.getBoundingClientRect().top, 'y');
      if (Number.isFinite(value)) anchor = Math.min(max, Math.max(min, value));
    } else {
      const newest = this.newestObject();
      if (newest !== null && newest > min && newest < max) anchor = newest;
    }
    // From a fifth of a degree up to a few thousand: beyond either there is nothing to see.
    const span = Math.min(4000, Math.max(0.2, (max - min) / factor));
    const below = (anchor - min) / (max - min);
    this.setManualY({ min: anchor - span * below, max: anchor + span * (1 - below) });
  }

  /** Slides the zoomed temperature axis by `pixels` of the chart's height (positive moves the lines down). */
  panY(pixels: number): void {
    const plot = this.plot;
    if (!plot || !this.manualY || plot.over.clientHeight === 0) return;
    const shift = ((this.manualY.max - this.manualY.min) * pixels) / plot.over.clientHeight;
    this.setManualY({ min: this.manualY.min + shift, max: this.manualY.max + shift });
  }

  /** Back to fitting everything in view. */
  resetY(): void {
    this.setManualY(null);
  }

  private newestObject(): number | null {
    const values = this.data?.columns[1];
    if (!values) return null;
    for (let i = values.length - 1; i >= 0; i--) {
      const value = values[i];
      if (typeof value === 'number') return value;
    }
    return null;
  }

  private setManualY(range: { min: number; max: number } | null): void {
    const was = this.manualY !== null;
    this.manualY = range;
    if (this.plot) {
      if (range) {
        this.plot.setScale('y', range);
      } else {
        // Hand the axis back: give it the extremes of what is drawn and let the usual padding apply.
        let low = Infinity;
        let high = -Infinity;
        for (const column of (this.data?.columns ?? []).slice(1)) {
          for (const value of column) {
            if (typeof value !== 'number') continue;
            low = Math.min(low, value);
            high = Math.max(high, value);
          }
        }
        const [min, max] = fitRange(low, high);
        this.plot.setScale('y', { min, max });
      }
    }
    if (was !== (range !== null)) this.onZoomChange?.(range !== null);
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
          range: (_plot, min, max) => (this.manualY ? [this.manualY.min, this.manualY.max] : fitRange(min, max)),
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
            const y = plot.scales.y;
            if (key === 'y' && y?.min != null && y.max != null) this.host.dataset.yRange = `${y.min.toFixed(2)},${y.max.toFixed(2)}`;
          },
        ],
      },
    };
    this.plot = new uPlot(options, this.data.columns, this.host);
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
          return {
            x: plot.valToPos(plot.data[0]![at]!, 'x', true),
            y: plot.valToPos(value, 'y', true),
            name: series.name,
            color: colors[i]!,
          };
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
