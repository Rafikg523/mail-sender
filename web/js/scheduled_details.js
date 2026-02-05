import { API_URL, escapeHTML, showToast, showConfirmation } from './utils.js';

let currentId = null;
let currentParams = null;
let isActive = false;
let cleanupTasks = [];
let statusPollInterval = null;

let quillScheduledDetails;
let sdEditMode = false;
let currentCampaign = null;
let scheduledDate = new Date();
let currentJobs = [];
let cachedDelays = [];
let sdOriginalCampaign = null;
let sdOriginalJobs = [];
let sdOriginalScheduledDate = null;

let delayFetchTimeout = null;

function addCleanup(task) {
    cleanupTasks.push(task);
}

function addGlobalListener(target, event, handler, options) {
    if (!target || !target.addEventListener) return;
    target.addEventListener(event, handler, options);
    addCleanup(() => target.removeEventListener(event, handler, options));
}

function runCleanup() {
    cleanupTasks.forEach(task => {
        try {
            task();
        } catch (err) {
            console.error("Cleanup failed", err);
        }
    });
    cleanupTasks = [];
}

function navigateTo(url) {
    if (window.appNavigate) {
        window.appNavigate(url);
        return;
    }
    window.location.href = url;
}

const SD_UNIT_LABELS = {
    hour: 'godz',
    minute: 'min',
    second: 'sek'
};

const SD_UNIT_SECONDS = {
    hour: 3600,
    minute: 60,
    second: 1
};

const SD_INTERVAL_INPUT_CONFIG = {
    'sd-interval-minutes': { baseSeconds: 60, defaultUnit: 'minute', fallback: 2 },
    'sd-interval-variance': { baseSeconds: 1, defaultUnit: 'second', fallback: 30 },
    'sd-duration-minutes': { baseSeconds: 60, defaultUnit: 'minute', fallback: 40 },
    'sd-duration-variance': { baseSeconds: 1, defaultUnit: 'second', fallback: 30 }
};

function getFileCountLabel(count) {
    const mod10 = count % 10;
    const mod100 = count % 100;
    if (count === 1) return 'plik';
    if (mod10 >= 2 && mod10 <= 4 && !(mod100 >= 12 && mod100 <= 14)) return 'pliki';
    return 'plików';
}

function updateSdFileListLabel() {
    const label = document.getElementById("sd-file-list-label");
    if (!label) return;
    const count = Array.isArray(currentJobs) ? currentJobs.length : 0;
    label.textContent = `Lista Odbiorców (${count} ${getFileCountLabel(count)})`;
}

function formatSdUnitValue(value) {
    if (!Number.isFinite(value)) return '';
    const rounded = Math.round(value);
    if (Math.abs(value - rounded) < 1e-6) return String(rounded);
    return value.toFixed(2).replace(/\.?0+$/, '');
}

function getSdCurrentUnit(input) {
    const config = SD_INTERVAL_INPUT_CONFIG[input.id];
    return input.dataset.unit || config?.defaultUnit || 'minute';
}

function updateSdInputConstraints(input) {
    const config = SD_INTERVAL_INPUT_CONFIG[input.id];
    if (!config) return;

    const unit = getSdCurrentUnit(input);
    input.removeAttribute('min');
    input.removeAttribute('max');
    input.step = unit === 'hour' ? '0.1' : '1';
}

function setSdUnitSelectLabel(select, unit) {
    const label = select.querySelector('.unit-label');
    if (label) label.textContent = SD_UNIT_LABELS[unit] || unit;
}

function setSdActiveUnitOption(select, unit) {
    select.querySelectorAll('.unit-select-option').forEach(option => {
        option.classList.toggle('active', option.dataset.unit === unit);
    });
}

function getSdBaseValueFromInput(input) {
    const config = SD_INTERVAL_INPUT_CONFIG[input.id];
    if (!config) return parseInt(input.value || '0', 10);

    const unit = getSdCurrentUnit(input);
    const raw = parseFloat(input.value);
    let baseValue = Number.isFinite(raw)
        ? (raw * SD_UNIT_SECONDS[unit]) / config.baseSeconds
        : (config.fallback || 0);

    if (config.baseSeconds !== 60) {
        baseValue = Math.round(baseValue);
    }

    return baseValue;
}

function setSdDisplayValueFromBase(input, baseValue) {
    const config = SD_INTERVAL_INPUT_CONFIG[input.id];
    if (!config) return;

    const unit = getSdCurrentUnit(input);
    const displayValue = (baseValue * config.baseSeconds) / SD_UNIT_SECONDS[unit];
    input.value = formatSdUnitValue(displayValue);
}

function syncSdIntervalInputValue(input) {
    const baseValue = getSdBaseValueFromInput(input);
    setSdDisplayValueFromBase(input, baseValue);
    return baseValue;
}

