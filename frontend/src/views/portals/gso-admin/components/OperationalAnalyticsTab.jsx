import { Fragment, useEffect, useMemo, useState } from 'react';
import {
  Activity, BarChart2, Check, Database, Download, Info, Lightbulb, Maximize2,
  Move, Package, RotateCcw, Search, Settings, Truck, Zap
} from 'lucide-react';
import { Bar, Doughnut, Line, Pie } from 'react-chartjs-2';
import { baseChartOptions, buildForecastChartData, forecastChartOptions } from '../analyticsCharts';
import { prepareDemandChart, rankPotentialPeakDays, simulateDemand, selectDemandCategory, sortMetricRows, summarizeDemandForecast, weeklyDemandChart } from '../demandAnalytics';

import { fetchWithAuth } from '../../../../api';

const COLORS = ['#991b1b', '#2563eb', '#059669', '#d97706', '#7c3aed', '#db2777', '#0891b2', '#4b5563'];
const GSO_LAYOUT = [
  { id: 'frequency', size: 1 },
  { id: 'forecast', size: 3 },
  { id: 'vehicles', size: 2 }
];

const ICT_LAYOUT = [
  { id: 'bottleneck', size: 2 },
  { id: 'traffic', size: 1 },
  { id: 'frequency', size: 1 },
  { id: 'routing', size: 2 }
];

const getLayoutConfig = scope => scope === 'ict'
  ? { key: 'ict-operational-analytics-layout-v1', defaultLayout: ICT_LAYOUT }
  : { key: 'gso-operational-analytics-layout-v2', defaultLayout: GSO_LAYOUT };

function readLayout(scope) {
  const { key, defaultLayout } = getLayoutConfig(scope);
  try {
    const stored = JSON.parse(localStorage.getItem(key));
    if (!Array.isArray(stored)) return defaultLayout;
    const validIds = new Set(defaultLayout.map(item => item.id));
    const valid = stored.filter(item => validIds.has(item.id) && [1, 2, 3].includes(item.size));
    const missing = defaultLayout.filter(item => !valid.some(saved => saved.id === item.id));
    return [...valid, ...missing];
  } catch {
    return defaultLayout;
  }
}

