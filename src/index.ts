import { HomeAssistantClient } from './ha.js';
import { LinkyClient } from './linky.js';
import { getUserConfig, MeterConfig } from './config.js';
import { getMeterHistory } from './history.js';
import { formatAsStatistics, groupDataPointsByHour, incrementSums, DataPoint } from './format.js';
import { computeCosts, EntityHistoryData } from './cost.js';
import { debug, error, info, warn } from './log.js';
import cron from 'node-cron';
import dayjs, { type Dayjs } from 'dayjs';
import { planLocalImport, type SensorData } from './local.js';

async function main() {
  debug('HA Linky is starting');

  const userConfig = getUserConfig();

  // Stop if configuration is empty
  if (userConfig.meters.length === 0) {
    warn('Add-on is not configured properly');
    debug('HA Linky stopped');
    return;
  }

  const haClient = new HomeAssistantClient();
  await haClient.connect();

  // Reset statistics if needed
  for (const config of userConfig.meters) {
    if (config.action === 'reset') {
      await haClient.purge(config.prm, config.production);
      info(`Statistics removed successfully for PRM ${config.prm} !`);
    }
  }

  // Stop if nothing else to do
  if (userConfig.meters.every((config) => config.action !== 'sync')) {
    haClient.disconnect();
    info('Nothing to sync');
    debug('HA Linky stopped');
    return;
  }

  // Get energy data without any call to Conso API
  async function getLocalEnergyData(config: MeterConfig, firstDay: Dayjs | null): Promise<DataPoint[]> {
    let sensor: SensorData | null = null;
    if (config.source === 'sensor') {
      try {
        sensor = await haClient.getSensorData(config.sensors, firstDay);
      } catch (e) {
        warn(`Cannot read sensors: ${e.toString()}`);
        return [];
      }
    }

    // CSV files are only needed for the days that the sensors do not cover
    const isHistoryNeeded = !sensor || !firstDay || firstDay.isBefore(sensor.firstFullDay);
    const history = isHistoryNeeded ? await getMeterHistory(config.prm, config.production) : [];

    const { points, missingFrom } = planLocalImport({ firstDay, today: dayjs(), history, sensor });

    if (points.length > 0) {
      const from = dayjs(points[0].date).format('DD/MM/YYYY');
      const to = dayjs(points[points.length - 1].date).format('DD/MM/YYYY');
      info(`Found ${points.length} local data points from ${from} to ${to}`);
    }
    if (missingFrom) {
      const day = missingFrom.format('DD/MM/YYYY');
      if (config.source === 'csv') {
        info(`No data after this point. Add a CSV file starting on ${day} (or before) to continue`);
      } else {
        const sensorDay = sensor.firstFullDay.format('DD/MM/YYYY');
        warn(
          `Data is missing from ${day}, and the sensors only cover full days from ${sensorDay}. ` +
            `Import is paused to avoid a permanent hole: add a CSV file covering this period`,
        );
      }
    }

    return points;
  }

  async function init(config: MeterConfig) {
    info(
      `[${dayjs().format('DD/MM HH:mm')}] New PRM detected, historical ${
        config.production ? 'production' : 'consumption'
      } data import is starting`,
    );

    let energyData =
      config.source === 'api'
        ? await getMeterHistory(config.prm, config.production)
        : await getLocalEnergyData(config, null);

    if (config.source === 'api' && energyData.length === 0) {
      const client = new LinkyClient(config.token, config.prm, config.production);
      energyData = await client.getEnergyData(null);
    }

    if (energyData.length === 0) {
      warn(`No history found for PRM ${config.prm}`);
      return;
    }
    const energyStatistics = formatAsStatistics(groupDataPointsByHour(energyData));

    await haClient.saveStatistics({
      prm: config.prm,
      name: config.name,
      isProduction: config.production,
      stats: energyStatistics,
    });

    if (config.costs) {
      const entityHistory = await fetchEntityHistory(haClient, config.costs, energyData);
      const costs = computeCosts(energyData, config.costs, entityHistory);
      const costsStatistics = formatAsStatistics(groupDataPointsByHour(costs));

      if (costsStatistics.length > 0) {
        await haClient.saveStatistics({
          prm: config.prm,
          name: config.name,
          isProduction: config.production,
          isCost: true,
          stats: costsStatistics,
        });
      }
    }
  }

  async function sync(config: MeterConfig) {
    info(
      `[${dayjs().format('DD/MM HH:mm')}] Synchronization started for ${
        config.production ? 'production' : 'consumption'
      } data`,
    );

    const lastStatistic = await haClient.findLastStatistic({
      prm: config.prm,
      isProduction: config.production,
    });
    if (!lastStatistic) {
      warn(`Data synchronization failed, no previous statistic found in Home Assistant`);
      return;
    }

    // Enedis publishes data in the morning, local data is available as soon as the day is over
    const isSyncingNeeded =
      config.source === 'api'
        ? dayjs(lastStatistic.start).isBefore(dayjs().subtract(2, 'days')) && dayjs().hour() >= 6
        : dayjs(lastStatistic.start).isBefore(dayjs().subtract(1, 'day').startOf('day'));
    if (!isSyncingNeeded) {
      debug('Everything is up-to-date, nothing to synchronize');
      return;
    }
    const firstDay = dayjs(lastStatistic.start).add(1, 'day');
    const energyData =
      config.source === 'api'
        ? await new LinkyClient(config.token, config.prm, config.production).getEnergyData(firstDay)
        : await getLocalEnergyData(config, firstDay);

    if (energyData.length === 0) {
      return;
    }

    const energyStatistics = formatAsStatistics(groupDataPointsByHour(energyData));

    await haClient.saveStatistics({
      prm: config.prm,
      name: config.name,
      isProduction: config.production,
      stats: incrementSums(energyStatistics, lastStatistic.sum),
    });

    if (config.costs) {
      const entityHistory = await fetchEntityHistory(haClient, config.costs, energyData);
      const costs = computeCosts(energyData, config.costs, entityHistory);
      const costsStatistics = formatAsStatistics(groupDataPointsByHour(costs));

      if (costsStatistics.length > 0) {
        const lastCostStatistic = await haClient.findLastStatistic({
          prm: config.prm,
          isProduction: config.production,
          isCost: true,
        });
        await haClient.saveStatistics({
          prm: config.prm,
          name: config.name,
          isProduction: config.production,
          isCost: true,
          stats: incrementSums(costsStatistics, lastCostStatistic?.sum || 0),
        });
      }
    }
  }

  async function fetchEntityHistory(
    haClient: HomeAssistantClient,
    costConfigs: MeterConfig['costs'],
    energyData: DataPoint[],
  ): Promise<EntityHistoryData | undefined> {
    if (!costConfigs || costConfigs.length === 0) {
      return undefined;
    }

    // Extract unique entity IDs from cost configs
    const entityIds = [...new Set(costConfigs.filter((c) => c.entity_id).map((c) => c.entity_id!))];

    if (entityIds.length === 0) {
      return undefined;
    }

    // Determine time range from energy data
    const startTime = dayjs(energyData[0].date).subtract(1, 'day').toISOString();
    const endTime = dayjs(energyData[energyData.length - 1].date)
      .add(1, 'day')
      .toISOString();

    const entityHistory: EntityHistoryData = {};

    for (const entityId of entityIds) {
      try {
        const history = await haClient.getEntityHistory({
          entityId,
          startTime,
          endTime,
        });
        entityHistory[entityId] = history;
      } catch (e) {
        warn(`Failed to fetch history for entity ${entityId}: ${e.toString()}`);
        entityHistory[entityId] = [];
      }
    }

    return entityHistory;
  }

  // Initialize or sync data
  for (const config of userConfig.meters) {
    if (config?.action === 'sync') {
      info(`PRM ${config.prm} found in configuration for ${config.production ? 'production' : 'consumption'}`);

      const isNew = await haClient.isNewPRM({
        prm: config.prm,
        isProduction: config.production,
      });
      if (isNew) {
        await init(config);
      } else {
        await sync(config);
      }
    }
  }

  haClient.disconnect();

  // Setup cron job
  const randomMinutesOffset = Math.floor(Math.random() * 90);

  const hourOffset = Math.floor(randomMinutesOffset / 60);
  const syncHours = [6 + hourOffset, 9 + hourOffset];
  const minute = randomMinutesOffset % 60;
  const second = Math.floor(Math.random() * 60);

  info(
    `Data synchronization planned every day at ` +
      syncHours
        .map((hour) =>
          [
            hour.toString().padStart(2, '0'),
            minute.toString().padStart(2, '0'),
            second.toString().padStart(2, '0'),
          ].join(':'),
        )
        .join(' and '),
  );

  cron.schedule(`${second} ${minute} ${syncHours.join(',')} * * *`, async () => {
    await haClient.connect();
    for (const config of userConfig.meters) {
      if (config.action === 'sync') {
        await sync(config);
      }
    }

    haClient.disconnect();
  });
}

try {
  await main();
} catch (e) {
  error(e.toString());
  process.exit(1);
}
