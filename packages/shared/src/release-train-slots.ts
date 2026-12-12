/**
 * 班次名（`pc-YYYY.MM.DD-HH`）怎么读 —— 服务端和发车表卡片共用一份规则（PEN-1881）。
 *
 * **真相在 `releases/bin/train.sh`**：它的 `--ver` 正则收任意整点，
 * `^pc-([0-9]{4})\.([0-9]{2})\.([0-9]{2})-([01][0-9]|2[0-3])$`。
 * 00 / 08 / 16 是定时的普通班、17 是红线专班（PEN-462），其余整点是 `train_lib.py extra-check`
 * 按需加开的班（PEN-473）—— 加开班走同一个 train.sh，门禁 / 冒烟 / 回滚都一样，上线是真的。
 *
 * 看板那边的「固定班时刻表」只是预测用的，判断一个班次是什么班要走这里的 trainKind，
 * 别回头去查那张表：PEN-1881 就是因为卡片自己写了个只认 00/08/16/17 的正则，
 * 把加开班整条解析不了、也不显示，把真实运力显示得比实际更紧。
 */

/** train_lib SLOT_HOURS 里定时跑的普通班（UTC 整点）。 */
export const PLAIN_TRAIN_HOURS = [0, 8, 16] as const;
/** train_lib SLOT_HOURS 的 17：红线专班，只带红线，一班一张（PEN-462）。 */
export const REDLINE_TRAIN_HOUR = 17;

/** 和 train.sh:87 的 ver 正则对齐：任意整点 00–23。 */
export const TRAIN_VERSION = /^pc-(\d{4})\.(\d{2})\.(\d{2})-([01]\d|2[0-3])$/;

/** 普通固定班 / 红线专班 / 按需加开班（PEN-473）。 */
export type TrainKind = "plain" | "redline" | "extra";

export type TrainVersionParts = {
  year: number;
  month: number;
  day: number;
  /** UTC 整点 0–23。 */
  hour: number;
  kind: TrainKind;
};

/** 班次名拆开；不是班次名（车外上线、hotfix 行、越界的小时）返回 null。 */
export function parseTrainVersion(version: string): TrainVersionParts | null {
  const m = TRAIN_VERSION.exec(version);
  if (!m) return null;
  const hour = Number(m[4]);
  const plain = (PLAIN_TRAIN_HOURS as readonly number[]).includes(hour);
  return {
    year: Number(m[1]),
    month: Number(m[2]),
    day: Number(m[3]),
    hour,
    kind: hour === REDLINE_TRAIN_HOUR ? "redline" : plain ? "plain" : "extra",
  };
}

export function trainKind(version: string): TrainKind | null {
  return parseTrainVersion(version)?.kind ?? null;
}

/** 17:00 红线专班。 */
export function isRedlineTrain(version: string): boolean {
  return trainKind(version) === "redline";
}

/** 加开班：00 / 08 / 16 / 17 以外的整点，train_lib extra-check 临时起的（PEN-473）。 */
export function isExtraTrain(version: string): boolean {
  return trainKind(version) === "extra";
}

/** train.sh 没给 `--ver` 时怎么拼班次名：按这一刻的 UTC 整点。 */
export function trainVersionAt(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `pc-${date.getUTCFullYear()}.${pad(date.getUTCMonth() + 1)}.${pad(date.getUTCDate())}-${pad(date.getUTCHours())}`;
}

/**
 * 一班能带的 `@班次` 上限。加开班 = 把**下一个普通固定班**提前发，所以只带 `@班次 ≤ 那班`
 * 的单（train_lib.extra_gate 的 `TRAIN_SLOT_CAP = next_fixed(now, (0, 8, 16))`，红线一律不带）；
 * 固定班的上限就是它自己。不是班次名的照原样返回。
 */
export function trainSlotCap(version: string): string {
  const parts = parseTrainVersion(version);
  if (!parts || parts.kind !== "extra") return version;
  const next = PLAIN_TRAIN_HOURS.find((hour) => hour > parts.hour);
  const at = new Date(Date.UTC(parts.year, parts.month - 1, parts.day, next ?? PLAIN_TRAIN_HOURS[0]));
  // 当天 00 / 08 / 16 都过了（18–23 点加开）：提前发的是明天 00 班。
  if (next === undefined) at.setUTCDate(at.getUTCDate() + 1);
  return trainVersionAt(at);
}