function setupSdUnitSelects(onValueChange) {
    const selects = document.querySelectorAll('.unit-select');
    if (!selects.length) return;

    const closeAll = () => {
        selects.forEach(select => {
            const menu = select.querySelector('.unit-select-menu');
            const btn = select.querySelector('.unit-select-btn');
            if (menu) menu.classList.add('hidden');
            if (btn) btn.setAttribute('aria-expanded', 'false');
        });
    };

    addGlobalListener(document, 'click', (event) => {
        if (!event.target.closest('.unit-select')) closeAll();
    });

    addGlobalListener(document, 'keydown', (event) => {
        if (event.key === 'Escape') closeAll();
    });

    selects.forEach(select => {
        const inputId = select.dataset.input;
        const input = document.getElementById(inputId);
        const button = select.querySelector('.unit-select-btn');
        const menu = select.querySelector('.unit-select-menu');
        if (!input || !button || !menu) return;

        const config = SD_INTERVAL_INPUT_CONFIG[input.id];
        const defaultUnit = select.dataset.defaultUnit || config?.defaultUnit || 'minute';
        input.dataset.unit = defaultUnit;
        updateSdInputConstraints(input);
        setSdUnitSelectLabel(select, defaultUnit);
        setSdActiveUnitOption(select, defaultUnit);

        button.addEventListener('click', (event) => {
            event.stopPropagation();
            if (button.disabled) return;
            const isExpanded = button.getAttribute('aria-expanded') === 'true';
            closeAll();
            if (!isExpanded) {
                menu.classList.remove('hidden');
                button.setAttribute('aria-expanded', 'true');
            }
        });

        select.querySelectorAll('.unit-select-option').forEach(option => {
            option.addEventListener('click', (event) => {
                event.stopPropagation();
                if (button.disabled) return;
                const nextUnit = option.dataset.unit;
                const baseValue = getSdBaseValueFromInput(input);
                input.dataset.unit = nextUnit;
                updateSdInputConstraints(input);
                setSdUnitSelectLabel(select, nextUnit);
                setSdActiveUnitOption(select, nextUnit);
                setSdDisplayValueFromBase(input, baseValue);
                closeAll();
                if (onValueChange) onValueChange();
            });
        });

        syncSdIntervalInputValue(input);
    });
}

function setupSdIntervalInputs(onValueChange) {
    Object.keys(SD_INTERVAL_INPUT_CONFIG).forEach(id => {
        const input = document.getElementById(id);
        if (!input) return;
        const handler = () => {
            syncSdIntervalInputValue(input);
            if (onValueChange) onValueChange();
        };
        input.addEventListener('change', handler);
        input.addEventListener('blur', handler);
    });
}

function syncSdIntervalInputs() {
    Object.keys(SD_INTERVAL_INPUT_CONFIG).forEach(id => {
        const input = document.getElementById(id);
        if (input) syncSdIntervalInputValue(input);
    });
}

function setSdUnitSelectEnabled(enabled) {
    document.querySelectorAll('.unit-select-btn').forEach(btn => {
        btn.disabled = !enabled;
        if (!enabled) btn.setAttribute('aria-expanded', 'false');
    });
    document.querySelectorAll('.unit-select-menu').forEach(menu => {
        menu.classList.add('hidden');
    });
}

function getSdIntervalBaseValue(id) {
    const input = document.getElementById(id);
    if (!input) return SD_INTERVAL_INPUT_CONFIG[id]?.fallback ?? 0;
    return getSdBaseValueFromInput(input);
}

const monthNames = ["Styczeń", "Luty", "Marzec", "Kwiecień", "Maj", "Czerwiec", "Lipiec", "Sierpień", "Wrzesień", "Październik", "Listopad", "Grudzień"];

function getNowRoundedToMinute() {
    const now = new Date();
    now.setSeconds(0);
    now.setMilliseconds(0);
    return now;
}

