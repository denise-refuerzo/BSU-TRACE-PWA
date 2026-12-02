export function filterDemandByMonths(rows = [], months = 3) {
  const validRows = rows.filter(row => row?.date);
  const historicalRows = validRows
    .filter(row => row.type === 'historical')
    .sort((a, b) => a.date.localeCompare(b.date));
  const forecastRows = validRows
    .filter(row => row.type === 'forecast')
    .sort((a, b) => a.date.localeCompare(b.date));

  if (!historicalRows.length) return forecastRows;

  const latestHistoricalDate = new Date(`${historicalRows.at(-1).date}T00:00:00Z`);
  const selectedMonths = Number.isFinite(Number(months)) ? Number(months) : 3;
  const desiredDay = latestHistoricalDate.getUTCDate();
  const cutoffDate = new Date(Date.UTC(
    latestHistoricalDate.getUTCFullYear(),
    latestHistoricalDate.getUTCMonth() - selectedMonths,
    1
  ));
  const lastDayOfCutoffMonth = new Date(Date.UTC(
    cutoffDate.getUTCFullYear(),
    cutoffDate.getUTCMonth() + 1,
    0
  )).getUTCDate();
  cutoffDate.setUTCDate(Math.min(desiredDay, lastDayOfCutoffMonth));
  const cutoff = cutoffDate.toISOString().slice(0, 10);

  return [...historicalRows.filter(row => row.date >= cutoff), ...forecastRows];
}

export function sortMetricRows(rows = [], valueKey, direction = 'desc') {
  const multiplier = direction === 'asc' ? 1 : -1;
  return [...rows].sort((left, right) => {
    const difference = (Number(left[valueKey]) || 0) - (Number(right[valueKey]) || 0);
    if (difference !== 0) return difference * multiplier;
    return String(left.name || left.asset_name || left.route_name || '').localeCompare(
      String(right.name || right.asset_name || right.route_name || '')
    );
  });
}

export function summarizeDemandForecast(rows = []) {
  const forecastRows = rows.filter(row => row?.type === 'forecast' && row?.date);
  if (!forecastRows.length) return null;

  const vehicleTotal = forecastRows.reduce((total, row) => total + (Number(row.vehicle_demand) || 0), 0);
  const facilityTotal = forecastRows.reduce((total, row) => total + (Number(row.facility_demand) || 0), 0);
  const weekdayGroups = new Map();
  let weekdayTotal = 0;
  let weekdayCount = 0;
  let weekendTotal = 0;
  let weekendCount = 0;

  forecastRows.forEach(row => {
    const day = new Date(`${row.date}T00:00:00Z`).getUTCDay();
    const combined = (Number(row.vehicle_demand) || 0) + (Number(row.facility_demand) || 0);
    const group = weekdayGroups.get(day) || { total: 0, count: 0 };
    weekdayGroups.set(day, { total: group.total + combined, count: group.count + 1 });
    if (day === 0 || day === 6) {
      weekendTotal += combined;
      weekendCount += 1;
    } else {
      weekdayTotal += combined;
      weekdayCount += 1;
    }
  });

  const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const busiestDay = [...weekdayGroups.entries()]
    .filter(([day]) => day > 0 && day < 6)
    .map(([day, value]) => ({ day, average: value.total / value.count }))
    .sort((left, right) => right.average - left.average)[0];
  const metadata = forecastRows[0];
  const vehicleSeasonal = Number(metadata.vehicle_seasonality_score || 0) >= 0.30;
  const facilitySeasonal = Number(metadata.facility_seasonality_score || 0) >= 0.30;

  return {
    days: forecastRows.length,
    peakWarnings: forecastRows.flatMap(row => ['vehicle_demand', 'facility_demand']
      .filter(category => row[`${category}_peak_warning_available`] && row[`${category}_peak`])
      .map(category => ({
        date: row.date,
        category: category === 'vehicle_demand' ? 'Van' : 'Facility',
        probability: Number(row[`${category}_peak_probability`]),
        countThreshold: Number(row[`${category}_peak_threshold`])
      }))).sort((a, b) => a.date.localeCompare(b.date) || a.category.localeCompare(b.category)),
    peakWarningAvailable: forecastRows.some(row => row.vehicle_demand_peak_warning_available || row.facility_demand_peak_warning_available),
    historyGapWarning: Boolean(metadata.history_gap_warning),
    daysSinceLastRequest: Number(metadata.days_since_last_request || 0),
    vehicleTotal: forecastRows.some(row=>row.vehicle_demand!=null) ? vehicleTotal : null,
    facilityTotal: forecastRows.some(row=>row.facility_demand!=null) ? facilityTotal : null,
    vehicleDailyAverage: forecastRows.some(row=>row.vehicle_demand!=null) ? vehicleTotal / forecastRows.length : null,
    facilityDailyAverage: forecastRows.some(row=>row.facility_demand!=null) ? facilityTotal / forecastRows.length : null,
    weekdayDailyAverage: weekdayCount ? weekdayTotal / weekdayCount : 0,
    weekendDailyAverage: weekendCount ? weekendTotal / weekendCount : 0,
    busiestWeekday: busiestDay ? dayNames[busiestDay.day] : 'Unavailable',
    busiestWeekdayAverage: busiestDay?.average || 0,
    dominantDemand: facilityTotal >= vehicleTotal ? 'facilities' : 'vans',
    forecastBasis: metadata.projection_method || (vehicleSeasonal && facilitySeasonal
      ? 'Validated weekly pattern'
      : vehicleSeasonal || facilitySeasonal
        ? 'Mixed seasonal and baseline estimate'
        : 'Conservative weekday baseline')
  };
}

