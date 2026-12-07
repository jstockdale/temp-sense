// The mode panel: what a sensor's mode is doing right now, and the buttons to
// correct it. One component at three sizes: a strip on the sensor page, a
// compact block on an overview card, and the whole screen in the focus view.
//
// It shows one thing large: the brew to be pressed soonest, or with no brew
// being timed, the kettle. Whatever else is going on at the same time is
// listed under it, each with its own buttons: a second brew, the kettle back
// on the heat for more hot water, a pour that started no timer.

import type { BrewJson, CommandTarget, ModeJson, SensorJson } from './api.js';
import { formatClock, formatRough, formatSpan, formatTimeOfDay } from './units.js';

export type Variant = 'page' | 'card' | 'focus';
export type Action = 'pour' | 'pressed' | 'done' | 'reset' | 'brew_pour' | 'sound';

export interface PanelHost {
  /** `target` says which brew, or the kettle, where the button belongs to one of several things. */
  act(sensorId: string, action: Action, target?: CommandTarget): void;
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
  target?: CommandTarget;
}

/** Something going on beside the main thing. */
export interface Extra {
  /** Which thing it is, so its buttons are only rebuilt when it is replaced by another. */
  key: string;
  kind: 'brew' | 'kettle' | 'water';
  /** True when it wants seeing to now: a brew to press, a kettle that may be empty. */
  attention: boolean;
  title: string;
  text: string;
  sub: string | null;
  buttons: Button[];
}

export interface Content {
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
  extras: Extra[];
}

const STEPS = ['Heat', 'Boil', 'Pour', 'Brew', 'Press'];
const ORDINALS = ['First', 'Second', 'Third', 'Fourth', 'Fifth'];
const ordinal = (index: number): string => ORDINALS[index] ?? `No. ${index + 1}`;

const KETTLE: CommandTarget = { target: 'kettle' };
const WATER_NOTE = 'Lit while a brew was being timed, so this is taken as more hot water: pouring it will not start a brew timer.';

const since = (now: number, at: number | null): number => (at === null ? 0 : Math.max(0, now - at));

/** The kettle as the main thing: no brew is being timed. */
function describeKettle(mode: ModeJson, now: number): Content {
  const kettle = mode.kettle;
  const startTimer: Button = { action: 'pour', label: 'Start brew timer' };
  const base = { meter: null, note: null as Content['note'], figure: null, figureLabel: null, extras: [] as Extra[] };
  const water: Content['note'] = kettle.for_water ? { kind: 'info', text: WATER_NOTE } : null;

  switch (kettle.state) {
    case 'idle': {
      const last = mode.last_cycle;
      let detail = 'The timer starts by itself when the burner is lit.';
      if (last?.heating_at_ms != null && last.boil_at_ms != null) {
        detail = `Last time: ${formatSpan(last.boil_at_ms - last.heating_at_ms)} from lighting to the boil.`;
      }
      return { ...base, step: -1, headline: 'Waiting for the kettle', detail, buttons: [startTimer] };
    }
    case 'heating': {
      const lit = kettle.heating_at_ms ?? kettle.since_ms;
      // "about": the sensor came on after the burner, and the lit time is worked out from the climb.
      const litText = `Burner lit ${kettle.heating_estimated ? 'about ' : ''}${formatTimeOfDay(lit)}`;
      const elapsed = `${litText} · ${formatSpan(since(now, lit))} so far`;
      // An empty kettle on a lit burner matters more than anything else the panel could say.
      const dry: Content['note'] = mode.too_fast
        ? { kind: 'warning', text: 'Heating much faster than usual. Is there water in the kettle?' }
        : null;
      const buttons: Button[] = [startTimer, { action: 'reset', label: 'Not heating', target: KETTLE }];
      if (mode.coming_to_boil) {
        // Seconds from the boil, or just into it: no countdown could be right now.
        return {
          ...base,
          step: 0,
          headline: 'Coming to the boil',
          figure: 'any moment',
          figureLabel: 'now',
          detail: elapsed,
          meter: mode.progress,
          note: dry ?? water,
          buttons,
        };
      }
      if (mode.boil_eta_ms !== null) {
        const byTime = mode.eta_basis === 'time';
        const due = mode.boil_eta_ms - now <= 20_000;
        return {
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
              : water),
          buttons,
        };
      }
      return {
        ...base,
        step: 0,
        headline: 'Heating',
        figure: formatClock(since(now, lit) / 1000),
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
            : water),
        buttons,
      };
    }
    case 'boiling': {
      const boiling = since(now, kettle.boil_at_ms);
      return {
        ...base,
        step: 1,
        headline: 'Boiling',
        figure: formatClock(boiling / 1000),
        figureLabel: 'at the boil',
        detail: `Since ${formatTimeOfDay(kettle.boil_at_ms ?? kettle.since_ms)}`,
        note: boiling >= 3 * 60_000 ? { kind: 'warning', text: `Boiling for ${formatSpan(boiling)}. Is the burner still on?` } : water,
        buttons: [startTimer],
      };
    }
    case 'resting':
      return {
        ...base,
        step: 2,
        headline: 'Off the heat',
        figure: formatClock(since(now, kettle.burner_off_at_ms ?? kettle.since_ms) / 1000),
        figureLabel: 'since the burner went off',
        detail: kettle.for_water
          ? 'More hot water: lifting the kettle will not start a brew timer.'
          : 'Pour when ready. The brew timer starts when the kettle is lifted.',
        buttons: [{ ...startTimer, label: 'Poured: start timer' }, { action: 'reset', label: 'Cancel', target: KETTLE }],
      };
  }
}