function getScheduleDayKey(date) {
    return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function syncSdNowPresetState() {
    if (!sdEditMode) return;

    const nowBtn = document.querySelector('.sd-preset[data-time="now"]');
    if (!nowBtn) return;

    const nowRounded = getNowRoundedToMinute();
    const isToday = scheduledDate.getFullYear() === nowRounded.getFullYear()
        && scheduledDate.getMonth() === nowRounded.getMonth()
        && scheduledDate.getDate() === nowRounded.getDate();

    const isNowMinute = isToday
        && scheduledDate.getHours() === nowRounded.getHours()
        && scheduledDate.getMinutes() === nowRounded.getMinutes();

    if (!isNowMinute) return;

    document.querySelectorAll('.sd-preset').forEach(b => b.classList.remove('active'));
    nowBtn.classList.add('active');
}

function updateSdTimeButtonStates() {
    const hourUpBtn = document.getElementById('sd-inline-tp-hour-up');
    const hourDownBtn = document.getElementById('sd-inline-tp-hour-down');
    const minuteUpBtn = document.getElementById('sd-inline-tp-minute-up');
    const minuteDownBtn = document.getElementById('sd-inline-tp-minute-down');

    if (!hourUpBtn || !hourDownBtn || !minuteUpBtn || !minuteDownBtn) return;

    if (!sdEditMode) return;

    const min = getNowRoundedToMinute();

    const base = new Date(scheduledDate);
    base.setSeconds(0);
    base.setMilliseconds(0);

    const hourCandidate = new Date(base);
    hourCandidate.setHours(hourCandidate.getHours() - 1);

    const minuteCandidate = new Date(base);
    minuteCandidate.setMinutes(minuteCandidate.getMinutes() - 1);

    hourUpBtn.disabled = false;
    minuteUpBtn.disabled = false;
    hourDownBtn.disabled = hourCandidate < min;
    minuteDownBtn.disabled = minuteCandidate < min;
}

export async function init() {
    isActive = true;
    currentParams = new URLSearchParams(window.location.search);
    currentId = currentParams.get('id');

    sdEditMode = false;
    currentCampaign = null;
    scheduledDate = new Date();
    currentJobs = [];
    cachedDelays = [];
    sdOriginalCampaign = null;
    sdOriginalJobs = [];
    sdOriginalScheduledDate = null;
    if (delayFetchTimeout) {
        clearTimeout(delayFetchTimeout);
        delayFetchTimeout = null;
    }
    window.initialAutoEditDone = false;
    updateSdFileListLabel();

    if (!currentId) {
        navigateTo('index.html');
        return;
    }

    initQuill();
    setupActions();
    loadScheduledDetails(currentId);
    setupSdFileHandling();

    // Check for edit query param
    if (currentParams.get('edit') === 'true') {
        sdEditMode = false; // enterEditMode will enable it after data loads
    }

    // Auto-redirect checks
    statusPollInterval = setInterval(checkCampaignStatus, 5000);
}

export function destroy() {
    isActive = false;
    if (statusPollInterval) {
        clearInterval(statusPollInterval);
        statusPollInterval = null;
    }
    if (delayFetchTimeout) {
        clearTimeout(delayFetchTimeout);
        delayFetchTimeout = null;
    }
    runCleanup();
}

async function checkCampaignStatus() {
    if (!isActive || !currentId) return;
    try {
        const res = await fetch(`${API_URL}/batches/${currentId}`);
        if (!res.ok) return;
        const data = await res.json();
        const status = data.campaign.status;

        // If status is not scheduled (meaning it started processing or is done), redirect to details
        if (status !== 'scheduled') {
            navigateTo(`campaign_details.html?id=${currentId}`);
        }
    } catch (e) {
        console.error("Status check failed", e);
    }
}

function setupSdFileHandling() {
    const dropArea = document.getElementById("sd-drop-area");
    const fileInput = document.getElementById("sd-file-input");

    if (dropArea) {
        ['dragenter', 'dragover', 'dragleave', 'drop'].forEach(eventName => {
            dropArea.addEventListener(eventName, preventDefaults, false);
        });

        function preventDefaults(e) { e.preventDefault(); e.stopPropagation(); }

        ['dragenter', 'dragover'].forEach(eventName => {
            dropArea.addEventListener(eventName, () => dropArea.classList.add('highlight'), false);
        });

        ['dragleave', 'drop'].forEach(eventName => {
            dropArea.addEventListener(eventName, () => dropArea.classList.remove('highlight'), false);
        });

        dropArea.addEventListener('drop', (e) => {
            const dt = e.dataTransfer;
            const files = dt.files;
            handleSdFiles(files);
        }, false);
    }

    if (fileInput) {
        fileInput.addEventListener("change", (e) => {
            handleSdFiles(e.target.files);
            fileInput.value = "";
        });
    }
}

function handleSdFiles(files) {
    if (!sdEditMode) return;

    const newJobs = Array.from(files).map(file => ({
        id: `temp-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        to_email: '',
        file_path: file.name,
        status: 'pending',
        isTemp: true,
        file: file
    }));

    currentJobs = currentJobs.concat(newJobs);
    renderRecipients();
    fetchSdDelays(true);

    // Try to suggest emails based on filenames (best-effort)
    suggestEmailsForFiles(newJobs).then(() => {
        renderRecipients();
    });
}

function initQuill() {
    quillScheduledDetails = new Quill('#sd-editor', {
        theme: 'snow',
        readOnly: true,
        modules: {
            toolbar: [
                [{ 'header': [1, 2, false] }],
                ['bold', 'italic', 'underline', 'strike'],
                [{ 'list': 'ordered' }, { 'list': 'bullet' }],
                ['link', 'clean']
            ]
        }
    });
}

function setupActions() {
    // CANCEL CAMPAIGN (DELETE)
    document.getElementById("btn-cancel-scheduled").onclick = () => {
        showConfirmation("Anulowanie wysyłki", "Czy na pewno chcesz anulować całą wysyłkę?", async () => {
            try {
                const res = await fetch(`${API_URL}/campaigns/${currentId}`, { method: 'DELETE' });
                if (res.ok) {
                    showToast("Anulowano kampanię", "success");
                    navigateTo('index.html');
                } else {
                    const err = await res.json().catch(() => ({}));
                    showToast(err.detail || "Błąd podczas anulowania", "error");
                }
            } catch (e) {
                console.error(e);
                showToast("Błąd sieci", "error");
            }
        });
    };

    document.getElementById("btn-edit-scheduled").onclick = enterEditMode;
    document.getElementById("btn-cancel-scheduled-edit").onclick = cancelEditMode;

    // SAVE CHANGES (UPDATE)
    document.getElementById("btn-save-scheduled-changes").onclick = saveScheduledChanges;

    // Mode Tiles Logic
    document.querySelectorAll('.schedule-mode-tile').forEach(tile => {
        tile.onclick = () => {
            if (!sdEditMode) return;
            document.querySelectorAll('.schedule-mode-tile').forEach(t => t.classList.remove('active'));
            tile.classList.add('active');
            const mode = tile.dataset.mode;
            document.getElementById('sd-interval-fields').classList.toggle('hidden', mode !== 'interval');
            document.getElementById('sd-duration-fields').classList.toggle('hidden', mode !== 'duration');
            fetchSdDelays(true);
        };
    });

    setupSdUnitSelects(() => {
        if (sdEditMode) fetchSdDelays(true);
    });
    setupSdIntervalInputs(() => {
        if (sdEditMode) fetchSdDelays(true);
    });

    // Calendar & Time logic
    document.getElementById('sd-inline-dp-prev-month').onclick = () => {
        scheduledDate.setMonth(scheduledDate.getMonth() - 1);
        renderSdCalendar();
        renderSdTime();
    };
    document.getElementById('sd-inline-dp-next-month').onclick = () => {
        scheduledDate.setMonth(scheduledDate.getMonth() + 1);
        renderSdCalendar();
        renderSdTime();
    };
    document.getElementById('sd-inline-tp-hour-up').onclick = () => adjustSdTime('hour', 1);
    document.getElementById('sd-inline-tp-hour-down').onclick = () => adjustSdTime('hour', -1);
    document.getElementById('sd-inline-tp-minute-up').onclick = () => adjustSdTime('minute', 1);
    document.getElementById('sd-inline-tp-minute-down').onclick = () => adjustSdTime('minute', -1);

    // Time Presets
    document.querySelectorAll('.sd-preset').forEach(btn => {
        btn.onclick = () => selectSdTimePreset(btn);
    });
}

function selectSdTimePreset(btn) {
    if (!sdEditMode) return;
    document.querySelectorAll('.sd-preset').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');

    const mode = btn.dataset.time;
    if (mode === 'now') {
        scheduledDate = new Date();
    } else {
        const [h, m] = mode.split(':').map(Number);
        scheduledDate.setHours(h, m, 0, 0);
    }
    scheduledDate.setSeconds(0);
    scheduledDate.setMilliseconds(0);

    renderSdCalendar();
    renderSdTime();
}

function adjustSdTime(unit, delta) {
    const min = getNowRoundedToMinute();
    const candidate = new Date(scheduledDate);
    candidate.setSeconds(0);
    candidate.setMilliseconds(0);
    if (unit === 'hour') candidate.setHours(candidate.getHours() + delta);
    else candidate.setMinutes(candidate.getMinutes() + delta);
    candidate.setSeconds(0);
    candidate.setMilliseconds(0);

    if (delta < 0 && candidate < min) {
        updateSdTimeButtonStates();
        return;
    }

    document.querySelectorAll('.sd-preset').forEach(b => b.classList.remove('active'));
    const beforeDayKey = getScheduleDayKey(scheduledDate);
    if (unit === 'hour') scheduledDate.setHours(scheduledDate.getHours() + delta);
    else scheduledDate.setMinutes(scheduledDate.getMinutes() + delta);
    scheduledDate.setSeconds(0);
    scheduledDate.setMilliseconds(0);
    if (getScheduleDayKey(scheduledDate) !== beforeDayKey) {
        renderSdCalendar();
    }
    renderSdTime();
}

function renderSdTime() {
    document.getElementById('sd-inline-tp-hour').value = String(scheduledDate.getHours()).padStart(2, '0');
    document.getElementById('sd-inline-tp-minute').value = String(scheduledDate.getMinutes()).padStart(2, '0');
    syncSdNowPresetState();
    updateSdTimeButtonStates();
}

function renderSdCalendar() {
    const grid = document.getElementById('sd-inline-dp-days-grid');
    const title = document.getElementById('sd-inline-dp-month-year');

    title.innerText = `${monthNames[scheduledDate.getMonth()]} ${scheduledDate.getFullYear()}`;
    grid.innerHTML = "";

    const year = scheduledDate.getFullYear();
    const month = scheduledDate.getMonth();
    const firstDay = new Date(year, month, 1).getDay();
    const startOffset = (firstDay === 0 ? 6 : firstDay - 1);
    const daysInMonth = new Date(year, month + 1, 0).getDate();

    for (let i = 0; i < startOffset; i++) {
        const d = document.createElement('div');
        d.className = 'datepicker-day empty';
        grid.appendChild(d);
    }

    for (let i = 1; i <= daysInMonth; i++) {
        const d = document.createElement('div');
        d.className = 'datepicker-day';
        d.innerText = i;
        if (i === scheduledDate.getDate()) d.classList.add('selected');

        if (sdEditMode) {
            d.onclick = () => {
                scheduledDate.setDate(i);
                renderSdCalendar();
                renderSdTime();
            };
        } else {
            d.classList.add('disabled');
        }
        grid.appendChild(d);
    }
}

async function loadScheduledDetails(campaignId) {
    try {
        const res = await fetch(`${API_URL}/batches/${campaignId}`);
        if (!res.ok) throw new Error("Campaign not found");

        const data = await res.json();
        if (!isActive) return;
        const campaign = data.campaign;
        const jobs = data.jobs;

        currentCampaign = campaign;

        const detailIdEl = document.getElementById("scheduled-detail-id");
        const subjectEl = document.getElementById("sd-subject");
        const ccEl = document.getElementById("sd-cc-emails");
        if (!detailIdEl || !subjectEl || !ccEl) return;

        detailIdEl.innerText = `#${campaign.id}`;
        subjectEl.value = campaign.subject || "";
        ccEl.value = campaign.cc_emails || "";
        quillScheduledDetails.root.innerHTML = campaign.body || "";

        // Populate fields
        scheduledDate = new Date(campaign.scheduled_for);
        scheduledDate.setSeconds(0);
        scheduledDate.setMilliseconds(0);
        renderSdCalendar();
        renderSdTime();

        // Render Mode
        const mode = campaign.send_mode || 'at_once';
        document.querySelectorAll('.schedule-mode-tile').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.mode === mode);
        });

        // Show/Hide fields based on mode
        document.getElementById('sd-interval-fields').classList.toggle('hidden', mode !== 'interval');
        document.getElementById('sd-duration-fields').classList.toggle('hidden', mode !== 'duration');

        // Populate interval/duration values
        if (campaign.interval_minutes) document.getElementById('sd-interval-minutes').value = campaign.interval_minutes;
        if (campaign.interval_variance_seconds) document.getElementById('sd-interval-variance').value = campaign.interval_variance_seconds;
        if (campaign.duration_minutes) document.getElementById('sd-duration-minutes').value = campaign.duration_minutes;
        if (campaign.duration_variance_minutes) document.getElementById('sd-duration-variance').value = campaign.duration_variance_minutes;

        // Populate interval/duration values
        if (campaign.interval_minutes) document.getElementById('sd-interval-minutes').value = campaign.interval_minutes;
        if (campaign.interval_variance_seconds) document.getElementById('sd-interval-variance').value = campaign.interval_variance_seconds;
        if (campaign.duration_minutes) document.getElementById('sd-duration-minutes').value = campaign.duration_minutes;
        if (campaign.duration_variance_minutes) document.getElementById('sd-duration-variance').value = campaign.duration_variance_minutes;

        syncSdIntervalInputs();

        // Save jobs and render
        currentJobs = jobs || [];
        cachedDelays = []; // Clear cache to force hydration from DB
        fetchSdDelays(); // This will trigger renderRecipients


        // If edit param was present and we are not in edit mode yet, toggle it.
        // Ensure we only do this once on initial load.
        if (!window.initialAutoEditDone && currentParams.get('edit') === 'true' && !sdEditMode) {
            window.initialAutoEditDone = true;
            enterEditMode();
        }

    } catch (e) {
        console.error(e);
        showToast("Nie udało się pobrać szczegółów: " + e.message, "error");
    }
}

