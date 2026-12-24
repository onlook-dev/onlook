/** Every field of these events is a count, a whole millisecond figure, a flag or a fixed label (ONL-2582). */

export const TYPING_SURFACES = ['chat_panel', 'inline_chat'] as const;
export type TypingSurface = (typeof TYPING_SURFACES)[number];

export const INTERACTION_SURFACES = [...TYPING_SURFACES, 'canvas', 'tab', 'projects-nav', 'project-card', 'top-bar', 'other'] as const;
export type InteractionSurface = (typeof INTERACTION_SURFACES)[number];

export const INTERACTION_INPUTS = ['key', 'pointer'] as const;
export type InteractionInput = (typeof INTERACTION_INPUTS)[number];

const SURFACE_TYPING_FIELDS = [
  'keystrokes',
  'from_50_to_100',
  'from_100_to_200',
  'from_200_to_500',
  'gte_500',
  'p95_ms',
  'max_ms',
] as const;

type Prefixed<P extends string, F extends readonly string[]> = `${P}_${F[number]}`;

/** Keystrokes under Event Timing's 16 ms floor produce no entry: they rank as zero in `*_p95_ms`, and keystrokes minus the four buckets is the under-50 count. */
export const CHAT_TYPING_COUNTS = [
  ...SURFACE_TYPING_FIELDS.map((field) => `chat_panel_${field}` as Prefixed<'chat_panel', typeof SURFACE_TYPING_FIELDS>),
  ...SURFACE_TYPING_FIELDS.map((field) => `inline_chat_${field}` as Prefixed<'inline_chat', typeof SURFACE_TYPING_FIELDS>),
  'busy_keystrokes',
  'busy_over_100',
  'idle_keystrokes',
  'idle_over_100',
  'other_tab_busy_keystrokes',
  'other_tab_busy_over_100',
  'input_delay_max_ms',
  'processing_max_ms',
  'presentation_max_ms',
  'loaf_count',
  'loaf_blocking_ms',
  'interaction_count',
  'frames_on_page',
  'js_heap_mb',
  'window_ms',
  'instrument_ms',
] as const;

export type ChatTypingSummary = Record<(typeof CHAT_TYPING_COUNTS)[number], number> & {
  replay_recording: boolean;
};

export const SLOW_INTERACTION_COUNTS = [
  'duration_ms',
  'input_delay_ms',
  'processing_ms',
  'presentation_ms',
  'loaf_count',
  'loaf_blocking_ms',
  'style_layout_ms',
  'forced_style_layout_ms',
  'frames_on_page',
  'js_heap_mb',
] as const;

export type SlowInteraction = Record<(typeof SLOW_INTERACTION_COUNTS)[number], number> & {
  surface: InteractionSurface;
  input: InteractionInput;
  agent_busy: boolean;
  other_tab_agent_busy: boolean;
  replay_recording: boolean;
};

/** Frame intervals are animation-frame callbacks in the tab during a gesture: the tab's own frame production, not what the display showed. */
export const CANVAS_PAN_COUNTS = [
  'gestures',
  'wheel_gestures',
  'pinch_gestures',
  'zoom_gestures',
  'drag_gestures',
  'busy_gestures',
  'gesture_ms',
  'frames',
  'dropped_pct',
  'refresh_hz',
  'lt_20',
  'from_20_to_33',
  'from_33_to_50',
  'from_50_to_100',
  'gte_100',
  'p95_interval_ms',
  'p50_interval_ms',
  'p99_interval_ms',
  'pan_intervals',
  'pan_p50_interval_ms',
  'pan_p95_interval_ms',
  'pan_p99_interval_ms',
  'zoom_intervals',
  'zoom_p50_interval_ms',
  'zoom_p95_interval_ms',
  'zoom_p99_interval_ms',
  'max_interval_ms',
  'loaf_count',
  'loaf_blocking_ms',
  'style_layout_ms',
  'frames_on_page',
  'frames_visible_max',
  'frames_visible_mean',
  'window_ms',
  'instrument_ms',
] as const;

export type CanvasPanSummary = Record<(typeof CANVAS_PAN_COUNTS)[number], number> & {
  replay_recording: boolean;
};

export const PAN_KINDS = ['wheel', 'pinch', 'wheel-zoom', 'drag'] as const;
export type PanKind = (typeof PAN_KINDS)[number];

/** Electron's own processes come from `app.getAppMetrics()`; the rest are main's descendants, read by `ps` and labelled by what they descend from. */
export const PROCESS_CLASSES = [
  'browser',
  'gpu',
  'band',
  'tab',
  'frame',
  'utility',
  'dev_server',
  'claude_cli',
  'codex',
  'terminal',
  'other',
] as const;
export type ProcessClass = (typeof PROCESS_CLASSES)[number];

/** Only a process list names these, so each field is `null`, never `0`, where none is read (ONL-2582). */
export const DESCENDANT_PROCESS_CLASSES = ['claude_cli', 'codex', 'terminal'] as const satisfies readonly ProcessClass[];
export type DescendantProcessClass = (typeof DESCENDANT_PROCESS_CLASSES)[number];

type ClassFields = `${ProcessClass}_${'count' | 'mb' | 'cpu_pct'}`;
type DescendantFields = `${DescendantProcessClass}_${'count' | 'mb' | 'cpu_pct'}`;

export const RESOURCE_MEASURES = [
  ...PROCESS_CLASSES.flatMap((processClass) => ['count', 'mb', 'cpu_pct'].map((field) => `${processClass}_${field}` as ClassFields)),
  'total_mb', 'total_cpu_pct', 'tab_mb_max', 'tab_mb_median', 'open_tabs', 'webviews',
] as const;
export type ResourceMeasure = (typeof RESOURCE_MEASURES)[number];