/** A brew as the main thing. `name` is "First brew" and so on where there is more than one, otherwise null. */
function describeBrew(mode: ModeJson, brew: BrewJson, now: number, name: string | null): Content {
  const cycle = brew.cycle;
  const target: CommandTarget = { brew: brew.id };
  const base = { meter: null, note: null as Content['note'], extras: [] as Extra[] };
  const called = (headline: string): string => (name === null ? headline : `${name}: ${headline.toLowerCase()}`);
  const press = cycle.press_at_ms ?? now;

  switch (brew.state) {
    case 'pouring': {
      // The kettle has been lifted. The brew is timed from when the water is in, a few seconds on.
      const brewAt = press - mode.steep_seconds * 1000;
      return {
        ...base,
        step: 2,
        headline: called('Pouring'),
        figure: formatClock(mode.steep_seconds),
        figureLabel: `brew timer starts in ${Math.max(1, Math.ceil((brewAt - now) / 1000))} s`,
        detail: `Kettle lifted ${formatTimeOfDay(cycle.pour_at_ms ?? brew.since_ms)} · press at ${formatTimeOfDay(press)}`,
        buttons: [{ action: 'pour', label: 'Start timer now', target }, { action: 'reset', label: 'Cancel', target }],
      };
    }
    case 'steeping':
      return {
        ...base,
        step: 3,
        headline: called('Brewing'),
        figure: formatClock((press - now) / 1000),
        figureLabel: 'until press',
        detail:
          `Poured ${formatTimeOfDay(cycle.pour_at_ms ?? brew.since_ms)}` +
          `${cycle.pour_manual ? '' : ' (seen by the sensor)'} · press at ${formatTimeOfDay(press)}`,
        buttons: [{ action: 'pour', label: 'Restart timer', target }, { action: 'reset', label: 'Cancel', target }],
      };
    case 'press':
      return {
        ...base,
        step: 4,
        headline: called('Press now'),
        figure: `+${formatClock(since(now, cycle.press_at_ms) / 1000)}`,
        figureLabel: `past ${formatClock(mode.steep_seconds)}`,
        detail:
          `Poured ${formatTimeOfDay(cycle.pour_at_ms ?? brew.since_ms)} · ` +
          `brewed ${formatSpan(since(now, cycle.brew_at_ms ?? cycle.pour_at_ms))}`,
        buttons: [
          { action: 'pressed', label: 'Pressed', primary: true, target },
          { action: 'done', label: 'Dismiss', target },
          { action: 'pour', label: 'Restart timer', target },
        ],
      };
  }
}