async function fetchSdDelays(forceRecalc = false) {
    if (!isActive) return;
    const activeTile = document.querySelector('.schedule-mode-tile.active');
    const sendMode = activeTile ? activeTile.dataset.mode : (currentCampaign?.send_mode || 'at_once');

    // WYSIWYG: Check if jobs have initial_delay_seconds
    // Note: We need to ensure currentJobs has this data. loadScheduledDetails API call now includes it.
    const hasStoredDelays = currentJobs.some(j => j.initial_delay_seconds !== undefined && j.initial_delay_seconds !== null);
    const hasTempJobs = currentJobs.some(j => j.isTemp);

    // If we are NOT in edit mode (or simple view), rely on stored.
    // But if we are in EDIT mode and user changed parameters, we might want to recalc?
    // User wants "WYSIWYG". If they change params, cache should update via API calc.
    // If they just view, it should use stored.
    // The "onchange" events trigger fetchSdDelays.
    // So if function triggered by onchange, we probably want to recalc?
    // But fetchSdDelays doesn't know source. 
    // Let's assume: if we have stored delays AND inputs match campaign values, usage stored.
    // Actually simpler: if we rely on stored values, we just use them.
    // But if user changes "Interval minutes", we MUST recalculate.
    // Calculating from API updates "cachedDelays".

    // If we are just loading (inputs match stored), we should use stored to be exact.
    // Since we can't easily compare inputs vs stored exact logic (randomness), 
    // we should prefer stored values UNLESS user manually triggers a change.
    // But this function is called on load (via loadScheduledDetails -> fetchSdDelays).
    // Let's do a heuristic: if currentJobs have delays, use them for "cachedDelays" initially.

    if (!forceRecalc && !hasTempJobs && hasStoredDelays && cachedDelays.length === 0) {
        // Hydrate cachedDelays from jobs
        const delays = [];
        let prevSeconds = 0;

        // We need to sort jobs by index/id to match? 
        // currentJobs is already sorted by ID from API.

        currentJobs.forEach((j, idx) => {
            const sec = j.initial_delay_seconds || 0;
            const wait = idx > 0 ? (sec - prevSeconds) : 0;
            prevSeconds = sec;

            const m = Math.floor(sec / 60);
            const s = sec % 60;

            delays.push({
                index: idx,
                delay_seconds: sec,
                delay_formatted: `${m}:${String(s).padStart(2, '0')}`,
                wait_from_previous: wait
            });
        });
        cachedDelays = delays;
        renderRecipients();
        return;
    }

    if (sendMode === 'at_once' || currentJobs.length <= 1) {
        cachedDelays = [];
        renderRecipients();
        return;
    }

    const intervalMin = getSdIntervalBaseValue('sd-interval-minutes');
    const intervalVariance = getSdIntervalBaseValue('sd-interval-variance');
    const durationMin = getSdIntervalBaseValue('sd-duration-minutes');
    const durationVariance = getSdIntervalBaseValue('sd-duration-variance');

    try {
        const params = new URLSearchParams({
            file_count: currentJobs.length,
            send_mode: sendMode,
            interval_minutes: intervalMin,
            interval_variance_seconds: intervalVariance,
            duration_minutes: durationMin,
            duration_variance_seconds: durationVariance
        });

        const res = await fetch(`${API_URL}/calculate-delays?${params}`, { method: 'POST' });
        if (res.ok) {
            const data = await res.json();
            cachedDelays = data.delays || [];
            renderRecipients();
        }
    } catch (err) {
        console.error('Failed to fetch delays:', err);
        cachedDelays = [];
        renderRecipients();
    }
}