export function prepareDemandChart(rows = [], months = 3) {
  const filteredRows = filterDemandByMonths(rows, months);
  const lastHistoricalIndex = filteredRows.findLastIndex(row => row.type === 'historical');
  const transitionDate = lastHistoricalIndex >= 0 ? filteredRows[lastHistoricalIndex].date : null;

  return {
    transitionDate,
    chartReadyDemandData: filteredRows.map((row, index) => {
      const isForecast = row.type === 'forecast';
      const isLastHistorical = index === lastHistoricalIndex;
      return {
        ...row,
        van_hist: !isForecast ? row.vehicle_demand : null,
        fac_hist: !isForecast ? row.facility_demand : null,
        van_fore: row.vehicle_demand_projection_available===false ? null : isForecast ? row.vehicle_demand : (isLastHistorical ? row.vehicle_demand : null),
        fac_fore: row.facility_demand_projection_available===false ? null : isForecast ? row.facility_demand : (isLastHistorical ? row.facility_demand : null)
      };
    })
  };
}

// Sum only forecast days; never mix history with the 30-day horizon.
export function weeklyDemandForecast(rows = []) {
  const days = rows.filter(row => row?.type === 'forecast' && row?.date)
    .sort((a, b) => a.date.localeCompare(b.date));
  const weeks = [];
  for (let index = 0; index < days.length; index += 7) {
    const group = days.slice(index, index + 7);
    const vehicle = group.reduce((sum, row) => sum + Number(row.vehicle_demand || 0), 0);
    const facility = group.reduce((sum, row) => sum + Number(row.facility_demand || 0), 0);
    weeks.push({
      date: `${group[0].date} – ${group.at(-1).date}${group.length < 7 ? ` (${group.length} days, partial)` : ''}`,
      days: group.length, type: 'forecast', vehicle_demand: vehicle, facility_demand: facility,
      van_fore: group.some(row=>row.vehicle_demand!=null) ? vehicle : null, fac_fore: group.some(row=>row.facility_demand!=null) ? facility : null, van_hist: null, fac_hist: null
    });
  }
  return weeks;
}

export function weeklyDemandChart(rows = []) {
  const weeks = new Map();
  for (const row of rows) {
    if (row.type !== 'historical' || !row.date) continue;
    const monday = new Date(row.date + 'T00:00:00Z');
    monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
    const key = monday.toISOString().slice(0, 10);
    const week = weeks.get(key) || {date: key, van_hist: null, fac_hist: null, days: 0, simulatedDays: 0};
    for (const field of ['van_hist', 'fac_hist']) {
      if (row[field] != null) week[field] = (week[field] ?? 0) + row[field];
    }
    week.days++;
    if (row.simulated_day) week.simulatedDays++;
    weeks.set(key, week);
  }
  const history = [...weeks.values()].sort((a,b) => a.date.localeCompare(b.date));
  return [...history.map(week => ({
    ...week, date: week.date + (week.days === 7 ? '' : ' (partial)') +
      (week.simulatedDays === week.days ? ' · synthetic' : week.simulatedDays ? ' · partly synthetic' : ''),
    van_fore: null, fac_fore: null
  })), ...weeklyDemandForecast(rows)];
}