/** A brew that is not the next to be pressed: one line and its buttons. */
function brewExtra(mode: ModeJson, brew: BrewJson, now: number, index: number): Extra {
  const cycle = brew.cycle;
  const target: CommandTarget = { brew: brew.id };
  const press = cycle.press_at_ms ?? now;
  const poured = `Poured ${formatTimeOfDay(cycle.pour_at_ms ?? brew.since_ms)}`;
  const base = { key: `brew-${brew.id}`, kind: 'brew' as const, title: `${ordinal(index)} brew` };
  switch (brew.state) {
    case 'pouring':
      return {
        ...base,
        attention: false,
        text: `Pouring · timer starts in ${Math.max(1, Math.ceil((press - mode.steep_seconds * 1000 - now) / 1000))} s`,
        sub: `Kettle lifted ${formatTimeOfDay(cycle.pour_at_ms ?? brew.since_ms)} · press at ${formatTimeOfDay(press)}`,
        buttons: [{ action: 'reset', label: 'Cancel', target }],
      };
    case 'steeping':
      return {
        ...base,
        attention: false,
        text: `${formatClock((press - now) / 1000)} until press`,
        sub: `${poured} · press at ${formatTimeOfDay(press)}`,
        buttons: [{ action: 'reset', label: 'Cancel', target }],
      };
    case 'press':
      return {
        ...base,
        attention: true,
        text: `Press now · +${formatClock(since(now, cycle.press_at_ms) / 1000)} past ${formatClock(mode.steep_seconds)}`,
        sub: `${poured} · brewed ${formatSpan(since(now, cycle.brew_at_ms ?? cycle.pour_at_ms))}`,
        buttons: [{ action: 'pressed', label: 'Pressed', primary: true, target }, { action: 'done', label: 'Dismiss', target }],
      };
  }
}

/** The kettle back on the heat while a brew is being timed. */
function kettleExtra(mode: ModeJson, now: number): Extra {
  const kettle = mode.kettle;
  const base = { key: 'kettle', kind: 'kettle' as const, title: 'Kettle', attention: false, buttons: [] as Button[] };
  const sub = kettle.for_water ? 'For more hot water: pouring it will not start a brew timer.' : null;
  const notHeating: Button = { action: 'reset', label: 'Not heating', target: KETTLE };
  switch (kettle.state) {
    case 'heating': {
      if (mode.too_fast) {
        return { ...base, attention: true, text: 'Heating much faster than usual. Is there water in it?', sub, buttons: [notHeating] };
      }
      if (!mode.confirmed) {
        return { ...base, text: 'On the heat again?', sub: 'Still checking that this is the burner and not someone at the stove.', buttons: [notHeating] };
      }
      let text = `Heating · ${formatClock(since(now, kettle.heating_at_ms ?? kettle.since_ms) / 1000)} so far`;
      if (mode.coming_to_boil) {
        text = 'Coming to the boil';
      } else if (mode.boil_eta_ms !== null) {
        const rough = formatRough((mode.boil_eta_ms - now) / 1000);
        text = rough === 'any moment' ? 'Heating · boiling any moment' : `Heating · about ${rough} to the boil`;
      }
      return { ...base, text, sub, buttons: [notHeating] };
    }
    case 'boiling': {
      const boiling = since(now, kettle.boil_at_ms);
      const long = boiling >= 3 * 60_000;
      return { ...base, attention: long, text: `Boiling · ${formatClock(boiling / 1000)}${long ? ' · is the burner still on?' : ''}`, sub };
    }
    case 'resting':
      return { ...base, text: `Off the heat · ${formatClock(since(now, kettle.burner_off_at_ms ?? kettle.since_ms) / 1000)}`, sub };
    case 'idle':
      return { ...base, text: '', sub: null };
  }
}

