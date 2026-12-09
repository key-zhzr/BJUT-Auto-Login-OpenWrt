'use strict';
'require baseclass';
// Generated from src/device-usage-model.ts.
const defaultUsageRetention = { minuteHours: 48, hourDays: 90, dayDays: 366, storageMb: 64 };
function usageStorageEstimate(devices, retention) {
    // Includes the minute/hour/day rows and an atomic checkpoint copy.
    return Math.ceil(Math.max(1, devices) * (retention.minuteHours * 60 + retention.hourDays * 24 + retention.dayDays) * 180 * 2);
}
function usageTooltipPosition(width, height, boxWidth, boxHeight, x, y) {
    const gap = 32, pad = 8, clamp = (value, maximum) => Math.max(pad, Math.min(Math.max(pad, maximum - pad), value));
    // Prefer a side that leaves the pointer's whole column unobstructed.
    const side = x + gap + boxWidth <= width - pad ? x + gap : x - gap - boxWidth >= pad ? x - gap - boxWidth : null;
    const left = side ?? clamp(x - boxWidth / 2, width - boxWidth);
    // Narrow plots may have no room on either side. Let the tooltip extend
    // above the plot rather than covering the sample beneath the pointer.
    const top = y + gap + boxHeight <= height - pad ? y + gap : y - gap - boxHeight >= pad ? y - gap - boxHeight : side === null ? y - gap - boxHeight : clamp(y - boxHeight / 2, height - boxHeight);
    return { left, top };
}
function requireUsageReport(report) {
    if (typeof report?.enabled !== 'boolean' || (report.scope !== 'local' && report.scope !== 'all')) {
        throw new Error('路由器未返回流量统计状态');
    }
}
function routerUsageWindows(query, compact) {
    const windows = [];
    const add = (start, end, resolution) => {
        const days = resolution === 60 ? (compact ? 3 : 1) : resolution === 3600 ? 7 : 90;
        const span = days * 86400;
        while (start <= end) {
            const boundary = (Math.floor((start + 28800) / span) + 1) * span - 28800;
            const last = Math.min(end, boundary - 1);
            windows.push({ start, end: last, resolution, monthly: false });
            start = boundary;
        }
    };
    const start = Math.max(0, Math.floor((query.start + 28800) / query.resolution) * query.resolution - 28800);
    if (query.monthly) {
        const day = usageBucket(start, 'day'), hour = usageBucket(start, 'hour');
        add(Math.max(0, usageMonthStart(start)), day - 1, 86400);
        add(Math.max(0, day), hour - 1, 3600);
        add(Math.max(0, hour), start - 1, 60);
    }
    add(start, query.end, query.resolution);
    return windows;
}
/** Load closed time windows once and refresh the recent tail as samples arrive. */
class RouterUsageReader {
    constructor() {
        this.pages = new Map();
        this.cachedPoints = 0;
        this.generation = 0;
    }
    clear() { this.generation++; this.pages.clear(); this.cachedPoints = 0; }
    remember(key, expires, rows) {
        this.cachedPoints -= this.pages.get(key)?.rows.length ?? 0;
        this.pages.delete(key);
        this.pages.set(key, { expires, rows });
        this.cachedPoints += rows.length;
        for (const [oldKey, old] of this.pages) {
            if (this.pages.size <= 48 && this.cachedPoints <= 240000)
                break;
            this.cachedPoints -= old.rows.length;
            this.pages.delete(oldKey);
        }
    }
    async read(request, query, current = () => true, progress) {
        const now = Date.now();
        const generation = this.generation;
        let stopped = false;
        const active = () => !stopped && generation === this.generation && current();
        // A short range also works on routers that ignore the optional part.
        const at = Math.floor(now / 1000);
        const summary = await request({ part: 'summary', start: at, end: at, resolution: 86400, monthly: false });
        if (!active())
            return null;
        requireUsageReport(summary);
        const hasHistory = summary.accounts.length > 0 || summary.history.length > 0
            || summary.series.length > 0 || (summary.switches?.length ?? 0) > 0;
        if (!summary.enabled && !hasHistory) {
            this.clear();
            return summary;
        }
        const paged = summary.part === 'summary';
        const compact = paged && summary.seriesEncoding === 'compact-v1';
        const part = compact ? 'compact' : paged ? 'series' : undefined;
        const load = async (window) => {
            if (!active())
                return null;
            const page = await request(part ? { ...window, part } : window);
            if (!active())
                return null;
            if (page?.state === 'split') {
                const steps = Math.floor((window.end - window.start) / window.resolution);
                if (steps < 1)
                    throw new Error('此时段的流量数据过多');
                const boundary = window.start + Math.ceil(steps / 2) * window.resolution;
                const left = await load({ ...window, end: boundary - 1 });
                if (!left)
                    return null;
                const right = await load({ ...window, start: boundary });
                return right ? left.concat(right) : null;
            }
            requireUsageReport(page);
            if (page.enabled !== summary.enabled || page.scope !== summary.scope)
                return null;
            if (compact && (page.part !== 'compact' || typeof page.timeline?.rows !== 'string'
                || page.timeline.resolution !== window.resolution || !Number.isSafeInteger(page.timeline.base)
                || !Array.isArray(page.timeline.channels)))
                throw new Error('路由器返回的流量分段不完整');
            return normalizeUsageReport(page).series.filter(row => row.resolution === window.resolution && row.at >= window.start && row.at <= window.end);
        };
        const windows = routerUsageWindows(query, compact);
        const rows = new Array(windows.length);
        const pending = [];
        for (const [index, window] of windows.entries()) {
            const key = JSON.stringify([part, summary.scope, window.start, window.end, window.resolution]);
            const cached = this.pages.get(key);
            if (cached && cached.expires > now)
                rows[index] = cached.rows;
            else
                pending.push({ index, key, window });
        }
        let completed = windows.length - pending.length, cursor = 0;
        // Periodic refreshes of a single tail segment do not flash the bar.
        const reportProgress = () => {
            if (pending.length > 1)
                progress?.({ completed, total: windows.length });
        };
        reportProgress();
        const worker = async () => {
            try {
                while (active() && cursor < pending.length) {
                    const { index, key, window } = pending[cursor++];
                    const page = await load(window);
                    if (!page) {
                        stopped = true;
                        return;
                    }
                    if (window.end < at - 180)
                        this.remember(key, now + 5 * 60000, page);
                    rows[index] = page;
                    completed++;
                    reportProgress();
                }
            }
            catch (error) {
                stopped = true;
                throw error;
            }
        };
        // Bound peak work on the router and drain in-flight pages on a range change.
        const results = await Promise.allSettled(Array.from({ length: Math.min(2, pending.length) }, worker));
        for (const result of results)
            if (result.status === 'rejected')
                throw result.reason;
        if (!active())
            return null;
        const series = [];
        for (const page of rows)
            for (const point of page)
                series.push(point);
        return { ...summary, timeline: undefined, series };
    }
}
function normalizeUsageReport(report) {
    const timeline = report.timeline;
    const series = timeline ? [...(report.series || [])] : report.series || [];
    for (const row of timeline?.buckets || []) {
        const channel = timeline?.channels[row[0]];
        if (!channel || ![5, 7].includes(row.length) || !row.every(Number.isFinite) || ![60, 3600, 86400].includes(row[1]) || row[3] < 0 || row[4] <= 0)
            continue;
        series.push({ ...channel, resolution: row[1], at: row[2], usedMb: row[3], sampledSeconds: row[4], ...(row.length === 7 ? { startedAt: row[5], endedAt: row[6] } : {}) });
    }
    if (timeline && typeof timeline.rows === 'string' && timeline.base !== undefined && timeline.resolution !== undefined) {
        const { base, resolution, channels, rows } = timeline;
        if (Number.isSafeInteger(base) && [60, 3600, 86400].includes(resolution))
            for (const line of rows.split('\n')) {
                if (!line)
                    continue;
                const point = line.split(',').map(Number);
                const [index, offset, usedMb, sampledSeconds, start, end] = point;
                const channel = channels[index];
                if (!channel || (point.length !== 4 && point.length !== 6) || !point.every(Number.isFinite)
                    || !Number.isSafeInteger(offset) || offset < 0 || usedMb < 0 || sampledSeconds <= 0)
                    continue;
                const at = base + offset;
                series.push({ ...channel, at, resolution, usedMb, sampledSeconds,
                    ...(point.length === 6 ? { startedAt: at + start, endedAt: at + end } : {}) });
            }
    }
    // Scope is enforced by the sampler/API and again here for cached data from
    // an earlier all-device session. Unclassified legacy rows are not local.
    const all = report.scope === 'all';
    return { ...report, timeline: undefined, accounts: (report.accounts || []).map(account => ({ ...account, devices: (account.devices || []).filter(device => all || device.local === true) })), history: (report.history || []).filter(row => all || row.local === true), series: !all && series.some(row => row.local !== true) ? series.filter(row => row.local === true) : series };
}
const usageScales = [
    { value: 'minute', text: '每分钟', seconds: 60, ranges: [3600, 21600, 86400, 172800] },
    { value: '5minutes', text: '每 5 分钟', seconds: 300, ranges: [21600, 86400] },
    { value: '15minutes', text: '每 15 分钟', seconds: 900, ranges: [21600, 86400] },
    { value: 'hour', text: '每小时', seconds: 3600, ranges: [86400, 604800, 2592000] },
    { value: 'day', text: '每天', seconds: 86400, ranges: [604800, 2592000, 7776000, 31536000] },
    { value: 'month', text: '每月', seconds: 0, ranges: [15552000, 31536000] },
];
const usageCalendarRanges = [
    { value: 'today', text: '今日' },
    { value: 'thisWeek', text: '本周' },
    { value: 'thisMonth', text: '本月' },
];
function usageCalendarStart(range, now) {
    if (range === 'thisMonth')
        return usageMonthStart(now);
    const today = usageBucket(now, 'day');
    if (range === 'today')
        return today;
    const weekday = new Date((today + 28800) * 1000).getUTCDay();
    return today - ((weekday + 6) % 7) * 86400;
}
function usageBucket(at, scale) {
    if (scale === 'month') {
        const date = new Date((at + 28800) * 1000);
        return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / 1000 - 28800;
    }
    const seconds = usageScales.find(item => item.value === scale).seconds;
    return Math.floor((at + 28800) / seconds) * seconds - 28800;
}
function usageRangeLabel(seconds) {
    return seconds < 86400 ? `近 ${seconds / 3600} 小时` : seconds < 15552000 ? `近 ${seconds / 86400} 天` : `近 ${seconds === 31536000 ? 12 : 6} 个月`;
}
function usageInterfaces(points, account = '') {
    const interfaces = new Map();
    for (const point of points)
        if (!account || point.account === account)
            interfaces.set(point.interfaceId, point.interfaceName);
    return [...interfaces].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}
