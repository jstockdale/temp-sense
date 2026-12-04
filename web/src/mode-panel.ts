// The mode panel: what a sensor's mode is doing right now, and the buttons to
// correct it. One component at three sizes: a strip on the sensor page, a
// compact block on an overview card, and the whole screen in the focus view.

import type { ModeJson, SensorJson } from './api.js';
import { formatClock, formatRough, formatSpan, formatTimeOfDay } from './units.js';

export type Variant = 'page' | 'card' | 'focus';
export type Action = 'pour' | 'pressed' | 'done' | 'reset' | 'sound';

export interface PanelHost {
  act(sensorId: string, action: Action): void;
  /**
   * What the Sound button should say: switched "on" or "off" (the person's
   * choice, kept between loads), or "none" when every sound has been set to
   * None, so that nothing would be heard either way.
   */
  soundState(): 'on' | 'off' | 'none';
}

interface Button {
  action: Action;
  label: string;
  primary?: boolean;
}

interface Content {
  /** Index of the current step in STEPS, or -1 before anything has started. */
  step: number;
  headline: string;
  /** The one number that matters now, and what it counts. */
  figure: string | null;
  figureLabel: string | null;
  detail: string;
  /** Progress towards the boil, 0 to 1, when known. */
  meter: number | null;
  note: { kind: 'info' | 'warning'; text: string } | null;
  buttons: Button[];
}

const STEPS = ['Heat', 'Boil', 'Pour', 'Brew', 'Press'];

