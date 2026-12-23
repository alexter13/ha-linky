import { describe, expect, it } from 'vitest';
import dayjs from 'dayjs';
import { planLocalImport } from './local.js';
import { type DataPoint } from './format.js';

const today = dayjs('2026-01-10T10:00:00');

function hours(firstDay: string, lastDay: string, value = 1): DataPoint[] {
  const points: DataPoint[] = [];
  for (let h = dayjs(firstDay); h.isBefore(dayjs(lastDay).add(1, 'day')); h = h.add(1, 'hour')) {
    points.push({ date: h.format('YYYY-MM-DDTHH:mm:ssZ'), value });
  }
  return points;
}

const sensorFrom = (day: string) => ({ firstFullDay: dayjs(day), points: hours(day, '2026-01-10', 2) });

describe('planLocalImport', () => {
  it('Imports complete days only from the sensor', () => {
    const plan = planLocalImport({
      firstDay: dayjs('2026-01-08'),
      today,
      history: [],
      sensor: sensorFrom('2026-01-05'),
    });
    expect(plan).toEqual({ points: hours('2026-01-08', '2026-01-09', 2) });
  });

  it('Uses CSV files for the days before the sensor', () => {
    const plan = planLocalImport({
      firstDay: dayjs('2026-01-04'),
      today,
      history: hours('2025-12-01', '2026-01-08'),
      sensor: sensorFrom('2026-01-07'),
    });
    expect(plan).toEqual({
      points: [...hours('2026-01-04', '2026-01-06', 1), ...hours('2026-01-07', '2026-01-09', 2)],
    });
  });

  it('Imports nothing after a hole between the last statistic and the sensor', () => {
    const plan = planLocalImport({
      firstDay: dayjs('2026-01-04'),
      today,
      history: [],
      sensor: sensorFrom('2026-01-07'),
    });
    expect(plan.points).toEqual([]);
    expect(plan.missingFrom.format('YYYY-MM-DD')).toBe('2026-01-04');
  });

  it('Stops before a hole between the CSV file and the sensor', () => {
    const plan = planLocalImport({
      firstDay: dayjs('2026-01-03'),
      today,
      history: hours('2026-01-01', '2026-01-04'),
      sensor: sensorFrom('2026-01-07'),
    });
    expect(plan.points).toEqual(hours('2026-01-03', '2026-01-04'));
    expect(plan.missingFrom.format('YYYY-MM-DD')).toBe('2026-01-05');
  });

  it('Refuses a CSV file that starts after the last statistic', () => {
    const plan = planLocalImport({
      firstDay: dayjs('2026-01-04'),
      today,
      history: hours('2026-01-06', '2026-01-09'),
      sensor: null,
    });
    expect(plan.points).toEqual([]);
    expect(plan.missingFrom.format('YYYY-MM-DD')).toBe('2026-01-04');
  });

  it('Ignores the last day of a CSV file if it is incomplete', () => {
    const plan = planLocalImport({
      firstDay: null,
      today,
      history: hours('2026-01-06', '2026-01-08').slice(0, -5),
      sensor: null,
    });
    expect(plan.points).toEqual(hours('2026-01-06', '2026-01-07'));
    expect(plan.missingFrom.format('YYYY-MM-DD')).toBe('2026-01-08');
  });

  it('Starts with the sensor on a new installation without CSV file', () => {
    const plan = planLocalImport({ firstDay: null, today, history: [], sensor: sensorFrom('2026-01-08') });
    expect(plan).toEqual({ points: hours('2026-01-08', '2026-01-09', 2) });
  });

  it('Has nothing to do when everything is imported or when the sensor is too recent', () => {
    expect(planLocalImport({ firstDay: dayjs('2026-01-10'), today, history: [], sensor: null })).toEqual({
      points: [],
    });
    expect(planLocalImport({ firstDay: null, today, history: [], sensor: sensorFrom('2026-01-11') })).toEqual({
      points: [],
    });
  });
});