function renderRecipients() {
    if (!isActive) return;
    updateSdFileListLabel();
    const container = document.getElementById("sd-file-list-container");
    if (!container) return;
    if (!currentJobs || currentJobs.length === 0) {
        container.innerHTML = "<p>Brak odbiorców.</p>";
        return;
    }

    const activeTile = document.querySelector('.schedule-mode-tile.active');
    const sendMode = activeTile ? activeTile.dataset.mode : (currentCampaign?.send_mode || 'at_once');

    let html = '<table class="file-list-table"><tbody>';

    currentJobs.forEach((job, idx) => {
        const filename = job.file_path ? job.file_path.split('/').pop() : 'Plik';
        const isEditable = sdEditMode;
        const jobIdLiteral = (typeof job.id === 'number') ? job.id : `'${job.id}'`;
        // Logic: if edit mode, inputs enabled. Delete buttons visible.

        html += `
        <tr id="job-${job.id}" class="${job.status === 'uploading' ? 'uploading' : ''}">
            <td class="col-name">
                <div class="file-name-wrapper">
                     <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16" style="flex-shrink:0;">
                        <path d="M14 14V4.5L9.5 0H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2zM9.5 3A1.5 1.5 0 0 0 11 4.5h2V14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1h5.5v2z"/>
                    </svg>
                    <span title="${escapeHTML(filename)}">${escapeHTML(filename)}</span>
                    <span class="badge ${getBadgeStatusClass(job.status)} ms-2">${job.status}</span>
                </div>
            </td>
            <td class="col-email">
                <input type="email" class="file-email-input" value="${escapeHTML(job.to_email)}" 
                       ${isEditable ? '' : 'readonly'} 
                       onchange="updateJobEmail(${jobIdLiteral}, this.value)">
            </td>
            <td class="col-action">
                ${isEditable ? `
                <button type="button" class="btn-icon-remove" onclick="removeJob(${jobIdLiteral})" title="Usuń adresata">
                    <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
                    </svg>
                </button>` : ''}
                ${job.status === 'uploading' ? '<span class="text-muted" style="font-size:0.8em">Uploading...</span>' : ''}
            </td>
        </tr>`;

        if (sendMode !== 'at_once' && idx < currentJobs.length - 1) {
            const nextIdx = idx + 1;
            const delayInfo = cachedDelays[nextIdx] || {};
            const waitSeconds = delayInfo.wait_from_previous || 0;
            const waitMin = Math.floor(waitSeconds / 60);
            const waitSec = waitSeconds % 60;
            const delayDisplay = `${waitMin}:${String(waitSec).padStart(2, '0')}`;

            html += `
            <tr class="delay-separator-row">
                <td colspan="3" class="delay-separator-cell">
                    <div class="delay-content">
                        <span class="delay-icon">⏱</span>
                        <span class="delay-label">Czekaj</span>
                        <span class="delay-time">${delayDisplay}</span>
                        <span class="delay-unit">(min:sek)</span>
                    </div>
                </td>
            </tr>`;
        }
    });

    html += '</tbody></table>';
    container.innerHTML = html;
}