/** Works out what the panel should say. `now` is the hub's clock. */
export function describe(sensor: SensorJson, mode: ModeJson, now: number): Content {
  const cycle = mode.cycle;
  const since = (at: number | null): number => (at === null ? 0 : Math.max(0, now - at));
  const startTimer: Button = { action: 'pour', label: 'Start brew timer' };
  const base = { meter: null, note: null as Content['note'], figure: null, figureLabel: null };
  let content: Content;

  switch (mode.state) {
    case 'idle': {
      const last = mode.last_cycle;
      let detail = 'The timer starts by itself when the burner is lit.';
      if (last?.heating_at_ms != null && last.boil_at_ms != null) {
        detail = `Last time: ${formatSpan(last.boil_at_ms - last.heating_at_ms)} from lighting to the boil.`;
      }
      content = { ...base, step: -1, headline: 'Waiting for the kettle', detail, buttons: [startTimer] };
      break;
    }
    case 'heating': {
      const lit = cycle.heating_at_ms ?? mode.since_ms;
      // "about": the sensor came on after the burner, and the lit time is worked out from the climb.
      const litText = `Burner lit ${cycle.heating_estimated ? 'about ' : ''}${formatTimeOfDay(lit)}`;
      const elapsed = `${litText} · ${formatSpan(since(lit))} so far`;
      // An empty kettle on a lit burner matters more than anything else the panel could say.
      const dry: Content['note'] = mode.too_fast
        ? { kind: 'warning', text: 'Heating much faster than usual. Is there water in the kettle?' }
        : null;
      if (mode.coming_to_boil) {
        // Seconds from the boil, or just into it: no countdown could be right now.
        content = {
          ...base,
          step: 0,
          headline: 'Coming to the boil',
          figure: 'any moment',
          figureLabel: 'now',
          detail: elapsed,
          meter: mode.progress,
          note: dry,
          buttons: [startTimer, { action: 'reset', label: 'Not heating' }],
        };
      } else if (mode.boil_eta_ms !== null) {
        const byTime = mode.eta_basis === 'time';
        const due = mode.boil_eta_ms - now <= 20_000;
        content = {
          ...base,
          step: 0,
          headline: 'Heating',
          figure: formatRough((mode.boil_eta_ms - now) / 1000),
          figureLabel: due
            ? byTime ? 'should be boiling about now' : 'now boiling'
            : byTime ? 'to the boil, going by its usual time' : 'to the boil, roughly',
          detail: elapsed,
          meter: mode.progress,
          note: dry ?? (byTime
            ? {
                kind: 'info',
                text:
                  'Going by how long this kettle usually takes. The reading is not where it was last time, ' +
                  'so the sensor or the kettle has probably been moved; the next estimate will use the new level.',
              }
            : mode.pace !== null && mode.usual_boil_ms !== null
              ? {
                  kind: 'info',
                  text: `${mode.pace === 'quicker' ? 'Quicker' : 'Slower'} than usual (usually about ${formatRough(mode.usual_boil_ms / 1000)})`,
                }
              : null),
          buttons: [startTimer, { action: 'reset', label: 'Not heating' }],
        };
      } else {
        content = {
          ...base,
          step: 0,
          headline: 'Heating',
          figure: formatClock(since(lit) / 1000),
          figureLabel: 'so far',
          detail: litText,
          note: dry ?? (!mode.confirmed
            ? { kind: 'info', text: 'Just started. Still checking that this is the burner and not someone at the stove.' }
            : mode.level_passed
              ? {
                  kind: 'info',
                  text:
                    'Already reading hotter than this kettle has boiled at before, and still climbing. ' +
                    'The sensor or the kettle has probably been moved, so there is no estimate this time. ' +
                    'Watching for the reading to level off.',
                }
            : mode.plateau_c === null
              ? { kind: 'info', text: 'Learning where this kettle boils. Time-to-boil estimates start with the next boil.' }
              : null),
          buttons: [startTimer, { action: 'reset', label: 'Not heating' }],
        };
      }
      break;
    }
    case 'boiling': {
      const boiling = since(cycle.boil_at_ms);
      content = {
        ...base,
        step: 1,
        headline: 'Boiling',
        figure: formatClock(boiling / 1000),
        figureLabel: 'at the boil',
        detail: `Since ${formatTimeOfDay(cycle.boil_at_ms ?? mode.since_ms)}`,
        note: boiling >= 3 * 60_000 ? { kind: 'warning', text: `Boiling for ${formatSpan(boiling)}. Is the burner still on?` } : null,
        buttons: [startTimer],
      };
      break;
    }
    case 'resting':
      content = {
        ...base,
        step: 2,
        headline: 'Off the heat',
        figure: formatClock(since(cycle.burner_off_at_ms ?? mode.since_ms) / 1000),
        figureLabel: 'since the burner went off',
        detail: 'Pour when ready. The brew timer starts when the kettle is lifted.',
        buttons: [{ ...startTimer, label: 'Poured: start timer' }, { action: 'reset', label: 'Cancel' }],
      };
      break;
    case 'pouring': {
      // The kettle has been lifted. The brew is timed from when the water is in, a few seconds on.
      const press = cycle.press_at_ms ?? now;
      const brewAt = press - mode.steep_seconds * 1000;
      content = {
        ...base,
        step: 2,
        headline: 'Pouring',
        figure: formatClock(mode.steep_seconds),
        figureLabel: `brew timer starts in ${Math.max(1, Math.ceil((brewAt - now) / 1000))} s`,
        detail: `Kettle lifted ${formatTimeOfDay(cycle.pour_at_ms ?? mode.since_ms)} · press at ${formatTimeOfDay(press)}`,
        buttons: [{ action: 'pour', label: 'Start timer now' }, { action: 'reset', label: 'Cancel' }],
      };
      break;
    }
    case 'steeping': {
      const press = cycle.press_at_ms ?? now;
      content = {
        ...base,
        step: 3,
        headline: 'Brewing',
        figure: formatClock((press - now) / 1000),
        figureLabel: 'until press',
        detail:
          `Poured ${formatTimeOfDay(cycle.pour_at_ms ?? mode.since_ms)}` +
          `${cycle.pour_manual ? '' : ' (seen by the sensor)'} · press at ${formatTimeOfDay(press)}`,
        buttons: [{ action: 'pour', label: 'Restart timer' }, { action: 'reset', label: 'Cancel' }],
      };
      break;
    }
    case 'press':
      content = {
        ...base,
        step: 4,
        headline: 'Press now',
        figure: `+${formatClock(since(cycle.press_at_ms) / 1000)}`,
        figureLabel: `past ${formatClock(mode.steep_seconds)}`,
        detail: `Poured ${formatTimeOfDay(cycle.pour_at_ms ?? mode.since_ms)} · brewed ${formatSpan(since(cycle.brew_at_ms ?? cycle.pour_at_ms))}`,
        buttons: [
          { action: 'pressed', label: 'Pressed', primary: true },
          { action: 'done', label: 'Dismiss' },
          { action: 'pour', label: 'Restart timer' },
        ],
      };
      break;
  }

  if (!sensor.online && mode.state !== 'idle' && content.note === null) {
    content.note = { kind: 'warning', text: 'Sensor offline. Timers keep running, but nothing new can be detected.' };
  }
  return content;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export class ModePanel {
  private key = '';
  private sensorId = '';
  private steps: HTMLLIElement[] = [];
  private headline!: HTMLElement;
  private figure!: HTMLElement;
  private figureValue!: HTMLElement;
  private figureLabel!: HTMLElement;
  private meter!: HTMLElement;
  private meterFill!: HTMLElement;
  private detail!: HTMLElement;
  private note!: HTMLElement;
  private noteText!: HTMLElement;
  private actions!: HTMLElement;
  private sound: HTMLButtonElement | null = null;

  constructor(
    private readonly host: HTMLElement,
    private readonly variant: Variant,
    private readonly owner: PanelHost,
  ) {}

  update(sensor: SensorJson, now: number): void {
    const mode = sensor.mode;
    if (!mode) {
      this.host.replaceChildren();
      this.key = '';
      return;
    }
    const content = describe(sensor, mode, now);
    // The buttons are only rebuilt when the set of them changes. Rebuilding
    // them every second would swallow a tap that lands mid-rebuild.
    const key = `${sensor.id}|${mode.state}|${content.buttons.map((b) => b.label).join(',')}`;
    if (key !== this.key) {
      this.key = key;
      this.sensorId = sensor.id;
      this.build(content);
    }

    this.host.dataset.state = mode.state;
    this.steps.forEach((step, index) => {
      step.dataset.step = index < content.step ? 'done' : index === content.step ? 'current' : 'todo';
      if (index === content.step) step.setAttribute('aria-current', 'step');
      else step.removeAttribute('aria-current');
    });
    this.headline.textContent = content.headline;
    this.figure.hidden = content.figure === null;
    this.figureValue.textContent = content.figure ?? '';
    this.figureLabel.textContent = content.figureLabel ?? '';
    this.meter.hidden = content.meter === null;
    if (content.meter !== null) {
      this.meter.setAttribute('aria-valuenow', String(Math.round(content.meter * 100)));
      this.meterFill.style.width = `${Math.round(content.meter * 100)}%`;
    }
    this.detail.textContent = content.detail;
    this.note.hidden = content.note === null;
    this.note.dataset.kind = content.note?.kind ?? 'info';
    this.noteText.textContent = content.note?.text ?? '';
    if (this.sound) {
      // The label is the state it is in, not what a tap would do; the outline
      // says the same: green for on, amber where every sound is set to None
      // (a tap then opens the sounds in the Edit dialog).
      const sound = this.owner.soundState();
      this.sound.textContent = sound === 'on' ? 'Sound on' : sound === 'off' ? 'Sound off' : 'All sounds off';
      this.sound.setAttribute('aria-pressed', String(sound === 'on'));
      this.sound.dataset.state = sound;
    }
  }

  private build(content: Content): void {
    this.host.replaceChildren();

    const list = element('ol', 'mp-steps');
    this.steps = STEPS.map((label) => {
      const item = element('li', 'mp-step');
      item.append(element('span', 'mp-step-icon'), element('span', 'mp-step-label', label));
      list.append(item);
      return item;
    });

    const main = element('div', 'mp-main');
    this.headline = element('p', 'mp-headline');
    this.figure = element('p', 'mp-figure');
    this.figureValue = element('span', 'mp-figure-value');
    this.figureLabel = element('span', 'mp-figure-label');
    this.figure.append(this.figureValue, this.figureLabel);
    this.meter = element('div', 'mp-meter');
    this.meter.setAttribute('role', 'progressbar');
    this.meter.setAttribute('aria-label', 'Progress towards the boil');
    this.meter.setAttribute('aria-valuemin', '0');
    this.meter.setAttribute('aria-valuemax', '100');
    this.meterFill = element('div', 'mp-meter-fill');
    this.meter.append(this.meterFill);
    this.detail = element('p', 'mp-detail');
    this.note = element('p', 'mp-note');
    this.note.append(element('span', 'mp-note-icon'), (this.noteText = element('span', 'mp-note-text')));
    main.append(this.headline, this.figure, this.meter, this.detail, this.note);

    this.actions = element('div', 'mp-actions');
    this.sound = null;
    if (this.variant !== 'card') {
      for (const button of content.buttons) {
        const node = element('button', button.primary ? 'button button-primary' : 'button', button.label);
        node.type = 'button';
        node.addEventListener('click', () => this.owner.act(this.sensorId, button.action));
        this.actions.append(node);
      }
      this.sound = element('button', 'button button-quiet mp-sound');
      this.sound.type = 'button';
      this.sound.addEventListener('click', () => this.owner.act(this.sensorId, 'sound'));
      this.actions.append(this.sound);
    }

    // On a card the steps are left out: the headline and number are enough at a glance.
    if (this.variant === 'card') this.host.append(main);
    else this.host.append(list, main, this.actions);
  }
}