function ChartSwitch({ value, onChange, options }) {
  return (
    <div className="inline-flex items-center rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-[#1c1113] p-1" aria-label="Chart type">
      {options.map(option => (
        <button
          key={option.value}
          type="button"
          onClick={() => onChange(option.value)}
          className={`rounded-md px-2.5 py-1 text-[10px] font-bold transition-colors ${
            value === option.value ? 'bg-white dark:bg-[#2b1317] text-gray-900 dark:text-white shadow-sm' : 'text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200'
          }`}
          aria-pressed={value === option.value}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function EmptyState({ message }) {
  return <div className="flex h-full items-center justify-center text-center text-xs font-semibold text-gray-400 dark:text-gray-500">{message}</div>;
}

function SortSelect({ value, onChange, highestLabel = 'Highest first', lowestLabel = 'Lowest first' }) {
  return (
    <select
      value={value}
      onChange={event => onChange(event.target.value)}
      aria-label="Sort metric"
      className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-[#1c1113] px-3 py-2 text-xs font-bold text-gray-700 dark:text-gray-300 sm:w-auto"
    >
      <option value="desc">{highestLabel}</option>
      <option value="asc">{lowestLabel}</option>
    </select>
  );
}

function DashboardCard({ card, editMode, onResize, onDragStart, onDrop, children, title, subtitle, icon, headerAction, accent = 'border-t-gray-400' }) {
  const span = card.size === 3 ? 'xl:col-span-3' : card.size === 2 ? 'xl:col-span-2' : 'xl:col-span-1';
  return (
    <section
      draggable={editMode}
      onDragStart={() => onDragStart(card.id)}
      onDragOver={event => editMode && event.preventDefault()}
      onDrop={() => onDrop(card.id)}
      className={`${span} min-h-[360px] rounded-2xl border-x border-b border-t-4 ${accent} bg-white dark:bg-[#180e10] p-4 shadow-sm transition-all sm:min-h-[390px] sm:p-6 ${
        editMode ? 'cursor-move border-dashed ring-1 ring-gray-200 dark:ring-gray-700 hover:shadow-md' : 'border-gray-200 dark:border-[#42292f]'
      }`}
    >
      <div className="mb-5 flex min-h-14 flex-col items-start justify-between gap-3 border-b border-gray-100 dark:border-[#42292f] pb-4 sm:flex-row">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-bold text-gray-900 dark:text-white">{icon}{title}</h3>
          <p className="mt-1 text-xs font-medium leading-relaxed text-gray-500 dark:text-gray-400">{subtitle}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
        {headerAction}
        {editMode && (
          <div className="flex shrink-0 items-center gap-1">
            <Move size={16} className="text-gray-400" aria-hidden="true" />
            <button
              type="button"
              onClick={event => { event.stopPropagation(); onResize(card.id); }}
              className="rounded-lg border border-gray-200 dark:border-gray-700 p-1.5 text-gray-500 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-[#2b1317] hover:text-gray-900 dark:hover:text-white"
              title="Resize card"
            >
              <Maximize2 size={15} />
            </button>
          </div>
        )}
        </div>
      </div>
      {children}
    </section>
  );
}

function RankedChart({ rows, labelKey, valueKey, chartType, datasetLabel, unit = '', barColor = '#4f46e5' }) {
  const data = {
    labels: rows.map(row => row[labelKey]),
    datasets: [{
      label: datasetLabel,
      data: rows.map(row => Number(row[valueKey] || 0)),
      backgroundColor: chartType === 'bar' ? barColor : rows.map((_, index) => COLORS[index % COLORS.length]),
      borderColor: chartType === 'bar' ? barColor : '#180e10',
      borderWidth: chartType === 'bar' ? 0 : 2,
      borderRadius: chartType === 'bar' ? 6 : 0
    }]
  };
  const options = chartType === 'bar' ? {
    ...baseChartOptions,
    indexAxis: 'y',
    plugins: { ...baseChartOptions.plugins, legend: { display: false } },
    scales: {
      x: { beginAtZero: true, grid: { color: 'rgba(150,150,150,0.1)' }, ticks: { callback: value => `${value}${unit}`, font: { size: 10 } } },
      y: { grid: { display: false }, ticks: { font: { size: 10, weight: 600 } } }
    }
  } : baseChartOptions;
  if (chartType === 'pie') return <Pie data={data} options={options} />;
  if (chartType === 'doughnut') return <Doughnut data={data} options={{ ...options, cutout: '58%' }} />;
  return <Bar data={data} options={options} />;
}

export default function OperationalAnalyticsTab({
  auditStartDate, setAuditStartDate, auditEndDate, setAuditEndDate,
  handleGenerateAuditReport, isAnalyticsLoading, bottleneckSearch,
  setBottleneckSearch, bottleneckSort, setBottleneckSort,
  processedBottleneckData, demandTimeFilter,
  setDemandTimeFilter, chartReadyDemandData, rawDemandData, systemHealth, routePerf,
  administrativeInsights, analyticsScope = 'gso'
}) {
  const { key: layoutKey, defaultLayout } = getLayoutConfig(analyticsScope);
  const [editMode, setEditMode] = useState(false);
  const [layout, setLayout] = useState(() => readLayout(analyticsScope));
  const [draggedId, setDraggedId] = useState(null);
  const [bottleneckMode, setBottleneckMode] = useState('office');
  const [bottleneckChart, setBottleneckChart] = useState('bar');
  const [trafficChart, setTrafficChart] = useState('line');
  const [trafficRange, setTrafficRange] = useState(12);
  const frequencyMode = analyticsScope === 'ict' ? 'documents' : 'assets';
  const [frequencyChart, setFrequencyChart] = useState('bar');
  const [forecastChart, setForecastChart] = useState('line');
  const [forecastPeriod, setForecastPeriod] = useState('daily');
  const [demandCategory,setDemandCategory] = useState('all');
  const [selectedFacility,setSelectedFacility] = useState('');
  const [facilityResult,setFacilityResult] = useState({name:'',rows:[],error:''});
  useEffect(() => {
    if (!selectedFacility) return;
    let active=true;
    fetchWithAuth(`/api/analytics/peak-demand?facility=${encodeURIComponent(selectedFacility)}`)
      .then(async response => { if (!response.ok) throw new Error('Could not load this facility’s history.'); return response.json(); })
      .then(rows => { if(active) setFacilityResult({name:selectedFacility,rows,error:''}); })
      .catch(error => { if(active) setFacilityResult({name:selectedFacility,rows:[],error:error.message}); });
    return () => {active=false;};
  },[selectedFacility]);
  const facilityLoading=Boolean(selectedFacility && facilityResult.name!==selectedFacility);
  const facilityError=selectedFacility && facilityResult.name===selectedFacility ? facilityResult.error : '';
  const sourceRows = selectedFacility && !facilityLoading && !facilityError ? facilityResult.rows : rawDemandData;
  const scenarioRows = useMemo(() => sourceRows?.some(row => row.coverage_end) ? simulateDemand(sourceRows) : null, [sourceRows]);
  const demandRows = selectDemandCategory(
    selectedFacility && (facilityLoading || facilityError) ? [] :
      scenarioRows || selectedFacility
        ? prepareDemandChart(scenarioRows || sourceRows, demandTimeFilter).chartReadyDemandData
        : chartReadyDemandData || [], demandCategory);
  const demandMetadata=demandRows[0] || {};
  const projectionStart = demandRows.find(row => row.type === 'forecast' &&
    (row.vehicle_demand != null || row.facility_demand != null))?.date;
  const simulation = Boolean(demandMetadata.simulation);
  const verifiedCoverage = rawDemandData?.find(row => row.coverage_end);
  const facilityNames=chartReadyDemandData?.[0]?.facilities || [];
  const forecastUnavailable=['vehicle_demand','facility_demand']
    .filter(category => demandCategory==='all' || (demandCategory==='vehicle')===(category==='vehicle_demand'))
    .filter(category => demandMetadata[category+'_projection_available']===false)
    .map(category => `${category==='vehicle_demand'?'Vehicles':selectedFacility || 'Facilities'}: ${demandMetadata[category+'_reason'] || 'Forecast unavailable.'}`);

  const [routingView, setRoutingView] = useState('bar');
  const [frequencySort, setFrequencySort] = useState('desc');
  const [routingSort, setRoutingSort] = useState('desc');
  const [vehicleSort, setVehicleSort] = useState('desc');

  useEffect(() => {
    setBottleneckSort?.('asc');
  }, [setBottleneckSort]);

  useEffect(() => {
    localStorage.setItem(layoutKey, JSON.stringify(layout));
  }, [layout, layoutKey]);

  const processBottlenecks = useMemo(() => (routePerf?.document_routes || [])
    .map(route => ({ office_name: route.route_name, dwell_time_hours: Number(route.avg_completion_hours || 0) }))
    .filter(item => item.office_name.toLowerCase().includes((bottleneckSearch || '').toLowerCase()))
    .sort((a, b) => bottleneckSort === 'desc' ? b.dwell_time_hours - a.dwell_time_hours : a.dwell_time_hours - b.dwell_time_hours)
    .slice(0, 5), [routePerf, bottleneckSearch, bottleneckSort]);

  const bottleneckRows = bottleneckMode === 'office' ? processedBottleneckData : processBottlenecks;
  const trafficRows = (administrativeInsights?.peak_traffic || []).slice(-trafficRange);
  const rawFrequencyRows = frequencyMode === 'documents'
    ? (administrativeInsights?.frequent_documents || [])
    : (administrativeInsights?.utilized_assets || []);
  const frequencyValueKey = frequencyMode === 'documents' ? 'request_count' : 'usage_count';
  const frequencyRows = sortMetricRows(rawFrequencyRows, frequencyValueKey, frequencySort).slice(0, 8);
  const routes = sortMetricRows(routePerf?.document_routes || [], 'avg_completion_hours', routingSort);
  const vehicles = sortMetricRows(routePerf?.vehicle_scheduling || [], 'avg_turnaround_hours', vehicleSort);
  const isDbHealthy = systemHealth?.database_connection === 'HEALTHY';

  const moveCard = targetId => {
    if (!editMode || !draggedId || draggedId === targetId) return;
    setLayout(current => {
      const next = [...current];
      const from = next.findIndex(item => item.id === draggedId);
      const to = next.findIndex(item => item.id === targetId);
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next;
    });
    setDraggedId(null);
  };

  const cycleCardSize = id => setLayout(current => current.map(item => (
    item.id === id ? { ...item, size: item.size === 3 ? 1 : item.size + 1 } : item
  )));

  const resetLayout = () => setLayout(defaultLayout.map(item => ({ ...item })));

  const trafficData = {
    labels: trafficRows.map(item => item.month),
    datasets: [{
      label: 'Document requests',
      data: trafficRows.map(item => Number(item.request_count || 0)),
      borderColor: '#2563eb', backgroundColor: trafficChart === 'line' ? 'rgba(37, 99, 235, .12)' : '#2563eb',
      fill: trafficChart === 'line', tension: 0.32, borderRadius: 5
    }]
  };

  const trafficOptions = {
    ...baseChartOptions,
    plugins: { ...baseChartOptions.plugins, legend: { display: false } },
    scales: { x: { grid: { display: false }, ticks: { font: { size: 10 } } }, y: { beginAtZero: true, grid: { color: 'rgba(150,150,150,0.1)' }, ticks: { precision: 0 } } }
  };

  const demandSummary = summarizeDemandForecast(demandRows.filter(row => row.type !== 'forecast' || row.vehicle_demand != null || row.facility_demand != null));
  const potentialPeakDays = simulation ? rankPotentialPeakDays(sourceRows || [], demandRows, demandCategory) : [];
  const effectivePeriod = forecastPeriod;
  const forecastData = buildForecastChartData(effectivePeriod === 'weekly' ? weeklyDemandChart(demandRows) : demandRows, forecastChart === 'line');
  const formatExpected = value => Number(value || 0).toFixed(1);

  const contents = {
    bottleneck: card => (
      <DashboardCard key={card.id} card={card} editMode={editMode} onResize={cycleCardSize} onDragStart={setDraggedId} onDrop={moveCard}
        title="Processing Delay Analysis"
        subtitle={bottleneckMode === 'office' ? 'Average processing time for completed documents at each office.' : 'End-to-end completion time by document process.'}
        icon={<BarChart2 className="text-red-700 dark:text-red-400" size={18} />} accent="border-t-red-700">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div className="inline-flex rounded-lg bg-gray-100 dark:bg-gray-800 p-1">
            {[['office', 'By office'], ['process', 'By process']].map(([value, label]) => (
              <button key={value} type="button" onClick={() => setBottleneckMode(value)} className={`rounded-md px-3 py-1.5 text-xs font-bold ${bottleneckMode === value ? 'bg-white dark:bg-[#2b1317] text-red-800 dark:text-red-400 shadow-sm' : 'text-gray-500 dark:text-gray-400'}`}>{label}</button>
            ))}
          </div>
          <ChartSwitch value={bottleneckChart} onChange={setBottleneckChart} options={[{ value: 'bar', label: 'Bar' }, { value: 'pie', label: 'Pie' }]} />
        </div>
        <div className="mb-4 flex flex-wrap gap-2">
          <label className="relative min-w-44 flex-1">
            <Search className="absolute left-2.5 top-2.5 text-gray-400" size={14} />
            <input value={bottleneckSearch} onChange={event => setBottleneckSearch(event.target.value)} placeholder={`Search ${bottleneckMode}...`} className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-[#1c1113] py-2 pl-8 pr-3 text-xs text-gray-900 dark:text-white outline-none focus:border-red-400" />
          </label>
          <select value={bottleneckSort} onChange={event => setBottleneckSort(event.target.value)} className="rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-[#1c1113] px-3 py-2 text-xs font-bold text-gray-700 dark:text-gray-300">
            <option value="asc">Shortest Time</option>
            <option value="desc">Longest Time</option>
          </select>
        </div>
        <div className="h-56">{bottleneckRows.length ? <RankedChart rows={bottleneckRows} labelKey="office_name" valueKey="dwell_time_hours" chartType={bottleneckChart} datasetLabel={bottleneckMode === 'office' ? 'Average processing time (hours)' : 'Average completion time (hours)'} unit="h" /> : <EmptyState message={`No ${bottleneckMode} data matches the current search.`} />}</div>
      </DashboardCard>
    ),
    traffic: card => (
      <DashboardCard key={card.id} card={card} editMode={editMode} onResize={cycleCardSize} onDragStart={setDraggedId} onDrop={moveCard}
        title="Peak Traffic Periods" subtitle="Document request volume across academic months."
        icon={<Activity className="text-blue-600 dark:text-blue-400" size={18} />} accent="border-t-blue-500">
        <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-end">
          <select value={trafficRange} onChange={event => setTrafficRange(Number(event.target.value))} className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-[#1c1113] px-3 py-2 text-xs font-bold text-gray-700 dark:text-gray-300 sm:w-auto"><option value={6}>6 months</option><option value={12}>12 months</option><option value={24}>24 months</option></select>
          <ChartSwitch value={trafficChart} onChange={setTrafficChart} options={[{ value: 'line', label: 'Line' }, { value: 'bar', label: 'Bar' }]} />
        </div>
        <div className="h-64">{trafficRows.length ? (trafficChart === 'line' ? <Line data={trafficData} options={trafficOptions} /> : <Bar data={trafficData} options={trafficOptions} />) : <EmptyState message="No document traffic data available." />}</div>
      </DashboardCard>
    ),
    frequency: card => (
      <DashboardCard key={card.id} card={card} editMode={editMode} onResize={cycleCardSize} onDragStart={setDraggedId} onDrop={moveCard}
        title={analyticsScope === 'ict' ? 'Frequently Requested Documents' : 'Most Utilized Resources'} subtitle={analyticsScope === 'ict' ? 'Most transacted document processes.' : 'Most utilized school resources.'}
        icon={<Package className="text-amber-600 dark:text-amber-400" size={18} />} accent="border-t-amber-500">
        <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
          <ChartSwitch value={frequencyChart} onChange={setFrequencyChart} options={[{ value: 'bar', label: 'Bar' }, { value: 'doughnut', label: 'Doughnut' }]} />
        </div>
        <div className="mb-3 flex justify-stretch sm:justify-end"><SortSelect value={frequencySort} onChange={setFrequencySort} highestLabel="Most requested" lowestLabel="Least requested" /></div>
        <div className="h-64">{frequencyRows.length ? <RankedChart rows={frequencyRows} labelKey="name" valueKey={frequencyValueKey} chartType={frequencyChart} datasetLabel={frequencyMode === 'documents' ? 'Requests' : 'Recorded uses'} /> : <EmptyState message={`No ${frequencyMode} usage data available.`} />}</div>
      </DashboardCard>
    ),
    forecast: card => (
      <Fragment key={card.id}>
        <DashboardCard card={card} editMode={editMode} onResize={cycleCardSize} onDragStart={setDraggedId} onDrop={moveCard}
          title="Demand Planning: Vehicles & Facilities" subtitle="Demand by scheduled date. Synthetic dates are labeled on the chart."
          icon={<Activity className="text-emerald-600 dark:text-emerald-400" size={18} />} accent="border-t-emerald-500"
          headerAction={verifiedCoverage && (
            <details className="relative">
              <summary aria-label="About the demand data" title="About the demand data"
                className="flex h-9 w-9 cursor-pointer list-none items-center justify-center rounded-lg border border-gray-200 text-gray-600 focus-visible:outline-2 focus-visible:outline-red-700 dark:border-gray-700 dark:text-gray-300 [&::-webkit-details-marker]:hidden">
                <Info size={17} aria-hidden="true" />
              </summary>
              <div className="absolute right-0 z-10 mt-2 w-64 space-y-2 rounded-lg border border-gray-200 bg-white p-3 text-xs leading-relaxed text-gray-700 shadow-lg dark:border-gray-700 dark:bg-[#1c1113] dark:text-gray-200">
                <p className="font-bold">Data used in Demand Planning</p>
                <p>Verified GSO requests cover {verifiedCoverage.history_start} through {verifiedCoverage.coverage_end}.</p>
                <p>Synthetic counts fill 2024 and the period after verified coverage using patterns from the recorded requests. The 30-day scenario uses observed weekday averages.</p>
                <p>In Weekly totals, the solid history line and dashed projection are separate. The projection starts on the next date after the displayed history. The break keeps a partial historical week from looking comparable to a full projected week.</p>
                {projectionStart && <p className="font-semibold">Projection starts {projectionStart}.</p>}
              </div>
            </details>
          )}>
          <div className="mb-4 rounded-xl border border-red-200 bg-red-50/50 p-4 dark:border-red-900 dark:bg-red-950/20">
            <p className="mb-2 text-sm font-bold text-gray-900 dark:text-white">Show demand for</p>
            <div className="flex flex-wrap gap-2" role="group" aria-label="Demand category">
              {[['all','All'],['vehicle','Vehicles'],['facility','Facilities']].map(([value,label]) => <button key={value} type="button" aria-pressed={demandCategory===value}
                onClick={() => {setDemandCategory(value);if(value!=='facility')setSelectedFacility('');}}
                className={`rounded-lg px-5 py-2.5 text-sm font-bold ${demandCategory===value?'bg-red-800 text-white':'border border-gray-300 bg-white text-gray-700 dark:bg-gray-900 dark:text-gray-200'}`}>{label}</button>)}
            </div>
            {demandCategory==='facility' && <label className="mt-3 block text-sm font-semibold text-gray-800 dark:text-gray-200">Facility
              <select aria-label="Facility demand" value={selectedFacility} onChange={event=>setSelectedFacility(event.target.value)} className="mt-1 block w-full rounded-lg border border-gray-300 bg-white p-2.5 dark:bg-gray-900 sm:max-w-md">
                <option value="">All facilities</option>{facilityNames.map(name=><option key={name} value={name}>{name}</option>)}
              </select>
            </label>}
            {forecastUnavailable.map(message=><p key={message} role="status" className="mt-2 text-sm text-amber-800 dark:text-amber-300">{message}</p>)}
          </div>
          <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-end">
            <select value={demandTimeFilter} onChange={event => setDemandTimeFilter(Number(event.target.value))} className="w-full rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-[#1c1113] px-3 py-2 text-xs font-bold text-gray-700 dark:text-gray-300 sm:w-auto"><option value={2}>2 months</option><option value={3}>3 months</option><option value={6}>6 months</option><option value={9}>9 months</option><option value={12}>12 months</option><option value={18}>18 months</option>{simulation && <option value={36}>Full simulation range</option>}</select>
            <ChartSwitch value={forecastPeriod} onChange={setForecastPeriod} options={[{ value: 'daily', label: 'Daily' }, { value: 'weekly', label: 'Weekly totals' }]} />
            <ChartSwitch value={forecastChart} onChange={setForecastChart} options={[{ value: 'line', label: 'Line' }, { value: 'bar', label: 'Bar' }]} />
          </div>
          <div className="h-64">{facilityLoading ? <EmptyState message="Loading facility history…" /> : facilityError ? <EmptyState message={facilityError} /> : demandRows.length ? (forecastChart === 'line' ? <Line data={{...forecastData,datasets:forecastData.datasets.filter(dataset=>dataset.data.some(value=>value!=null))}} options={forecastChartOptions} /> : <Bar data={{...forecastData,datasets:forecastData.datasets.filter(dataset=>dataset.data.some(value=>value!=null))}} options={forecastChartOptions} />) : <EmptyState message="No booking history is available for demand planning." />}</div>
          <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">{forecastPeriod === 'weekly' ? 'Historical weeks start on Monday. Forecast weeks start on the first projected date. Partial weeks are labeled.' : 'Expected booking counts may be fractional; they are forecasts, not confirmed bookings.'}</p>
          {(chartReadyDemandData || []).some(row => row.synthetic_history) && <p className="mt-2 text-xs text-amber-700 dark:text-amber-400">Based on synthetic history; real-world accuracy has not been established.</p>}
        </DashboardCard>
        {!demandSummary && demandRows.some(row => row.type === 'historical') && (
          <section className="xl:col-span-3 rounded-2xl border border-emerald-200 bg-emerald-50/40 p-4 dark:border-emerald-900 dark:bg-emerald-900/10 sm:p-6">
            <h3 className="flex items-center gap-2 text-sm font-bold text-gray-900 dark:text-white">
              <Lightbulb className="text-emerald-600" size={18} /> Demand Planning Recommendations
            </h3>
            {forecastUnavailable.map(message => (
              <p key={message} className="mt-2 text-sm text-gray-700 dark:text-gray-300">{message}</p>
            ))}
            <p className="mt-2 text-sm text-gray-700 dark:text-gray-300">
              Use the recorded counts to review past demand. Check the current booking calendar before assigning rooms or vehicles.
            </p>
            <div className="mt-4 border-t border-emerald-100 pt-4 dark:border-emerald-900">
              <h4 className="text-sm font-bold text-gray-900 dark:text-white">Potential peak-demand days</h4>
              <p className="mt-2 text-sm">There is not enough booking history to identify potential peak-demand days for this selection.</p>
            </div>
          </section>
        )}
        {demandSummary && (
          <section className="xl:col-span-3 rounded-2xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50/40 dark:bg-emerald-900/10 p-4 shadow-sm sm:p-6">
            <div className="flex flex-col gap-2 border-b border-emerald-100 dark:border-emerald-900/50 pb-4 sm:flex-row sm:items-start sm:justify-between">
              <div>
                <h3 className="flex items-center gap-2 text-sm font-bold text-gray-900 dark:text-white"><Lightbulb className="text-emerald-600 dark:text-emerald-400" size={18} /> {simulation ? '30-Day Simulated Scenario' : '30-Day Forecast Interpretation'}</h3>
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">Expected request totals across the next 30 days.</p>
              </div>
              <span className="w-fit rounded-full border border-emerald-200 dark:border-emerald-800 bg-white dark:bg-[#180e10] px-3 py-1 text-[10px] font-bold uppercase tracking-wide text-emerald-800 dark:text-emerald-400">{demandSummary.forecastBasis}</span>
            </div>
            {demandSummary.historyGapWarning && <p className="mt-3 text-sm text-amber-800 dark:text-amber-300">No requests have been recorded for {demandSummary.daysSinceLastRequest} days. Check that booking history is current before using this forecast for planning.</p>}
            <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {demandSummary.vehicleTotal != null && <div className="rounded-xl border border-blue-100 dark:border-blue-900 bg-white dark:bg-[#1c1113] p-4"><p className="text-[10px] font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">Van demand</p><p className="mt-1 text-2xl font-black text-blue-700 dark:text-blue-400">{formatExpected(demandSummary.vehicleTotal)}</p><p className="mt-1 text-xs text-gray-500 dark:text-gray-400">requests expected · {formatExpected(demandSummary.vehicleDailyAverage)} daily</p></div>}
              {demandSummary.facilityTotal != null && <div className="rounded-xl border border-emerald-100 dark:border-emerald-900 bg-white dark:bg-[#1c1113] p-4"><p className="text-[10px] font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">Facility demand</p><p className="mt-1 text-2xl font-black text-emerald-700 dark:text-emerald-400">{formatExpected(demandSummary.facilityTotal)}</p><p className="mt-1 text-xs text-gray-500 dark:text-gray-400">requests expected · {formatExpected(demandSummary.facilityDailyAverage)} daily</p></div>}
              <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-[#1c1113] p-4"><p className="text-[10px] font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">Busiest weekday</p><p className="mt-1 text-lg font-black text-gray-900 dark:text-white">{demandSummary.busiestWeekday}</p><p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{formatExpected(demandSummary.busiestWeekdayAverage)} combined requests expected</p></div>
              <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-[#1c1113] p-4"><p className="text-[10px] font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">Daily pattern</p><p className="mt-1 text-lg font-black text-gray-900 dark:text-white">{formatExpected(demandSummary.weekdayDailyAverage)} weekdays</p><p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{formatExpected(demandSummary.weekendDailyAverage)} combined requests on weekends</p></div>
            </div>
            <p className="mt-4 text-sm leading-relaxed text-gray-700 dark:text-gray-300">These estimates cover the selected demand category over {demandSummary.days} days. Historical requests can involve several facilities; the all-facility total counts each request once.</p>
            <div className="mt-4 border-t border-emerald-100 pt-4 dark:border-emerald-900">
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-sm font-bold text-gray-900 dark:text-white">Potential peak-demand days</h4>
                {simulation && (
                  <details className="relative">
                    <summary aria-label="How potential peak-demand days are selected" title="How potential peak-demand days are selected"
                      className="flex h-8 w-8 cursor-pointer list-none items-center justify-center rounded-lg border border-emerald-200 text-gray-600 focus-visible:outline-2 focus-visible:outline-emerald-700 dark:border-emerald-800 dark:text-gray-300 [&::-webkit-details-marker]:hidden">
                      <Info size={16} aria-hidden="true" />
                    </summary>
                    <div className="absolute right-0 z-10 mt-2 w-64 space-y-2 rounded-lg border border-gray-200 bg-white p-3 text-xs leading-relaxed text-gray-700 shadow-lg dark:border-gray-700 dark:bg-[#1c1113] dark:text-gray-200">
                      <p>The table ranks upcoming scenario dates by how often the same weekday had more than one recorded request for the selected demand. Expected requests break ties.</p>
                      <p>The weekday counts come from verified GSO records. They describe past patterns and do not measure the probability of a peak on a specific future date.</p>
                    </div>
                  </details>
                )}
              </div>
              {simulation ? <>
                <p className="mt-1 text-xs text-gray-600 dark:text-gray-400">Up to three scenario dates whose weekdays most often had high demand in verified records.</p>
                {potentialPeakDays.length > 0 ? (
                  <div className="mt-3 overflow-hidden rounded-lg border border-emerald-100 bg-white dark:border-emerald-900 dark:bg-[#1c1113]">
                    <table className="w-full text-sm">
                      <thead className="bg-emerald-50 text-xs text-gray-700 dark:bg-emerald-950/40 dark:text-gray-200">
                        <tr><th scope="col" className="px-4 py-2 text-left">Date</th><th scope="col" className="px-4 py-2 text-right">Expected requests</th></tr>
                      </thead>
                      <tbody className="divide-y divide-emerald-100 text-gray-900 dark:divide-emerald-900 dark:text-gray-100">
                        {potentialPeakDays.map(row => (
                          <tr key={row.date}>
                            <td className="px-4 py-2"><time dateTime={row.date}>{new Intl.DateTimeFormat('en-PH', {
                              weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC'
                            }).format(new Date(row.date))}</time></td>
                            <td className="px-4 py-2 text-right font-semibold tabular-nums">{formatExpected(row.total)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : <p className="mt-2 text-sm">No dates met the historical screening rule for this selection.</p>}
              </> : !demandSummary.peakWarningAvailable ? <p className="mt-2 text-sm">Insufficient history to evaluate peak warnings.</p> : !demandSummary.peakWarnings.length ? <p className="mt-2 text-sm">No dates crossed the warning threshold. This does not rule out unexpected peaks.</p> : (
                <div className="mt-3 max-h-60 overflow-auto">
                  <table className="w-full text-left text-xs"><thead><tr><th className="p-2">Date</th><th className="p-2">Demand</th><th className="p-2">Peak definition</th><th className="p-2">Estimated chance</th></tr></thead><tbody>
                    {demandSummary.peakWarnings.map(warning => <tr key={`${warning.date}-${warning.category}`} className="border-t border-emerald-100 dark:border-emerald-900"><td className="p-2">{warning.date}</td><td className="p-2">{warning.category}</td><td className="p-2">More than {warning.countThreshold} requests</td><td className="p-2">{Math.round(warning.probability * 100)}%</td></tr>)}
                  </tbody></table>
                </div>
              )}
            </div>
          </section>
        )}
      </Fragment>
    ),
    routing: card => (
      <DashboardCard key={card.id} card={card} editMode={editMode} onResize={cycleCardSize} onDragStart={setDraggedId} onDrop={moveCard}
        title="Document Routing Efficiency" subtitle="End-to-end turnaround, active processing, and route complexity by process."
        icon={<Zap className="text-violet-600 dark:text-violet-400" size={18} />} accent="border-t-violet-500">
        <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-end">
          <SortSelect value={routingSort} onChange={setRoutingSort} highestLabel="Longest first" lowestLabel="Shortest first" />
          <ChartSwitch value={routingView} onChange={setRoutingView} options={[{ value: 'bar', label: 'Bar' }, { value: 'table', label: 'Table' }]} />
        </div>
        <div className="h-64 overflow-auto">
          {!routes.length ? <EmptyState message="No completed document routes available." /> : routingView === 'bar' ? <RankedChart rows={routes.slice(0, 8)} labelKey="route_name" valueKey="avg_completion_hours" chartType="bar" datasetLabel="End-to-end hours" unit="h" /> : (
            <table className="w-full text-left text-xs"><thead className="sticky top-0 bg-gray-50 dark:bg-[#1c1113] text-[10px] uppercase text-gray-500 dark:text-gray-400"><tr><th className="p-2">Process</th><th className="p-2 text-right">Total</th><th className="p-2 text-right">Active</th><th className="p-2 text-right">Stops</th></tr></thead><tbody>{routes.map(route => <tr key={route.route_name} className="border-t border-gray-100 dark:border-gray-800"><td className="p-2 font-semibold text-gray-800 dark:text-gray-200">{route.route_name}</td><td className="p-2 text-right">{route.avg_completion_hours}h</td><td className="p-2 text-right">{route.avg_active_processing_hours}h</td><td className="p-2 text-right">{route.avg_stops}</td></tr>)}</tbody></table>
          )}
        </div>
      </DashboardCard>
    ),
    vehicles: card => (
      <DashboardCard key={card.id} card={card} editMode={editMode} onResize={cycleCardSize} onDragStart={setDraggedId} onDrop={moveCard}
        title="Van Turnaround" subtitle="Trip volume and average vehicle turnaround."
        icon={<Truck className="text-cyan-700 dark:text-cyan-400" size={18} />} accent="border-t-cyan-600">
        <div className="mb-3 flex justify-stretch sm:justify-end"><SortSelect value={vehicleSort} onChange={setVehicleSort} highestLabel="Longest first" lowestLabel="Shortest first" /></div>
        <div className="h-64 space-y-2 overflow-auto pr-1">{vehicles.length ? vehicles.map(item => <div key={item.asset_name} className="flex items-center justify-between gap-3 rounded-xl border border-gray-100 dark:border-gray-800 bg-gray-50 dark:bg-[#1c1113] p-3"><div className="min-w-0"><p className="truncate text-xs font-bold text-gray-900 dark:text-white">{item.asset_name}</p><p className="mt-1 text-[10px] uppercase text-gray-500 dark:text-gray-400">{item.total_trips} trips</p></div><span className="shrink-0 rounded-lg bg-white dark:bg-[#180e10] px-2.5 py-1 text-xs font-black text-cyan-800 dark:text-cyan-400 shadow-sm">{item.avg_turnaround_hours}h</span></div>) : <EmptyState message="No completed van trips available." />}</div>
      </DashboardCard>
    )
  };

  return (
    <div className={`${analyticsScope === 'ict' ? 'max-w-none' : 'mx-auto max-w-8xl'} w-full space-y-6 text-left`}>
      <div className="flex flex-col justify-between gap-4 rounded-2xl border border-gray-200 dark:border-[#42292f] bg-white dark:bg-[#180e10] p-4 shadow-sm sm:p-6 lg:flex-row lg:items-center">
        <p className="text-sm text-gray-500 dark:text-gray-400">{analyticsScope === 'ict' ? 'Document flow, service traffic, and route performance across offices.' : 'Resource utilization, booking demand, and van turnaround.'}</p>
        <div className="flex w-full flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center lg:w-auto lg:justify-end">
          <div className="flex w-full flex-col gap-1 rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-[#1c1113] p-1.5 sm:w-auto sm:flex-row sm:items-center"><input type="date" value={auditStartDate} onChange={event => setAuditStartDate(event.target.value)} className="min-w-0 bg-transparent px-1 py-1 text-xs font-medium text-gray-900 dark:text-white outline-none" /><span className="hidden text-xs text-gray-400 sm:inline">–</span><input type="date" value={auditEndDate} onChange={event => setAuditEndDate(event.target.value)} className="min-w-0 bg-transparent px-1 py-1 text-xs font-medium text-gray-900 dark:text-white outline-none" /></div>
          <button type="button" onClick={() => setEditMode(value => !value)} className={`flex items-center gap-2 rounded-lg border px-3 py-2.5 text-xs font-bold ${editMode ? 'border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-900/20 text-red-800 dark:text-red-300' : 'border-gray-200 dark:border-gray-700 bg-white dark:bg-[#1c1113] text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-[#2b1317]'}`}>{editMode ? <Check size={15} /> : <Settings size={15} />}{editMode ? 'Done' : 'Customize layout'}</button>
          {editMode && <button type="button" onClick={resetLayout} className="flex items-center gap-1.5 rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-2.5 text-xs font-bold text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-[#2b1317]"><RotateCcw size={14} /> Reset</button>}
          <button type="button" onClick={handleGenerateAuditReport} className="flex items-center gap-2 rounded-lg bg-red-700 dark:bg-red-800 px-4 py-2.5 text-xs font-bold text-white shadow-sm hover:bg-red-800 dark:hover:bg-red-700"><Download size={15} /> Generate report</button>
        </div>
      </div>

      {editMode && <div className="rounded-xl border border-blue-100 dark:border-blue-900 bg-blue-50 dark:bg-blue-900/20 px-4 py-3 text-xs font-medium text-blue-900 dark:text-blue-300">Drag cards to reorder them. Use the resize button on each card to cycle through one-, two-, and three-column widths. Your layout is saved on this device.</div>}

      {isAnalyticsLoading ? <div className="flex h-96 items-center justify-center text-sm font-bold text-gray-500 dark:text-gray-400">Loading analytics…</div> : <>
        {analyticsScope === 'ict' && <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <div className={`flex items-center justify-between rounded-2xl border border-t-4 bg-white dark:bg-[#180e10] p-5 shadow-sm ${isDbHealthy ? 'border-t-emerald-500' : 'border-t-red-600'}`}><div><p className="text-[10px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400">Database connection</p><p className={`mt-2 text-sm font-black ${isDbHealthy ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-700 dark:text-red-400'}`}>{systemHealth?.database_connection || 'UNKNOWN'}</p></div><Database className={isDbHealthy ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'} size={24} /></div>
          <div className="flex items-center justify-between rounded-2xl border border-t-4 border-t-amber-500 bg-white dark:bg-[#180e10] p-5 shadow-sm"><div><p className="text-[10px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400">Records scanned</p><p className="mt-1 text-2xl font-black text-gray-900 dark:text-white">{systemHealth?.data_quality_audit?.audit_details?.total_records_scanned || 0}</p></div><Search className="text-amber-600 dark:text-amber-400" size={24} /></div>
        </div>}
        <div className="grid grid-cols-1 gap-4 sm:gap-6 xl:grid-cols-3">{layout.map(card => contents[card.id]?.(card))}</div>
      </>}
    </div>
  );
}