function getBadgeStatusClass(status) {
    if (status === 'sent') return 'badge-success';
    if (status === 'failed') return 'badge-failed';
    return 'badge-pending';
}

window.removeJob = async (id) => {
    if (!sdEditMode) return;
    showConfirmation("Usuwanie adresata", "Czy na pewno usunąć tego adresata?", () => {
        currentJobs = currentJobs.filter(j => j.id !== id);
        fetchSdDelays(true); // Recalculate and render
        showToast("Usunięto z listy (zapisz zmiany)", "success");
    });
};

window.updateJobEmail = async (id, newEmail) => {
    if (!sdEditMode) return;
    const job = currentJobs.find(j => j.id === id);
    if (job) job.to_email = newEmail;
};

function snapshotOriginalState() {
    sdOriginalCampaign = currentCampaign ? { ...currentCampaign } : null;
    sdOriginalJobs = (currentJobs || []).map(j => {
        const { file, isTemp, ...rest } = j;
        return { ...rest };
    });
    sdOriginalScheduledDate = scheduledDate ? new Date(scheduledDate) : null;
}

function setEditMode(enabled) {
    sdEditMode = !!enabled;

    const readOnlyEls = [
        "sd-subject", "sd-cc-emails",
        "sd-interval-minutes", "sd-interval-variance",
        "sd-duration-minutes", "sd-duration-variance"
    ]; // Editor handled separately

    readOnlyEls.forEach(id => {
        const el = document.getElementById(id);
        if (el) el.readOnly = !sdEditMode;
    });

    quillScheduledDetails.enable(sdEditMode);

    // Toggle Buttons
    document.getElementById("btn-cancel-scheduled").classList.toggle("hidden", sdEditMode);
    document.getElementById("btn-edit-scheduled").classList.toggle("hidden", sdEditMode);

    document.getElementById("btn-cancel-scheduled-edit").classList.toggle("hidden", !sdEditMode);
    document.getElementById("btn-save-scheduled-changes").classList.toggle("hidden", !sdEditMode);

    // Toggle drop area
    const dropArea = document.getElementById("sd-drop-area");
    if (dropArea) dropArea.classList.toggle("hidden", !sdEditMode);

    // Enable/Disable Calendar controls
    const calBtns = [
        "sd-inline-dp-prev-month", "sd-inline-dp-next-month",
        "sd-inline-tp-hour-up", "sd-inline-tp-hour-down",
        "sd-inline-tp-minute-up", "sd-inline-tp-minute-down"
    ];
    calBtns.forEach(id => {
        const btn = document.getElementById(id);
        if (btn) btn.disabled = !sdEditMode;
    });

    // Enable/Disable Mode Tiles
    document.querySelectorAll('.schedule-mode-tile').forEach(btn => {
        btn.disabled = !sdEditMode;
    });

    // Enable/Disable Time Presets
    document.querySelectorAll('.sd-preset').forEach(btn => {
        btn.disabled = !sdEditMode;
    });

    // Inputs for interval calculation triggers
    ['sd-interval-minutes', 'sd-interval-variance', 'sd-duration-minutes', 'sd-duration-variance'].forEach(id => {
        const el = document.getElementById(id);
        if (el) {
            const handler = () => {
                syncSdIntervalInputValue(el);
                fetchSdDelays(true);
            };
            el.onchange = sdEditMode ? handler : null;
            el.onblur = sdEditMode ? handler : null;
        }
    });

    setSdUnitSelectEnabled(sdEditMode);

    renderSdCalendar();
    updateSdTimeButtonStates();
    renderRecipients(); // Re-render to update inputs state and delete buttons
}