export function selectDemandCategory(rows = [], category = 'all') {
  return rows.map(row => ({...row,
    ...(category==='facility' ? {vehicle_demand:null,van_hist:null,van_fore:null,vehicle_demand_peak_warning_available:false} : {}),
    ...(category==='vehicle' ? {facility_demand:null,fac_hist:null,fac_fore:null,facility_demand_peak_warning_available:false} : {})
  }));
}

export function rankPotentialPeakDays(history, forecasts, category) {
  const days = forecasts.filter(row => row.type === 'forecast');
  const fields = ['vehicle_demand', 'facility_demand'].filter(field =>
    (category !== 'vehicle' || field === 'vehicle_demand') &&
    (category !== 'facility' || field === 'facility_demand') &&
    days.some(day => day[field] != null));
  if (!fields.length) return [];
  const total = row => fields.reduce((sum, field) => sum + (row[field] ?? 0), 0);
  const weekday = date => new Date(date + 'T00:00:00Z').getUTCDay();
  const samples = Array.from({length: 7}, () => ({observed: 0, peaks: 0}));
  for (const row of history) {
    if (row.type !== 'historical' || !row.coverage_end || row.simulated_day ||
        row.synthetic_history || row.date < row.history_start || row.date > row.coverage_end) continue;
    const bucket = samples[weekday(row.date)];
    bucket.observed++;
    if (total(row) > 1) bucket.peaks++;
  }
  return days.map(row => ({...row, total: total(row), ...samples[weekday(row.date)]}))
    .filter(row => row.observed >= 8 && row.peaks > 0 && row.total > 0)
    .sort((a,b) => b.peaks / b.observed - a.peaks / a.observed || b.total - a.total || a.date.localeCompare(b.date))
    .slice(0, 3);
}

// Sample whole observed days to preserve weekday patterns and joint demand.
export function simulateDemand(rows, today = new Date().toISOString().slice(0, 10)) {
  const history = rows.filter(row => row.type === 'historical' && row.coverage_end && !row.synthetic_history);
  if (!history.length) return rows;
  const {coverage_end: end, history_start: start} = history[0];
  today = today < end ? end : today;
  const dateAt = (date, days) => new Date(Date.parse(date) + days * 86400000).toISOString().slice(0, 10);
  const byWeekday = Array.from({length: 7}, () => []);
  for (const row of history) byWeekday[new Date(row.date).getUTCDay()].push(row);
  const fields = ['vehicle_demand', 'facility_demand'];
  const supported = field => history.filter(row => row[field] > 0).length >= 12 &&
    history.reduce((sum,row) => sum + (row[field] ?? 0),0) >= 20;
  const metadata = {coverage_end:end, history_start:start, simulation:true,
    projection_method:'Simulated 30-day scenario · observed weekday averages',
    ...Object.fromEntries(fields.map(field => [field+'_projection_available',supported(field)])),
    ...Object.fromEntries(fields.map(field => [field+'_reason','Not enough booking history for a 30-day scenario.']))};
  const sample = date => {
    const pool = byWeekday[new Date(date).getUTCDay()];
    const seed = Number(date.replaceAll('-', ''));
    return pool.length ? pool[((Math.imul(seed ^ (seed >>> 11), 2654435761) ^ (seed >>> 3)) >>> 0) % pool.length] : {};
  };
  const synthetic = [];
  for (const [first,last] of [['2024-01-01','2024-12-31'],[dateAt(end,1),today]]) {
    for (let date=first; date<=last; date=dateAt(date,1)) {
      if (date>=start && date<=end) continue;
      synthetic.push({...metadata,date,type:'historical',simulated_day:true,
        ...Object.fromEntries(fields.map(field => [field,sample(date)[field] ?? null]))});
    }
  }
  const forecasts = Array.from({length:30}, (_,i) => {
    const date=dateAt(today,i+1);
    const pool=byWeekday[new Date(date).getUTCDay()];
    return {...metadata,date,type:'forecast',
      ...Object.fromEntries(fields.map(field => [field,supported(field) && pool.length
        ? pool.reduce((sum,row) => sum + (row[field] ?? 0),0)/pool.length : null]))};
  }).filter(row => fields.some(field => row[field] != null));
  return [...synthetic,...history.map(row => ({...row,...metadata})),...forecasts]
    .sort((a,b) => a.date.localeCompare(b.date));
}