/** A pour that was taken as hot water, with the way to say it was a brew. */
function waterExtra(pour: { id: number; at_ms: number }): Extra {
  return {
    key: `water-${pour.id}`,
    kind: 'water',
    attention: false,
    title: `Hot water poured ${formatTimeOfDay(pour.at_ms)}`,
    text: 'No brew timer was started for it.',
    sub: null,
    buttons: [{ action: 'brew_pour', label: 'That was a brew: time it', target: { brew: pour.id } }],
  };
}

/** Works out what the panel should say. `now` is the hub's clock. */
export function describe(sensor: SensorJson, mode: ModeJson, now: number): Content {
  const first = mode.brews[0];
  const content = first
    ? describeBrew(mode, first, now, mode.brews.length > 1 ? `${ordinal(0)} brew` : null)
    : describeKettle(mode, now);
  content.extras = mode.brews.slice(1).map((brew, index) => brewExtra(mode, brew, now, index + 1));
  if (first && mode.kettle.state !== 'idle') content.extras.push(kettleExtra(mode, now));
  if (mode.water_pour) content.extras.push(waterExtra(mode.water_pour));

  const busy = first !== undefined || mode.kettle.state !== 'idle';
  if (!sensor.online && busy && content.note === null) {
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
  private extras: { root: HTMLElement; title: HTMLElement; text: HTMLElement; sub: HTMLElement }[] = [];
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
    const labels = (buttons: Button[]): string => buttons.map((b) => b.label).join(',');
    const key =
      `${sensor.id}|${mode.state}|${mode.brews[0]?.id ?? ''}|${labels(content.buttons)}|` +
      content.extras.map((extra) => `${extra.key}:${labels(extra.buttons)}`).join(';');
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
    content.extras.forEach((extra, index) => {
      const nodes = this.extras[index]!;
      nodes.root.dataset.attention = String(extra.attention);
      nodes.title.textContent = extra.title;
      nodes.text.textContent = extra.text;
      nodes.sub.hidden = extra.sub === null;
      nodes.sub.textContent = extra.sub ?? '';
    });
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

    const makeButton = (button: Button): HTMLButtonElement => {
      const node = element('button', button.primary ? 'button button-primary' : 'button', button.label);
      node.type = 'button';
      node.addEventListener('click', () => this.owner.act(this.sensorId, button.action, button.target));
      return node;
    };

    this.actions = element('div', 'mp-actions');
    this.sound = null;
    if (this.variant !== 'card') {
      for (const button of content.buttons) this.actions.append(makeButton(button));
      this.sound = element('button', 'button button-quiet mp-sound');
      this.sound.type = 'button';
      this.sound.addEventListener('click', () => this.owner.act(this.sensorId, 'sound'));
      this.actions.append(this.sound);
    }

    // Whatever else is going on, each on a line of its own with its buttons.
    const also = element('div', 'mp-extras');
    also.hidden = content.extras.length === 0;
    this.extras = content.extras.map((extra) => {
      const root = element('section', 'mp-extra');
      root.dataset.kind = extra.kind;
      const words = element('div', 'mp-extra-words');
      const title = element('p', 'mp-extra-title');
      const text = element('p', 'mp-extra-text');
      const sub = element('p', 'mp-extra-sub');
      words.append(title, text, sub);
      root.append(words);
      if (this.variant !== 'card' && extra.buttons.length > 0) {
        const actions = element('div', 'mp-extra-actions');
        for (const button of extra.buttons) actions.append(makeButton(button));
        root.append(actions);
      }
      also.append(root);
      return { root, title, text, sub };
    });

    // On a card the steps are left out: the headline and number are enough at a glance.
    if (this.variant === 'card') this.host.append(main, also);
    else this.host.append(list, main, this.actions, also);
  }
}