function enterEditMode() {
    if (sdEditMode) return;
    snapshotOriginalState();
    setEditMode(true);
}

function cancelEditMode() {
    if (!sdEditMode) return;
    setEditMode(false);
    if (!restoreFromSnapshot()) {
        loadScheduledDetails(currentId);
    }
    sdOriginalCampaign = null;
    sdOriginalJobs = [];
    sdOriginalScheduledDate = null;
}

async function saveScheduledChanges() {
    if (!sdEditMode) return;

    scheduledDate.setSeconds(0);
    scheduledDate.setMilliseconds(0);
    if (scheduledDate < getNowRoundedToMinute()) {
        showToast("Nie można ustawić czasu w przeszłości.", "warning");
        updateSdTimeButtonStates();
        return;
    }

    const bodyContent = quillScheduledDetails.root.innerHTML;
    const subject = document.getElementById("sd-subject").value;
    const cc_emails = document.getElementById("sd-cc-emails").value;

    const activeTile = document.querySelector('.schedule-mode-tile.active');
    const sendMode = activeTile ? activeTile.dataset.mode : 'at_once';

    const draftJobs = currentJobs.slice();
    const originalJobs = sdOriginalJobs && sdOriginalJobs.length ? sdOriginalJobs : [];
    const originalById = new Map(originalJobs.map(j => [j.id, j]));

    const existingJobs = draftJobs.filter(j => !j.isTemp);
    const newJobs = draftJobs.filter(j => j.isTemp);

    const deletedJobIds = originalJobs
        .filter(j => !existingJobs.some(c => c.id === j.id))
        .map(j => j.id);

    const emailUpdates = existingJobs
        .filter(j => {
            const orig = originalById.get(j.id);
            return orig && (orig.to_email || '') !== (j.to_email || '');
        })
        .map(j => ({ id: j.id, to_email: j.to_email }));

    const originalDate = sdOriginalScheduledDate
        || (currentCampaign?.scheduled_for ? new Date(currentCampaign.scheduled_for) : null);
    const wasRescheduled = Boolean(originalDate && originalDate.getTime() !== scheduledDate.getTime());

    try {
        // Update Text Content & Settings
        const formData = new FormData();
        formData.append("subject", subject);
        formData.append("body", bodyContent);
        formData.append("cc_emails", cc_emails);
        formData.append("send_mode", sendMode);

        if (sendMode === 'interval') {
            formData.append("interval_minutes", getSdIntervalBaseValue("sd-interval-minutes"));
            formData.append("interval_variance_seconds", getSdIntervalBaseValue("sd-interval-variance"));
        } else if (sendMode === 'duration') {
            formData.append("duration_minutes", getSdIntervalBaseValue("sd-duration-minutes"));
            formData.append("duration_variance_minutes", getSdIntervalBaseValue("sd-duration-variance"));
        }

        const resUpdate = await fetch(`${API_URL}/campaigns/${currentId}`, {
            method: 'PUT',
            body: formData
        });
        await ensureOk(resUpdate, "Błąd podczas aktualizacji treści");

        // Update Schedule if changed
        if (wasRescheduled) {
            const rescheduleData = new FormData();
            rescheduleData.append("start_date", scheduledDate.toISOString());
            const resReschedule = await fetch(`${API_URL}/campaigns/${currentId}/reschedule`, {
                method: 'PUT',
                body: rescheduleData
            });
            await ensureOk(resReschedule, "Błąd podczas zmiany daty");
        }

        // Apply deletions
        if (deletedJobIds.length) {
            await Promise.all(deletedJobIds.map(async jobId => {
                const res = await fetch(`${API_URL}/jobs/${jobId}`, { method: 'DELETE' });
                await ensureOk(res, "Błąd usuwania adresata");
            }));
        }

        // Apply email updates
        if (emailUpdates.length) {
            await Promise.all(emailUpdates.map(async job => {
                const emailForm = new FormData();
                emailForm.append("to_email", job.to_email);
                const res = await fetch(`${API_URL}/jobs/${job.id}`, { method: 'PUT', body: emailForm });
                await ensureOk(res, "Błąd zapisu adresu email");
            }));
        }

        // Upload new files
        if (newJobs.length) {
            const filesForm = new FormData();
            const fileEmails = {};
            let hasFiles = false;

            newJobs.forEach(job => {
                if (!job.file) return;
                hasFiles = true;
                filesForm.append('files', job.file, job.file.name);
                if (job.to_email) {
                    fileEmails[job.file.name] = job.to_email;
                }
            });

            if (hasFiles) {
                if (Object.keys(fileEmails).length) {
                    filesForm.append("file_emails", JSON.stringify(fileEmails));
                }
                const res = await fetch(`${API_URL}/campaigns/${currentId}/files`, {
                    method: 'POST',
                    body: filesForm
                });
                await ensureOk(res, "Błąd dodawania plików");
            }
        }

        // Save WYSIWYG delays
        if (cachedDelays.length > 0 && draftJobs.length > 0) {
            let serverJobs = null;
            if (newJobs.length) {
                const data = await fetchScheduledDetailsData(currentId);
                serverJobs = data.jobs || [];
            }
            await saveJobDelays(draftJobs, serverJobs);
        }

        showToast("Zapisano zmiany", "success");
        window.dispatchEvent(new CustomEvent('notifications:refresh', {
            detail: {
                reason: wasRescheduled ? 'campaign_rescheduled' : 'campaign_updated',
                campaignId: currentId
            }
        }));
        setEditMode(false);
        sdOriginalCampaign = null;
        sdOriginalJobs = [];
        sdOriginalScheduledDate = null;
        loadScheduledDetails(currentId);
    } catch (e) {
        console.error(e);
        showToast("Błąd zapisu: " + e.message, "error");
    }
}