/** `tab_mb_max` is a reading's own field, so the tab class's memory takes no `_min` or `_max` companion over it (ONL-2582). */
export const UNBOUNDED_RESOURCE_MEASURES = ['tab_mb'] as const satisfies readonly ResourceMeasure[];
export type BoundedResourceMeasure = Exclude<ResourceMeasure, (typeof UNBOUNDED_RESOURCE_MEASURES)[number]>;

/** `busy` is a tick taken while an Onlook Agent session streamed and `idle` one taken while none did; a zero in any of these is an observation, never a missing reading (ONL-3796). */
export const LOOP_READING_FIELDS = [
  'loop_busy_cpu_ms',
  'loop_idle_cpu_ms',
  'loop_busy_samples',
  'loop_idle_samples',
  'loop_busy_lag_ms',
  'loop_idle_lag_ms',
  'loop_busy_over_100',
  'loop_idle_over_100',
  'loop_dropped_samples',
  'loop_dropped_cpu_ms',
] as const;
export type LoopReadingField = (typeof LOOP_READING_FIELDS)[number];
export type LoopReading = Record<LoopReadingField, number>;

export function emptyLoopReading(): LoopReading {
  return Object.fromEntries(LOOP_READING_FIELDS.map((field) => [field, 0])) as LoopReading;
}

export const THERMAL_STATES = ['unknown', 'nominal', 'fair', 'serious', 'critical'] as const;
export type ThermalState = (typeof THERMAL_STATES)[number];

export const RAM_BUCKETS = ['lte_8', 'lte_16', 'lte_32', 'lte_64', 'gt_64'] as const;
export type RamBucket = (typeof RAM_BUCKETS)[number];

export type ResourceClassReading = Record<Exclude<ClassFields, DescendantFields>, number> & Record<DescendantFields, number | null>;

/** `*_mb` is resident size (`memory_measure`), not the footprint Activity Monitor shows; `*_cpu_pct` is the window's average share of one core. */
export type AppResourcesReading = ResourceClassReading & LoopReading & {
  memory_measure: 'resident';
  total_mb: number;
  total_cpu_pct: number;
  tab_mb_max: number;
  tab_mb_median: number;
  open_tabs: number;
  webviews: number;
  uptime_min: number;
  on_battery: boolean;
  thermal_state: ThermalState;
  display_hz: number;
  ram_gb_bucket: RamBucket;
  window_ms: number;
  instrument_ms: number;
  /** Time before Onlook's first window was shown belongs to none of the three presence figures (ONL-3793). */
  hidden_ms: number;
  unfocused_ms: number;
  focused_ms: number;
  agent_busy_ms: number;
};

/** Summed across the readings a report folds; every other field outside `RESOURCE_MEASURES` is the last reading's (ONL-3793). */
export const RESOURCE_TOTALS = [
  'window_ms', 'instrument_ms', 'hidden_ms', 'unfocused_ms', 'focused_ms', 'agent_busy_ms', ...LOOP_READING_FIELDS,
] as const satisfies readonly (keyof AppResourcesReading)[];
export type ResourceTotal = (typeof RESOURCE_TOTALS)[number];

export const LAST_READING_FIELDS = ['memory_measure', 'uptime_min', 'on_battery', 'thermal_state', 'display_hz', 'ram_gb_bucket'] as const satisfies readonly (keyof AppResourcesReading)[];
export type LastReadingField = (typeof LAST_READING_FIELDS)[number];

export type FieldPartition<Keys extends string, A extends string, B extends string, C extends string> =
  [Exclude<Keys, A | B | C>, Exclude<A | B | C, Keys>, (A & B) | (B & C) | (A & C)] extends [never, never, never]
    ? true
    : false;

/** A reading's every field folds by exactly one rule: a median with extrema, a sum across the report, or the last reading's value (ONL-3796). */
export const READING_FIELDS_PARTITIONED: FieldPartition<
  keyof AppResourcesReading & string,
  ResourceMeasure,
  ResourceTotal,
  LastReadingField
> = true;

export type AppResourcesSample = AppResourcesReading
  & Record<`${Exclude<BoundedResourceMeasure, DescendantFields>}_${'min' | 'max'}`, number>
  & Record<`${DescendantFields}_${'min' | 'max'}`, number | null>
  & { sample_count: number };

/** What the next launch found the previous one left behind. Several distinct endings leave byte-identical markers, so a member names the evidence and the ending is a definition in the analytics tool (ONL-3795). */
export const PREVIOUS_LAUNCH_EVIDENCE = [
  'marker_unreadable',
  'marker_future_version',
  'marker_legacy',
  'app_updated',
  'restarted_since',
  'running_no_reading',
  'running_with_reading',
] as const;
export type PreviousLaunchEvidence = (typeof PREVIOUS_LAUNCH_EVIDENCE)[number];

export const GONE_REASONS = [
  'abnormal-exit',
  'killed',
  'crashed',
  'oom',
  'launch-failed',
  'integrity-failure',
  'memory-eviction',
] as const;
export type GoneReason = (typeof GONE_REASONS)[number];

export interface ProcessGone {
  process_class: ProcessClass;
  utility_service?: 'dev_server' | 'machine_check' | 'network' | 'audio' | 'video_capture' | 'storage' | 'unknown';
  reason: GoneReason;
  exit_code: number;
}
