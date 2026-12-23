import dayjs, { type Dayjs } from 'dayjs';
import { type DataPoint } from './format.js';

export type SensorData = {
  /** First day fully covered by every sensor */
  firstFullDay: Dayjs;
  points: DataPoint[];
};

export type ImportPlan = {
  points: DataPoint[];
  /** First day that no local source can provide. Nothing is imported from this day on. */
  missingFrom?: Dayjs;
};

/**
 * Select the data points to import from local sources (Home Assistant sensors and CSV files).
 *
 * - Only complete days are imported, because the synchronization resumes on a day boundary
 * - Sensors have priority, CSV files are only used for the days before the sensors existed
 * - If some days are missing, the import stops before them: once later data is saved,
 *   the hole could not be filled without a complete reset
 */
export function planLocalImport(args: {
  /** First day to import, or null to import everything */
  firstDay: Dayjs | null;
  today: Dayjs;
  history: DataPoint[];
  sensor: SensorData | null;
}): ImportPlan {
  const { sensor } = args;
  const today = args.today.startOf('day');
  const history = dropIncompleteLastDay(args.history).filter((p) => dayjs(p.date).isBefore(today));
  const firstDay = args.firstDay?.startOf('day') ?? firstDayOf(history) ?? sensor?.firstFullDay;

  if (!firstDay || !firstDay.isBefore(today)) {
    return { points: [] };
  }

  const isSensorDay = (day: Dayjs) => sensor !== null && !day.isBefore(sensor.firstFullDay);

  const result: DataPoint[] = [];
  let nextDay = firstDay;

  if (!isSensorDay(firstDay)) {
    const historyStart = firstDayOf(history);
    if (!historyStart || historyStart.isAfter(firstDay)) {
      return { points: [], missingFrom: firstDay };
    }
    const points = history.filter((p) => {
      const date = dayjs(p.date);
      return !date.isBefore(firstDay) && !isSensorDay(date);
    });
    if (points.length === 0) {
      return { points: [], missingFrom: firstDay };
    }
    result.push(...points);
    nextDay = dayjs(points[points.length - 1].date)
      .startOf('day')
      .add(1, 'day');
  }

  if (isSensorDay(nextDay)) {
    result.push(
      ...sensor.points.filter((p) => {
        const date = dayjs(p.date);
        return !date.isBefore(nextDay) && date.isBefore(today);
      }),
    );
    return { points: result };
  }

  return nextDay.isBefore(today) ? { points: result, missingFrom: nextDay } : { points: result };
}

function firstDayOf(points: DataPoint[]): Dayjs | undefined {
  return points.length > 0 ? dayjs(points[0].date).startOf('day') : undefined;
}

function dropIncompleteLastDay(points: DataPoint[]): DataPoint[] {
  if (points.length === 0) {
    return points;
  }
  const last = dayjs(points[points.length - 1].date);
  return last.hour() === 23 ? points : points.filter((p) => dayjs(p.date).isBefore(last.startOf('day')));
}