async function fetchScheduledDetailsData(campaignId) {
    const res = await fetch(`${API_URL}/batches/${campaignId}`);
    await ensureOk(res, "Nie udało się pobrać szczegółów kampanii");
    return res.json();
}

async function saveJobDelays(draftJobs, serverJobs) {
    const jobDelays = {};
    const usedIds = new Set();
    const byFilename = new Map();

    if (serverJobs && serverJobs.length) {
        serverJobs.forEach(job => {
            const fname = job.file_path ? job.file_path.split('/').pop() : '';
            if (!fname) return;
            if (!byFilename.has(fname)) byFilename.set(fname, []);
            byFilename.get(fname).push(job);
        });
    }

    draftJobs.forEach((job, idx) => {
        const delayInfo = cachedDelays[idx];
        if (!delayInfo) return;

        let jobId = null;
        if (!job.isTemp) {
            jobId = job.id;
        } else if (serverJobs && serverJobs.length) {
            const fname = job.file?.name || (job.file_path ? job.file_path.split('/').pop() : '');
            const candidates = byFilename.get(fname) || [];
            const match = candidates.find(j => !usedIds.has(j.id));
            if (match) {
                jobId = match.id;
                usedIds.add(match.id);
            }
        }

        if (jobId) {
            jobDelays[jobId] = delayInfo.delay_seconds;
        }
    });

    if (!Object.keys(jobDelays).length) return;

    const delaysFormData = new FormData();
    delaysFormData.append("job_delays", JSON.stringify(jobDelays));

    const res = await fetch(`${API_URL}/campaigns/${currentId}/job_delays`, {
        method: 'PUT',
        body: delaysFormData
    });
    await ensureOk(res, "Błąd zapisu opóźnień");
}

async function suggestEmailsForFiles(newJobs) {
    if (!newJobs || !newJobs.length) return;
    const params = new URLSearchParams();
    newJobs.forEach(job => {
        const name = job.file?.name || job.file_path;
        if (name) params.append('filenames', name);
    });
    if (!params.toString()) return;

    try {
        const res = await fetch(`${API_URL}/parse-emails?${params.toString()}`, { method: 'POST' });
        if (!res.ok) return;
        const data = await res.json();
        newJobs.forEach(job => {
            const name = job.file?.name || job.file_path;
            if (name && data[name]) {
                job.to_email = data[name];
            }
        });
    } catch (e) {
        console.warn("Failed to suggest emails", e);
    }
}

async function ensureOk(res, fallbackMessage) {
    if (res.ok) return;
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || fallbackMessage);
}

function restoreFromSnapshot() {
    if (!sdOriginalCampaign) return false;

    currentCampaign = { ...sdOriginalCampaign };
    currentJobs = (sdOriginalJobs || []).map(j => ({ ...j }));
    cachedDelays = [];

    const subjectEl = document.getElementById("sd-subject");
    const ccEl = document.getElementById("sd-cc-emails");
    if (subjectEl) subjectEl.value = currentCampaign.subject || "";
    if (ccEl) ccEl.value = currentCampaign.cc_emails || "";
    quillScheduledDetails.root.innerHTML = currentCampaign.body || "";

    // Restore schedule date/time
    if (sdOriginalScheduledDate) {
        scheduledDate = new Date(sdOriginalScheduledDate);
    } else if (currentCampaign.scheduled_for) {
        scheduledDate = new Date(currentCampaign.scheduled_for);
    }
    renderSdCalendar();
    renderSdTime();

    // Restore mode + fields
    const mode = currentCampaign.send_mode || 'at_once';
    document.querySelectorAll('.schedule-mode-tile').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.mode === mode);
    });
    document.getElementById('sd-interval-fields').classList.toggle('hidden', mode !== 'interval');
    document.getElementById('sd-duration-fields').classList.toggle('hidden', mode !== 'duration');

    if (currentCampaign.interval_minutes) document.getElementById('sd-interval-minutes').value = currentCampaign.interval_minutes;
    if (currentCampaign.interval_variance_seconds) document.getElementById('sd-interval-variance').value = currentCampaign.interval_variance_seconds;
    if (currentCampaign.duration_minutes) document.getElementById('sd-duration-minutes').value = currentCampaign.duration_minutes;
    if (currentCampaign.duration_variance_minutes) document.getElementById('sd-duration-variance').value = currentCampaign.duration_variance_minutes;

    syncSdIntervalInputs();

    fetchSdDelays();
    return true;
}