function usageMonthStart(at) { return usageBucket(at, 'month'); }
function usageZoom(start, end, ratio, factor, lastIndex) {
    const width = Math.min(lastIndex, Math.max(1, (end - start) * factor));
    const anchor = start + (end - start) * ratio;
    const left = Math.max(0, Math.min(lastIndex - width, anchor - width * ratio));
    return [left, left + width];
}
function usageDisplayScale(scale, start, end) {
    let index = usageScales.findIndex(item => item.value === scale);
    while (usageScales[index].seconds && (end - start) / usageScales[index].seconds > 4500)
        index++;
    return usageScales[index];
}
function usageChartWindow(scale, start, end) {
    const display = usageDisplayScale(scale, start, end);
    const samplingScale = display.value === 'month' || display.value === 'day' ? 'day' : display.value === 'hour' ? 'hour' : 'minute';
    const resolution = samplingScale === 'day' ? 86400 : samplingScale === 'hour' ? 3600 : 60;
    return { display, sampleStart: Math.max(0, usageBucket(start, samplingScale)), resolution };
}
function buildUsageChart(rows, options) {
    const now = options.now ?? Date.now() / 1000;
    const requestedStart = options.start ?? now - options.range, requestedEnd = Math.min(now, options.end ?? now);
    const { display: scale, sampleStart, resolution } = usageChartWindow(options.scale, requestedStart, requestedEnd);
    const start = usageBucket(requestedStart, scale.value), end = usageBucket(requestedEnd, scale.value);
    const times = [];
    for (let at = start; at <= end && times.length < 5000;) {
        times.push(at);
        if (scale.value === 'month') {
            const date = new Date((at + 28800) * 1000);
            at = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) / 1000 - 28800;
        }
        else
            at += scale.seconds;
    }
    const index = new Map(times.map((at, i) => [at, i])), curves = new Map();
    const starts = new Map(), ends = new Map();
    const accepted = rows.filter(row => Number.isFinite(row.at) && row.at <= now && Number.isFinite(row.usedMb) && row.usedMb >= 0 && row.sampledSeconds > 0 && Number.isFinite(row.sampledSeconds) && (!options.account || row.account === options.account) && (options.presentation !== 'interfaces' || options.interfaces === null || options.interfaces.includes(row.interfaceId)));
    let samples = 0, totalMb = 0;
    for (const row of accepted) {
        if (row.resolution !== resolution || row.at < sampleStart || (row.endedAt ?? row.at) > requestedEnd)
            continue;
        const i = index.get(usageBucket(row.at, scale.value));
        if (i === undefined)
            continue;
        const id = options.presentation === 'sum' ? 'sum' : row.interfaceId;
        const curve = curves.get(id) || { id, name: options.presentation === 'sum' ? '所有接口合计' : row.interfaceName, points: Array(times.length).fill(null), totalMb: 0 };
        curve.points[i] = (curve.points[i] ?? 0) + row.usedMb;
        curve.totalMb += row.usedMb;
        const left = starts.get(id) || Array(times.length).fill(Infinity), right = ends.get(id) || Array(times.length).fill(-Infinity);
        if (Number.isFinite(row.startedAt) && Number.isFinite(row.endedAt) && row.endedAt >= row.startedAt) {
            left[i] = Math.min(left[i], row.startedAt);
            right[i] = Math.max(right[i], row.endedAt);
        }
        starts.set(id, left);
        ends.set(id, right);
        curves.set(id, curve);
        totalMb += row.usedMb;
        samples++;
    }
    const ordered = [...curves.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    for (const curve of ordered) {
        let previous = -1, sum = 0, month = -1;
        curve.joinPrevious = curve.points.map((point, i) => {
            if (point === null)
                return false;
            const join = previous >= 0 && (i === previous + 1 || (resolution === 60 && starts.get(curve.id)[i] <= ends.get(curve.id)[previous] + 1));
            previous = i;
            return join;
        });
        if (options.mode === 'delta')
            continue;
        curve.points = curve.points.map((point, i) => {
            if (point === null)
                return null;
            const currentMonth = usageMonthStart(times[i]);
            if (options.mode === 'monthly' && month !== currentMonth) {
                month = currentMonth;
                sum = 0;
                const stop = Math.max(times[i], sampleStart), day = usageBucket(stop, 'day'), hour = usageBucket(stop, 'hour');
                for (const row of accepted) {
                    if ((options.presentation === 'interfaces' && row.interfaceId !== curve.id) || row.at < month || row.at >= stop)
                        continue;
                    if ((row.resolution === 86400 && row.at < day) || (row.resolution === 3600 && row.at >= day && row.at < hour) || (row.resolution === 60 && row.at >= hour))
                        sum += row.usedMb;
                }
            }
            sum += point;
            return sum;
        });
    }
    return { times, curves: ordered, samples, totalMb, scale: scale.value };
}
function usageChartCsv(chart, mode) {
    const rows = [['时间（北京时间）', '接口', mode === 'delta' ? '采样新增下载量（MB）' : mode === 'monthly' ? '当月累计下载量（MB）' : '所选范围累计下载量（MB）']];
    chart.times.forEach((at, i) => chart.curves.forEach(curve => {
        if (curve.points[i] !== null)
            rows.push([new Date((at + 28800) * 1000).toISOString().slice(0, 19).replace('T', ' '), curve.name, curve.points[i].toFixed(3)]);
    }));
    return '\uFEFF' + rows.map(row => row.map(value => { const raw = String(value); return `"${(/^[=+\-@]/.test(raw.trimStart()) ? "'" + raw : raw).replaceAll('"', '""')}"`; }).join(',')).join('\r\n');
}
function usageIdentity(source, account, device) {
    return JSON.stringify([source, account, device.mac.replace(/[:-]/g, '').toLowerCase(), device.ip, device.loginAt]);
}
function usageDelta(previous, at, value) {
    if (!/^\d+(\.\d+)?$/.test(value))
        return null;
    const used = Number(value);
    return Number.isFinite(used) && previous && at > previous.at && at - previous.at <= 180 && used >= previous.used ? used - previous.used : null;
}
function flowLabel(value) { return value >= 1024 ? `${(value / 1024).toFixed(2)} GB` : `${value.toFixed(2)} MB`; }
function flowMb(value) {
    const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*(MB|GB|TB)?$/i);
    if (!match)
        return null;
    return Number(match[1]) * ({ MB: 1, GB: 1024, TB: 1048576 }[match[2]?.toUpperCase() || 'MB'] || 1);
}
function forecastUsage(rows, remaining, now = new Date()) {
    const available = flowMb(remaining);
    if (available === null)
        return null;
    const businessNow = new Date(now.getTime() + 8 * 3600000), today = businessNow.toISOString().slice(0, 10);
    const recent = rows.filter(row => row.day >= new Date(businessNow.getTime() - 7 * 86400000).toISOString().slice(0, 10) && row.day <= today && Number.isFinite(row.usedMb) && row.usedMb >= 0 && Number.isFinite(row.sampledSeconds) && row.sampledSeconds > 0);
    const seconds = recent.reduce((sum, row) => sum + row.sampledSeconds, 0), total = recent.reduce((sum, row) => sum + row.usedMb, 0);
    if (new Set(recent.map(row => row.day)).size < 2 || seconds < 3600 || seconds <= 0)
        return null;
    const end = Date.UTC(businessNow.getUTCFullYear(), businessNow.getUTCMonth() + 1, 1) - 8 * 3600000, daysLeft = Math.max(0, (end - now.getTime()) / 86400000);
    // Multiple devices run concurrently: average over the longest sampled
    // device duration each day, rather than dividing by summed device time.
    const days = new Map();
    for (const row of recent) {
        const devices = days.get(row.day) || new Map();
        devices.set(row.device, (devices.get(row.device) || 0) + row.sampledSeconds);
        days.set(row.day, devices);
    }
    const observed = Array.from(days.values()).reduce((sum, devices) => sum + Math.max(...devices.values()), 0);
    const projectedMb = total / observed * daysLeft * 86400;
    return { projectedMb, daysLeft, shortfallMb: Math.max(0, projectedMb - available) };
}
function usageCsv(rows) {
    const cell = (value) => { const raw = String(value); return `"${(/^[=+\-@]/.test(raw.trimStart()) ? "'" + raw : raw).replaceAll('"', '""')}"`; };
    return '\uFEFF' + [['日期', '账号', '设备', '采样新增流量（MB）', '连续采样秒数'], ...rows.map(row => [row.day, row.account, row.label, row.usedMb.toFixed(3), row.sampledSeconds])].map(row => row.map(cell).join(',')).join('\r\n');
}
const usageColors = ['#1584e8', '#ef7c25', '#0b9d8a', '#a16add', '#db5376', '#7a9430', '#18a5bf', '#a07554'];
const usagePlotLeft = 68, usagePlotRight = 18;
function usageRangeChoices(scale) {
    return [
        ...usageCalendarRanges,
        ...scale.ranges.map(seconds => ({ value: String(seconds), text: usageRangeLabel(seconds) })),
        { value: 'custom', text: '自选时间' },
    ];
}
function usageElement(tag, className = '', text = '') {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
}
function usageNativeSelect(label, options, change) {
    const element = usageElement('select');
    element.setAttribute('aria-label', label);
    const control = { element, get value() { return element.value; }, set value(value) { element.value = value; }, setOptions(choices) {
            const value = element.value;
            element.replaceChildren(...choices.map(choice => { const option = usageElement('option', '', choice.text); option.value = choice.value; return option; }));
            element.value = choices.some(choice => choice.value === value) ? value : choices[0]?.value || '';
        } };
    control.setOptions(options);
    element.onchange = () => change(element.value);
    return control;
}
function sameUsagePoint(a, b) {
    return a === b || (a.at === b.at && a.resolution === b.resolution && a.account === b.account && a.device === b.device
        && a.interfaceId === b.interfaceId && a.interfaceName === b.interfaceName && a.local === b.local
        && a.usedMb === b.usedMb && a.sampledSeconds === b.sampledSeconds
        && a.startedAt === b.startedAt && a.endedAt === b.endedAt);
}
/** Shared DOM renderer: the App supplies its existing menus/motion; LuCI supplies its own controls. */
class UsageChart {
    constructor(root, environment) {
        this.root = root;
        this.environment = environment;
        this.data = { enabled: false, scope: 'local', accounts: [], history: [], series: [] };
        this.options = { scale: 'minute', range: 21600, mode: 'monthly', presentation: 'sum', interfaces: null, account: '' };
        this.title = usageElement('h3', '', '流量趋势');
        this.status = usageElement('p', 'traffic-note');
        this.loading = usageElement('div', 'traffic-loading');
        this.loadingText = usageElement('p', 'traffic-note');
        this.loadingFill = usageElement('div', 'traffic-loading-fill');
        this.enabled = usageElement('button', 'btn btn-secondary btn-sm', '开启统计');
        this.content = usageElement('div', 'traffic-content');
        this.scopeLocal = usageElement('button', 'btn btn-secondary btn-sm', '仅本机设备');
        this.scopeAll = usageElement('button', 'btn btn-secondary btn-sm', '全部在线设备');
        this.interfaceChoices = usageElement('div', 'traffic-interfaces');
        this.legend = usageElement('div', 'traffic-legend');
        this.plot = usageElement('div', 'traffic-plot');
        this.tooltip = usageElement('div', 'traffic-tooltip');
        this.summary = usageElement('p', 'traffic-note');
        this.devices = usageElement('div', 'traffic-device-list');
        this.canvas = null;
        this.cursor = null;
        this.chart = buildUsageChart([], this.options);
        this.width = 1000;
        this.hover = -1;
        this.busy = false;
        this.viewScope = 'local';
        this.dates = usageElement('div', 'traffic-dates');
        this.startInput = usageElement('input');
        this.endInput = usageElement('input');
        this.zoom = null;
        this.wheelFrame = 0;
        this.accountStamp = '';
        this.interfacesStamp = '';
        this.stamp = '';
        root.classList.add('traffic-chart');
        this.title.textContent = environment.title || '流量趋势';
        this.scopeLocal.textContent = environment.localLabel || '仅本机设备';
        const header = usageElement('div', 'traffic-heading'), intro = usageElement('div');
        intro.append(this.title, this.status);
        const loadingBody = usageElement('div', 'traffic-loading-body'), track = usageElement('div', 'traffic-loading-track');
        track.append(this.loadingFill);
        loadingBody.append(this.loadingText, track);
        this.loading.append(loadingBody);
        this.loading.setAttribute('role', 'progressbar');
        this.loading.setAttribute('aria-label', '正在加载流量历史');
        this.loading.setAttribute('aria-valuemin', '0');
        this.loading.setAttribute('aria-hidden', 'true');
        this.enabled.type = 'button';
        this.enabled.onclick = () => { void this.configure(!this.data.enabled, this.data.scope); };
        header.append(intro, this.enabled);
        const scope = usageElement('div', 'traffic-scope');
        scope.append(usageElement('span', '', '查看范围'), this.scopeLocal, this.scopeAll);
        this.scopeLocal.type = this.scopeAll.type = 'button';
        this.scopeLocal.onclick = () => { this.viewScope = 'local'; this.draw(); this.drawDevices(); };
        this.scopeAll.onclick = () => { this.viewScope = 'all'; this.draw(); this.drawDevices(); };
        const controls = usageElement('div', 'traffic-controls');
        const select = (label, choices, change) => {
            const field = usageElement('div', 'traffic-field'), caption = usageElement('span', '', label);
            const control = (environment.select || usageNativeSelect)(label, choices, change);
            field.append(caption, control.element);
            controls.append(field);
            return control;
        };
        select('统计尺度', usageScales.map(item => ({ value: item.value, text: item.text })), value => {
            this.options.scale = value;
            const scale = usageScales.find(item => item.value === value);
            if (!scale.ranges.includes(this.options.range)) {
                this.options.range = scale.ranges[scale.ranges.length > 1 ? 1 : 0];
            }
            this.range.setOptions(usageRangeChoices(scale));
            this.range.value = this.options.start !== undefined ? 'custom' : this.calendarRange ?? String(this.options.range);
            this.clearZoom();
            this.draw();
        });
        this.range = select('时间范围', usageRangeChoices(usageScales[0]), value => {
            if (value === 'custom') {
                const { start, end } = this.selectedWindow();
                this.setCustomWindow(start, end);
            }
            else {
                this.calendarRange = usageCalendarRanges.find(range => range.value === value)?.value;
                if (!this.calendarRange)
                    this.options.range = Number(value);
                delete this.options.start;
                delete this.options.end;
            }
            this.clearZoom();
            this.draw();
        });
        this.range.value = String(this.options.range);
        select('流量显示', [{ value: 'monthly', text: '当月累计' }, { value: 'delta', text: '每段新增流量' }, { value: 'cumulative', text: '所选范围累计' }], value => { this.options.mode = value; this.draw(); });
        select('曲线', [{ value: 'sum', text: '所有接口合计' }, { value: 'interfaces', text: '按接口同时显示' }], value => {
            this.options.presentation = value;
            this.draw();
        });
        this.account = select('账号', [{ value: '', text: '全部账号' }], value => { this.options.account = value; this.options.interfaces = null; this.draw(); });
        const exportButton = usageElement('button', 'btn btn-secondary btn-sm', '导出 CSV');
        exportButton.type = 'button';
        exportButton.onclick = () => { void this.export().catch(() => { this.status.textContent = '导出失败，请重试。'; }); };
        controls.append(exportButton);
        this.interfaceChoices.hidden = true;
        for (const [input, label] of [[this.startInput, '开始时间'], [this.endInput, '结束时间']]) {
            input.type = 'datetime-local';
            input.step = '60';
            input.setAttribute('aria-label', label);
            const field = usageElement('label');
            field.append(document.createTextNode(label + '（北京时间）'), input);
            this.dates.append(field);
            input.onchange = () => {
                const start = Date.parse(this.startInput.value + ':00+08:00') / 1000, end = Date.parse(this.endInput.value + ':00+08:00') / 1000 + 59;
                if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
                    this.setCustomWindow(start, end);
                    this.clearZoom();
                    this.draw();
                }
                else
                    this.status.textContent = '请选择有效的起止时间。';
            };
        }
        this.dates.hidden = true;
        this.plot.tabIndex = 0;
        this.plot.setAttribute('role', 'group');
        this.plot.setAttribute('aria-label', '流量趋势，使用左右方向键查看采样值');
        this.plot.onpointermove = event => {
            const bounds = this.plot.getBoundingClientRect(), [first, last] = this.visibleIndices();
            const index = Math.round(first + (last - first) * this.plotRatio(event.clientX, bounds));
            this.showPoint(index, { x: event.clientX - bounds.left, y: event.clientY - bounds.top });
        };
        this.plot.onpointerleave = () => {
            if (this.clearZoom())
                this.paint();
            else if (document.activeElement !== this.plot)
                this.hidePoint();
        };
        this.plot.onblur = () => this.hidePoint();
        this.plot.addEventListener('wheel', event => {
            const last = this.chart.times.length - 1;
            const hasHistory = this.data.accounts.length > 0 || this.data.history.length > 0
                || this.data.series.length > 0 || (this.data.switches?.length ?? 0) > 0;
            if ((!this.data.enabled && !hasHistory) || last < 2 || event.deltaY === 0)
                return;
            event.preventDefault();
            const bounds = this.plot.getBoundingClientRect();
            const ratio = this.plotRatio(event.clientX, bounds);
            const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? bounds.height : 1);
            const factor = Math.exp(Math.max(-1, Math.min(1, delta * .002)));
            const [start, end] = this.zoom ?? [0, last];
            const next = usageZoom(start, end, ratio, factor, last);
            if (next[0] === start && next[1] === end)
                return;
            this.zoom = next[0] === 0 && next[1] === last ? null : next;
            if (!this.wheelFrame)
                this.wheelFrame = requestAnimationFrame(() => { this.wheelFrame = 0; this.paint(); });
        }, { passive: false });
        this.plot.onkeydown = event => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Escape'].includes(event.key))
                return;
            event.preventDefault();
            if (event.key === 'Escape') {
                this.hidePoint();
                return;
            }
            const [first, last] = this.visibleIndices();
            const initial = this.chart.curves.reduce((earliest, curve) => {
                const index = curve.points.findIndex((point, index) => index >= first && index <= last && point !== null);
                return index < 0 ? earliest : Math.min(earliest, index);
            }, last);
            this.showPoint(event.key === 'Home' ? first : event.key === 'End' ? last : this.hover < 0 ? initial : this.hover + (event.key === 'ArrowLeft' ? -1 : 1));
        };
        const details = usageElement('details', 'traffic-devices');
        details.append(usageElement('summary', '', '当前在线设备'), this.devices);
        const note = usageElement('p', 'traffic-note', '下载计费量 · 滚轮临时缩放，移出图表恢复 · 虚线连接采样中断 · 当月累计仅含已采集记录');
        this.content.append(scope, controls, this.dates, this.interfaceChoices, this.legend, this.plot, this.summary, note, details);
        this.content.hidden = true;
        root.replaceChildren(header, this.loading, this.content);
        if (typeof ResizeObserver !== 'undefined') {
            this.observer = new ResizeObserver(() => {
                const width = Math.max(300, Math.round(this.plot.clientWidth));
                if (width !== this.width && !this.content.hidden) {
                    this.width = width;
                    this.paint();
                }
            });
            this.observer.observe(this.plot);
        }
        this.update(this.data);
    }
    resize(element, change) { if (this.environment.resize)
        this.environment.resize(element, change);
    else
        change(); }
    async configure(enabled, scope) {
        if (this.busy || (enabled === this.data.enabled && scope === this.data.scope))
            return;
        this.busy = true;
        const confirmed = await (this.environment.confirm ? this.environment.confirm(enabled) : Promise.resolve(window.confirm(enabled ? '开启流量统计？' : '暂停流量统计？已有历史会保留。')));
        if (!confirmed) {
            this.busy = false;
            return;
        }
        this.enabled.disabled = true;
        try {
            await this.environment.configure(enabled, scope);
        }
        catch {
            this.status.textContent = '设置未保存，请重试。';
        }
        finally {
            this.busy = false;
            this.enabled.disabled = false;
        }
    }
    setCustomWindow(start, end) {
        this.calendarRange = undefined;
        const shift = Math.max(0, end - Date.now() / 1000);
        this.options.start = Math.max(0, start - shift);
        this.options.end = end - shift;
        this.options.range = this.options.end - this.options.start;
        this.range.value = 'custom';
        const format = (at) => new Date((at + 28800) * 1000).toISOString().slice(0, 16);
        this.startInput.value = format(this.options.start);
        this.endInput.value = format(this.options.end);
    }
    selectedWindow(now = Date.now() / 1000) {
        const start = this.options.start ?? (this.calendarRange ? usageCalendarStart(this.calendarRange, now) : now - this.options.range);
        return { start, end: Math.min(now, this.options.end ?? now) };
    }
    clearZoom() {
        const active = this.zoom !== null || this.wheelFrame !== 0;
        this.zoom = null;
        if (this.wheelFrame)
            cancelAnimationFrame(this.wheelFrame);
        this.wheelFrame = 0;
        return active;
    }
    visibleIndices() {
        const max = Math.max(0, this.chart.times.length - 1);
        const [first, last] = this.zoom ?? [0, max];
        return [Math.min(max, Math.floor(first)), Math.min(max, Math.ceil(last))];
    }
    plotRatio(clientX, bounds) {
        const x = (clientX - bounds.left) / Math.max(1, bounds.width) * this.width;
        return Math.max(0, Math.min(1, (x - usagePlotLeft) / (this.width - usagePlotLeft - usagePlotRight)));
    }
    viewed() { return normalizeUsageReport({ ...this.data, scope: this.viewScope }); }
    update(data, message = '') {
        const scoped = normalizeUsageReport(data);
        const next = { ...scoped, enabled: data.enabled === true, scope: data.scope === 'all' ? 'all' : 'local', accounts: scoped.accounts, history: scoped.history, series: scoped.series };
        const hasHistory = data.accounts.length > 0 || data.history.length > 0
            || data.series.length > 0 || (data.switches?.length ?? 0) > 0;
        const canView = next.enabled || hasHistory;
        this.status.textContent = message || (next.enabled
            ? `计费下载量 · 每分钟更新 · 采集${next.scope === 'local' ? this.scopeLocal.textContent : '全部在线设备'}`
            : hasHistory
                ? `统计已暂停 · 正在查看已有历史数据（原采集${next.scope === 'local' ? this.scopeLocal.textContent : '全部在线设备'}）`
                : '流量统计未开启，可手动开启。');
        const calendarStart = this.calendarRange ? this.selectedWindow().start : null;
        const stamp = JSON.stringify([next.enabled, next.scope, next.accounts, next.history, next.switches, message, calendarStart]);
        if (stamp === this.stamp && next.series.length === this.data.series.length &&
            next.series.every((row, index) => sameUsagePoint(row, this.data.series[index])))
            return;
        this.stamp = stamp;
        this.data = next;
        this.enabled.textContent = next.enabled ? '暂停统计' : '开启统计';
        this.enabled.setAttribute('aria-pressed', String(next.enabled));
        this.resize(this.root, () => {
            this.content.hidden = !canView;
            for (const [button, scope] of [[this.scopeLocal, 'local'], [this.scopeAll, 'all']]) {
                button.setAttribute('aria-pressed', String(this.viewScope === scope));
            }
            if (!canView) {
                this.clearZoom();
                return;
            }
            const accounts = [...new Set([...next.accounts.map(item => item.account), ...next.series.map(item => item.account)])].sort();
            const accountStamp = JSON.stringify(accounts);
            if (accountStamp !== this.accountStamp) {
                this.accountStamp = accountStamp;
                this.account.setOptions([{ value: '', text: '全部账号' }, ...accounts.map(value => ({ value, text: value }))]);
                this.options.account = this.account.value;
            }
            this.draw(false);
            this.drawDevices();
        });
    }
    showLoading(progress) {
        this.loading.classList.toggle('is-loading', progress !== null);
        this.loading.setAttribute('aria-hidden', String(progress === null));
        this.plot.setAttribute('aria-busy', String(progress !== null));
        if (!progress)
            return;
        this.loadingText.textContent = `正在加载流量历史 · ${progress.completed} / ${progress.total} 段`;
        this.loading.setAttribute('aria-valuemax', String(progress.total));
        this.loading.setAttribute('aria-valuenow', String(progress.completed));
        this.loadingFill.style.transform = `scaleX(${progress.completed / progress.total})`;
    }
    showError(message) { this.status.textContent = message; }
    query() {
        const { start, end } = this.selectedWindow();
        const { sampleStart, resolution } = usageChartWindow(this.options.scale, start, end);
        return { start: sampleStart, end: Math.ceil(end), resolution, monthly: this.options.mode === 'monthly' };
    }
    destroy() { this.observer?.disconnect(); this.clearZoom(); }
    updateInterfaces(series) {
        const choices = usageInterfaces(series, this.options.account), stamp = JSON.stringify([choices, this.options.interfaces]);
        if (stamp === this.interfacesStamp)
            return;
        this.interfacesStamp = stamp;
        this.interfaceChoices.replaceChildren();
        for (const choice of choices) {
            const label = usageElement('label'), checkbox = usageElement('input');
            checkbox.type = 'checkbox';
            checkbox.value = choice.id;
            checkbox.checked = this.options.interfaces === null || this.options.interfaces.includes(choice.id);
            checkbox.onchange = () => {
                this.options.interfaces = [...this.interfaceChoices.querySelectorAll('input:checked')].map(input => input.value);
                this.draw();
            };
            label.append(checkbox, document.createTextNode(choice.name));
            this.interfaceChoices.append(label);
        }
        if (!choices.length)
            this.interfaceChoices.textContent = '采样后可选择接口';
    }
    draw(animate = true) {
        if (animate) {
            this.resize(this.root, () => this.draw(false));
            this.environment.windowChanged?.();
            return;
        }
        this.dates.hidden = this.options.start === undefined;
        this.interfaceChoices.hidden = this.options.presentation !== 'interfaces';
        this.scopeLocal.setAttribute('aria-pressed', String(this.viewScope === 'local'));
        this.scopeAll.setAttribute('aria-pressed', String(this.viewScope === 'all'));
        const series = this.viewed().series;
        this.updateInterfaces(series);
        const now = Date.now() / 1000;
        this.chart = buildUsageChart(series, { ...this.options, ...this.selectedWindow(now), now });
        this.width = Math.max(300, this.plot.clientWidth || 1000);
        this.legend.replaceChildren(...this.chart.curves.map((curve, index) => {
            const item = usageElement('span'), dot = usageElement('i');
            dot.style.background = usageColors[index % usageColors.length];
            item.append(dot, document.createTextNode(curve.name));
            return item;
        }));
        this.summary.textContent = this.chart.samples ? `所选范围新增 ${flowLabel(this.chart.totalMb)} · ${this.chart.curves.length} 条曲线` : '所选范围暂无记录，连续两次采样后开始绘图。';
        this.paint();
    }
    paint() {
        const [first, last] = this.visibleIndices();
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), width = this.width, height = 270, left = usagePlotLeft, right = width - usagePlotRight, bottom = height - 30, top = 20;
        svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
        svg.setAttribute('aria-hidden', 'true');
        const node = (tag, attrs, text = '') => {
            const item = document.createElementNS(svg.namespaceURI, tag);
            for (const [key, value] of Object.entries(attrs))
                item.setAttribute(key, value);
            item.textContent = text;
            svg.append(item);
            return item;
        };
        const maximum = this.chart.curves.reduce((max, curve) => curve.points.slice(first, last + 1).reduce((value, point) => Math.max(value, point ?? 0), max), .01);
        const power = 10 ** Math.floor(Math.log10(maximum)), max = Math.ceil(maximum / power / 0.5) * power * 0.5;
        const x = (index) => left + (index - first) / Math.max(1, last - first) * (right - left), y = (value) => bottom - value / max * (bottom - top);
        for (let i = 0; i <= 4; i++) {
            const value = max * i / 4, position = y(value);
            node('line', { x1: String(left), x2: String(right), y1: String(position), y2: String(position), class: 'traffic-grid' });
            node('text', { x: String(left - 10), y: String(position + 4), 'text-anchor': 'end', class: 'traffic-axis' }, flowLabel(value));
        }
        const labelCount = Math.min(width < 500 ? 2 : 4, last - first + 1);
        for (let i = 0; i < labelCount; i++) {
            const index = first + Math.round(i * (last - first) / Math.max(1, labelCount - 1));
            node('text', { x: String(x(index)), y: String(height - 7), 'text-anchor': i === 0 ? 'start' : i === labelCount - 1 ? 'end' : 'middle', class: 'traffic-axis' }, this.timeLabel(this.chart.times[index]));
        }
        let hasSamples = false;
        this.chart.curves.forEach((curve, index) => {
            let path = '', gaps = '', previous = -1;
            for (let i = first; i <= last; i++) {
                const point = curve.points[i];
                if (point === null)
                    continue;
                hasSamples = true;
                const connected = previous >= 0 && (curve.joinPrevious ? curve.joinPrevious[i] : previous === i - 1);
                if (previous >= 0 && !connected)
                    gaps += `M${x(previous).toFixed(2)},${y(curve.points[previous]).toFixed(2)} L${x(i).toFixed(2)},${y(point).toFixed(2)} `;
                path += `${connected ? 'L' : 'M'}${x(i).toFixed(2)},${y(point).toFixed(2)} `;
                previous = i;
                if (curve.points[i - 1] == null && curve.points[i + 1] == null)
                    node('circle', { cx: String(x(i)), cy: String(y(point)), r: '2.5', fill: usageColors[index % usageColors.length] });
            }
            if (gaps)
                node('path', { d: gaps, fill: 'none', stroke: usageColors[index % usageColors.length], 'stroke-width': '1.3', class: 'traffic-gap' });
            node('path', { d: path, fill: 'none', stroke: usageColors[index % usageColors.length], 'stroke-width': '1.8', 'stroke-linejoin': 'round', class: 'traffic-line' });
        });
        const from = this.chart.times[first], to = this.chart.times[last];
        for (const change of this.visibleSwitches(from, to)) {
            const position = left + (change.at - from) / Math.max(1, to - from) * (right - left);
            const marker = node('line', { x1: String(position), x2: String(position), y1: String(top), y2: String(bottom), class: 'traffic-switch' });
            const title = document.createElementNS(svg.namespaceURI, 'title');
            title.textContent = `${change.interfaceName} ${change.from || '未登录'} → ${change.to || '未登录'} · ${change.reason || '原因未记录'}`;
            marker.append(title);
        }
        this.cursor = node('line', { x1: '0', x2: '0', y1: String(top), y2: String(bottom), class: 'traffic-cursor', visibility: 'hidden' });
        this.canvas = svg;
        this.plot.replaceChildren(svg, this.tooltip);
        this.tooltip.hidden = true;
        this.hover = -1;
        if (!hasSamples) {
            const empty = usageElement('span', 'traffic-empty', this.zoom ? '当前视图暂无采样' : '等待连续采样');
            if (this.options.presentation === 'interfaces' && this.options.interfaces?.length === 0)
                empty.textContent = '请选择至少一个接口';
            this.plot.append(empty);
        }
    }
    visibleSwitches(first, last) {
        return (this.data.switches || []).filter(item => item.at >= first && item.at <= last && (!this.options.account || item.from === this.options.account || item.to === this.options.account) && (this.options.interfaces === null || this.options.interfaces.includes(item.interfaceId))).slice(-30);
    }
    timeLabel(at, full = false) {
        const date = new Date((at + 28800) * 1000).toISOString();
        const [first, last] = this.visibleIndices();
        const span = this.chart.times[last] - this.chart.times[first];
        return full ? date.slice(0, 19).replace('T', ' ') : this.chart.scale === 'month' ? date.slice(0, 7) : this.chart.scale === 'day' || span > 86400 ? date.slice(5, 10) + (this.chart.scale === 'hour' ? ' ' + date.slice(11, 16) : '') : date.slice(11, 16);
    }
    showPoint(index, pointer) {
        if (!this.chart.times.length || !this.canvas || !this.cursor)
            return;
        const [first, last] = this.visibleIndices();
        this.hover = Math.max(first, Math.min(last, index));
        const plotWidth = this.width - usagePlotLeft - usagePlotRight;
        const x = usagePlotLeft + (this.hover - first) / Math.max(1, last - first) * plotWidth;
        this.cursor.setAttribute('x1', String(x));
        this.cursor.setAttribute('x2', String(x));
        this.cursor.setAttribute('visibility', 'visible');
        this.tooltip.replaceChildren(usageElement('strong', '', this.timeLabel(this.chart.times[this.hover], true)));
        this.chart.curves.forEach((curve, i) => {
            const item = usageElement('div'), label = usageElement('span', '', curve.name), value = curve.points[this.hover];
            label.style.color = usageColors[i % usageColors.length];
            item.append(label, document.createTextNode(value === null ? ' 无采样' : ' ' + flowLabel(value)));
            this.tooltip.append(item);
        });
        const location = pointer || { x, y: this.plot.clientHeight / 2 }, from = this.chart.times[first], to = this.chart.times[last];
        for (const change of this.visibleSwitches(from, to).filter(item => Math.abs(usagePlotLeft + (item.at - from) / Math.max(1, to - from) * plotWidth - location.x) <= 14)) {
            const event = usageElement('section', 'traffic-change');
            event.append(usageElement('strong', '', change.interfaceName), usageElement('div', '', `${change.from || '未登录'} → ${change.to || '未登录'}`), usageElement('small', '', `${this.timeLabel(change.at, true)} · ${change.reason || '原因未记录'}`));
            this.tooltip.append(event);
        }
        this.tooltip.hidden = false;
        const position = usageTooltipPosition(this.plot.clientWidth, this.plot.clientHeight, this.tooltip.offsetWidth, this.tooltip.offsetHeight, location.x, location.y);
        this.tooltip.style.left = `${position.left}px`;
        this.tooltip.style.top = `${position.top}px`;
    }
    hidePoint() { this.hover = -1; this.tooltip.hidden = true; this.cursor?.setAttribute('visibility', 'hidden'); }
    drawDevices() {
        this.resize(this.devices, () => {
            this.devices.replaceChildren();
            for (const account of this.viewed().accounts) {
                const section = usageElement('section'), title = usageElement('h4', '', account.account);
                section.append(title);
                section.append(usageElement('p', 'traffic-note', account.error || (account.updatedAt ? `更新于 ${new Date(account.updatedAt * 1000).toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' })}` : '等待查询')));
                for (const device of account.devices) {
                    const row = usageElement('div', 'traffic-device'), identity = usageElement('span', '', device.interfaceName || device.mac || device.ip), value = Number(device.usedFlowMb);
                    identity.append(usageElement('small', '', [device.ip || device.ipv6, device.local ? '本机设备' : '其他设备'].filter(Boolean).join(' · ')));
                    row.append(identity, usageElement('strong', '', device.usedFlowMb !== '' && Number.isFinite(value) ? flowLabel(value) : '--'));
                    section.append(row);
                }
                if (!account.devices.length)
                    section.append(usageElement('p', 'traffic-note', '暂无符合范围的在线设备'));
                const prediction = forecastUsage(this.data.history.filter(row => row.account === account.account), account.remainingFlow || '');
                if (prediction)
                    section.append(usageElement('p', 'traffic-note', `按近 7 天采样估算，月底前约需 ${flowLabel(prediction.projectedMb)}${prediction.shortfallMb > 0 ? `，可能超出余量 ${flowLabel(prediction.shortfallMb)}` : '，当前余量预计足够'}`));
                this.devices.append(section);
            }
            const retention = this.data.retention || defaultUsageRetention;
            this.devices.append(usageElement('p', 'traffic-note', `分钟明细 ${retention.minuteHours} 小时 · 小时汇总 ${retention.hourDays} 天 · 每日汇总 ${retention.dayDays} 天，可在设置中调整。`));
            if (this.viewScope === 'all' && this.data.scope === 'local')
                this.devices.append(usageElement('p', 'traffic-note', '当前仅采集本机设备，可在设置中更改统计范围。'));
            this.devices.append(usageElement('p', 'traffic-note', '以上为本次在线会话已用流量。路由器上游的用量包含经该出口转发的流量。'));
        });
    }
    async export() {
        const csv = usageChartCsv(this.chart, this.options.mode);
        if (this.environment.exportCsv) {
            await this.environment.exportCsv(csv);
            return;
        }
        const link = usageElement('a');
        link.download = 'device-usage.csv';
        link.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    }
}

return baseclass.extend({flowLabel,flowMb,forecastUsage,usageCsv,buildUsageChart,normalizeUsageReport,usageChartCsv,RouterUsageReader,UsageChart});
