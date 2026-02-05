import { API_URL, escapeHTML, showToast, showConfirmation } from './utils.js';
import { updateScheduledBadge, fetchConfig } from './shared.js';

let quill;
let selectedFiles = [];
let uploadQueue = [];
let activeUploads = 0;
const MAX_PARALLEL_UPLOADS = 3;
let currentPresets = [];
let modal, presetList, saveModal;
let isActive = false;
let cleanupTasks = [];

// Inline Schedule State
let scheduledDate = new Date();

function resetScheduleDate() {
    scheduledDate = new Date();
    scheduledDate.setSeconds(0);
    scheduledDate.setMilliseconds(0);
    // Default to tomorrow 12:00
    scheduledDate.setDate(scheduledDate.getDate() + 1);
    scheduledDate.setHours(12, 0, 0, 0);
}

function addCleanup(task) {
    cleanupTasks.push(task);
}

function addGlobalListener(target, event, handler, options) {
    if (!target || !target.addEventListener) return;
    target.addEventListener(event, handler, options);
    addCleanup(() => target.removeEventListener(event, handler, options));
}

function navigateTo(url) {
    if (window.appNavigate) {
        window.appNavigate(url);
        return;
    }
    window.location.href = url;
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

export async function init() {
    isActive = true;
    selectedFiles = [];
    uploadQueue = [];
    activeUploads = 0;
    currentPresets = [];
    quill = null;
    modal = null;
    presetList = null;
    saveModal = null;
    cachedDelays = [];
    delayFetchTimeout = null;
    delayValidationState = {
        isValid: true,
        mode: null
    };
    resetScheduleDate();

    initQuill();
    setupForms();
    setupInlineSchedule();
    setupPresets();
    fetchConfig();
    updateScheduledBadge(); // still useful to show badge on nav
}

export function destroy() {
    isActive = false;
    if (delayFetchTimeout) {
        clearTimeout(delayFetchTimeout);
        delayFetchTimeout = null;
    }
    runCleanup();
}

function initQuill() {
    quill = new Quill('#editor', {
        theme: 'snow',
        placeholder: 'Napisz treść wiadomości...',
        modules: {
            toolbar: [
                [{ 'header': [1, 2, false] }],
                ['bold', 'italic', 'underline', 'strike'],
                [{ 'list': 'ordered' }, { 'list': 'bullet' }],
                ['link', 'clean']
            ]
        }
    });

    // populate datalist
    setupCCHistory();
}

async function setupCCHistory() {
    try {
        const res = await fetch(`${API_URL}/cc-history`);
        if (res.ok) {
            const emails = await res.json();
            const datalist = document.getElementById('cc-history');
            if (datalist) {
                datalist.innerHTML = emails.map(e => `<option value="${e}">`).join('');
            }
        }
    } catch (err) {
        console.error("Failed to load CC history", err);
    }
}

async function saveCCHistory(emails) {
    // Logic to save CC history is handled on backend side mostly or we can push it
    // But here we just re-fetch or rely on backend to update history from sent emails
}

/* --- Form & File Logic --- */

function getFileCountLabel(count) {
    const mod10 = count % 10;
    const mod100 = count % 100;
    if (count === 1) return 'plik';
    if (mod10 >= 2 && mod10 <= 4 && !(mod100 >= 12 && mod100 <= 14)) return 'pliki';
    return 'plików';
}

function updateFileListLabel() {
    if (!isActive) return;
    const label = document.getElementById("file-list-label");
    if (!label) return;
    const count = selectedFiles.length;
    label.textContent = `Lista Odbiorców (${count} ${getFileCountLabel(count)})`;
}

function setupForms() {
    const fileInput = document.getElementById("file-input");
    const fileListContainer = document.getElementById("file-list-container");
    const dropArea = document.getElementById("drop-area");

    updateFileListLabel();

    if (dropArea) {
        ['dragenter', 'dragover', 'dragleave', 'drop'].forEach(eventName => {
            dropArea.addEventListener(eventName, preventDefaults, false);
        });

        function preventDefaults(e) {
            e.preventDefault();
            e.stopPropagation();
        }

        ['dragenter', 'dragover'].forEach(eventName => {
            dropArea.addEventListener(eventName, highlight, false);
        });

        ['dragleave', 'drop'].forEach(eventName => {
            dropArea.addEventListener(eventName, unhighlight, false);
        });

        function highlight(e) {
            dropArea.classList.add('highlight');
        }

        function unhighlight(e) {
            dropArea.classList.remove('highlight');
        }

        dropArea.addEventListener('drop', handleDrop, false);

        function handleDrop(e) {
            const dt = e.dataTransfer;
            const files = dt.files;
            handleFiles(files);
        }
    }

    fileInput.addEventListener("change", (e) => {
        handleFiles(e.target.files);
        fileInput.value = "";
    });

    // Expose file helper to window so onclick works in generated HTML
    window.removeFile = (id) => {
        selectedFiles = selectedFiles.filter(f => f.id !== id);
        renderFileList();
    };

    window.updateFileEmail = (id, newEmail) => {
        const f = selectedFiles.find(f => f.id === id);
        if (f) f.email = newEmail;
        applySendButtonState();
    };

    document.getElementById("btn-send-campaign").addEventListener("click", () => {
        submitCampaign();
    });

}

function handleFiles(files) {
    Array.from(files).forEach(file => {
        const id = Date.now() + Math.random().toString(36).substring(7);
        const fileItem = {
            id,
            file,
            email: '',
            status: 'queued',
            progress: 0,
            uploadId: null,
            sha256: null
        };
        selectedFiles.push(fileItem);
        uploadQueue.push(fileItem);
    });

    renderFileList();
    processUploadQueue();
}

async function processUploadQueue() {
    if (!isActive) return;
    while (activeUploads < MAX_PARALLEL_UPLOADS && uploadQueue.length > 0) {
        const fileItem = uploadQueue.shift();
        startUpload(fileItem);
    }
}

function startUpload(fileItem) {
    if (!fileItem) return;
    activeUploads += 1;

    fileItem.status = 'uploading';
    fileItem.progress = 10;
    renderFileList();

    uploadSingleFile(fileItem)
        .finally(() => {
            activeUploads = Math.max(0, activeUploads - 1);
            renderFileList();
            if (isActive) {
                processUploadQueue();
            }
        });
}

async function uploadSingleFile(fileItem) {
    try {
        const formData = new FormData();
        formData.append('file', fileItem.file);
        formData.append('temp_id', fileItem.id);

        fileItem.progress = 30;
        renderFileList();

        const res = await fetch(`${API_URL}/pre-upload`, {
            method: 'POST',
            body: formData
        });

        fileItem.progress = 70;
        renderFileList();

        if (res.ok) {
            const data = await res.json();
            fileItem.email = data.email;
            fileItem.uploadId = data.upload_id;
            fileItem.sha256 = data.sha256;
            fileItem.status = 'uploaded';
            fileItem.progress = 100;
        } else {
            fileItem.status = 'error';
            fileItem.progress = 0;
        }
    } catch (err) {
        console.error('Upload error:', err);
        fileItem.status = 'error';
        fileItem.progress = 0;
    }
}

// Cached delay data
let cachedDelays = [];
let delayFetchTimeout = null;

const UNIT_LABELS = {
    hour: 'godz',
    minute: 'min',
    second: 'sek'
};

const UNIT_SECONDS = {
    hour: 3600,
    minute: 60,
    second: 1
};

const INTERVAL_INPUT_CONFIG = {
    'interval-minutes': { baseSeconds: 60, defaultUnit: 'minute', fallback: 2 },
    'interval-variance': { baseSeconds: 1, defaultUnit: 'second', fallback: 30 },
    'duration-minutes': { baseSeconds: 60, defaultUnit: 'minute', fallback: 40 },
    'duration-variance': { baseSeconds: 1, defaultUnit: 'second', fallback: 30 }
};

let delayValidationState = {
    isValid: true,
    mode: null
};

function updateDelayValidationUI(sendMode, isValid) {
    const intervalFields = document.getElementById('interval-fields');
    const durationFields = document.getElementById('duration-fields');

    intervalFields?.classList.remove('invalid');
    durationFields?.classList.remove('invalid');

    if (!isValid) {
        if (sendMode === 'interval') intervalFields?.classList.add('invalid');
        if (sendMode === 'duration') durationFields?.classList.add('invalid');
    }
}

function setDelayValidationState(isValid, sendMode) {
    delayValidationState.isValid = isValid;
    delayValidationState.mode = sendMode || null;
    updateDelayValidationUI(sendMode, isValid);
    applySendButtonState();
}

function formatUnitValue(value) {
    if (!Number.isFinite(value)) return '';
    const rounded = Math.round(value);
    if (Math.abs(value - rounded) < 1e-6) return String(rounded);
    return value.toFixed(2).replace(/\.?0+$/, '');
}

function getCurrentUnit(input) {
    const config = INTERVAL_INPUT_CONFIG[input.id];
    return input.dataset.unit || config?.defaultUnit || 'minute';
}

function updateInputConstraints(input) {
    const config = INTERVAL_INPUT_CONFIG[input.id];
    if (!config) return;

    const unit = getCurrentUnit(input);
    input.removeAttribute('min');
    input.removeAttribute('max');
    input.step = unit === 'hour' ? '0.1' : '1';
}

function setUnitSelectLabel(select, unit) {
    const label = select.querySelector('.unit-label');
    if (label) label.textContent = UNIT_LABELS[unit] || unit;
}

function setActiveUnitOption(select, unit) {
    select.querySelectorAll('.unit-select-option').forEach(option => {
        option.classList.toggle('active', option.dataset.unit === unit);
    });
}

function getBaseValueFromInput(input) {
    const config = INTERVAL_INPUT_CONFIG[input.id];
    if (!config) return parseInt(input.value || '0', 10);

    const unit = getCurrentUnit(input);
    const raw = parseFloat(input.value);
    let baseValue = Number.isFinite(raw)
        ? (raw * UNIT_SECONDS[unit]) / config.baseSeconds
        : (config.fallback || 0);

    if (config.baseSeconds !== 60) {
        baseValue = Math.round(baseValue);
    }

    return baseValue;
}

function setDisplayValueFromBase(input, baseValue) {
    const config = INTERVAL_INPUT_CONFIG[input.id];
    if (!config) return;

    const unit = getCurrentUnit(input);
    const displayValue = (baseValue * config.baseSeconds) / UNIT_SECONDS[unit];
    input.value = formatUnitValue(displayValue);
}

function syncIntervalInputValue(input) {
    const baseValue = getBaseValueFromInput(input);
    setDisplayValueFromBase(input, baseValue);
    return baseValue;
}

function setupIntervalUnitSelects(onValueChange) {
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

        const config = INTERVAL_INPUT_CONFIG[input.id];
        const defaultUnit = select.dataset.defaultUnit || config?.defaultUnit || 'minute';
        input.dataset.unit = defaultUnit;
        updateInputConstraints(input);
        setUnitSelectLabel(select, defaultUnit);
        setActiveUnitOption(select, defaultUnit);

        button.addEventListener('click', (event) => {
            event.stopPropagation();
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
                const nextUnit = option.dataset.unit;
                const baseValue = getBaseValueFromInput(input);
                input.dataset.unit = nextUnit;
                updateInputConstraints(input);
                setUnitSelectLabel(select, nextUnit);
                setActiveUnitOption(select, nextUnit);
                setDisplayValueFromBase(input, baseValue);
                closeAll();
                if (onValueChange) onValueChange();
            });
        });

        syncIntervalInputValue(input);
    });
}

function setupIntervalInputs(onValueChange) {
    Object.keys(INTERVAL_INPUT_CONFIG).forEach(id => {
        const input = document.getElementById(id);
        if (!input) return;
        const handler = () => {
            syncIntervalInputValue(input);
            if (onValueChange) onValueChange();
        };
        input.addEventListener('change', handler);
        input.addEventListener('blur', handler);
    });
}

function getIntervalBaseValue(id) {
    const input = document.getElementById(id);
    if (!input) return INTERVAL_INPUT_CONFIG[id]?.fallback ?? 0;
    return getBaseValueFromInput(input);
}

function requestDelayUpdate() {
    if (delayFetchTimeout) clearTimeout(delayFetchTimeout);
    delayFetchTimeout = setTimeout(fetchDelays, 150);
}

async function fetchDelays() {
    if (!isActive) return;
    const sendMode = document.querySelector('.schedule-mode-tile.active')?.dataset.mode || 'at_once';

    if (sendMode === 'at_once' || selectedFiles.length <= 1) {
        cachedDelays = [];
        setDelayValidationState(true, sendMode);
        renderFileListWithDelays();
        return;
    }

    const intervalMin = getIntervalBaseValue('interval-minutes');
    const intervalVariance = getIntervalBaseValue('interval-variance');
    const durationMin = getIntervalBaseValue('duration-minutes');
    const durationVariance = getIntervalBaseValue('duration-variance');

    try {
        const params = new URLSearchParams({
            file_count: selectedFiles.length,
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
            const isValid = data.is_valid !== false;
            setDelayValidationState(isValid, sendMode);
            renderFileListWithDelays();
        }
    } catch (err) {
        console.error('Failed to fetch delays:', err);
        cachedDelays = [];
        setDelayValidationState(true, sendMode);
        renderFileListWithDelays();
    }
}

function renderFileList() {
    // Render immediately with cached
    renderFileListWithDelays();
    // Then update
    requestDelayUpdate();
}

function renderFileListWithDelays() {
    if (!isActive) return;
    updateFileListLabel();
    const container = document.getElementById("file-list-container");
    if (!container) return;
    if (selectedFiles.length === 0) {
        container.innerHTML = "";
        applySendButtonState();
        return;
    }

    const sendMode = document.querySelector('.schedule-mode-tile.active')?.dataset.mode || 'at_once';
    let html = '';

    html += `<table class="file-list-table"><tbody>`;

    selectedFiles.forEach((f, idx) => {
        const tickIcon = f.status === 'uploaded'
            ? '<span style="color: #10b981; margin-left: 0.5rem;">✓</span>'
            : '';
        const uploadingClass = f.status === 'uploading' ? 'uploading' : '';
        const progressStyle = f.status === 'uploading' ? `--progress: ${f.progress}%` : '';

        html += `
        <tr id="file-${f.id}" class="${uploadingClass}" style="${progressStyle}">
            <td class="col-name">
                <div class="file-name-wrapper">
                    <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16" style="flex-shrink:0;">
                        <path d="M14 14V4.5L9.5 0H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2zM9.5 3A1.5 1.5 0 0 0 11 4.5h2V14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1h5.5v2z"/>
                    </svg>
                    <span title="${f.file.name}">${f.file.name}</span>
                    <small class="text-muted">(${(f.file.size / 1024).toFixed(1)} KB)</small>
                    ${tickIcon}
                </div>
            </td>
            <td class="col-email">
                <input type="email" class="file-email-input" value="${f.email}" placeholder="Email..." oninput="updateFileEmail('${f.id}', this.value)">
            </td>
            <td class="col-action">
                <button type="button" class="btn-icon-remove" onclick="removeFile('${f.id}')" title="Usuń plik">
                    <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
                    </svg>
                </button>
            </td>
        </tr>`;

        if (sendMode !== 'at_once' && idx < selectedFiles.length - 1) {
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

    html += `</tbody></table>`;
    container.innerHTML = html;
    applySendButtonState();
}


/* --- Inline Schedule Panel Logic --- */

function getNowRoundedToMinute() {
    const now = new Date();
    now.setSeconds(0);
    now.setMilliseconds(0);
    return now;
}

function getScheduleDayKey(date) {
    return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function syncNowPresetState() {
    const timeSection = document.getElementById('schedule-time-section');
    if (!timeSection) return;

    const nowBtn = timeSection.querySelector('.time-preset-btn[data-time="now"]');
    if (!nowBtn) return;

    const nowRounded = getNowRoundedToMinute();
    const isToday = scheduledDate.getFullYear() === nowRounded.getFullYear()
        && scheduledDate.getMonth() === nowRounded.getMonth()
        && scheduledDate.getDate() === nowRounded.getDate();

    const isNowMinute = isToday
        && scheduledDate.getHours() === nowRounded.getHours()
        && scheduledDate.getMinutes() === nowRounded.getMinutes();

    if (!isNowMinute) return;

    timeSection.querySelectorAll('.time-preset-btn').forEach(b => b.classList.remove('active'));
    nowBtn.classList.add('active');
}

function updateInlineTimeButtonStates() {
    const hourDownBtn = document.getElementById('inline-tp-hour-down');
    const minuteDownBtn = document.getElementById('inline-tp-minute-down');
    if (!hourDownBtn || !minuteDownBtn) return;

    const min = getNowRoundedToMinute();

    const base = new Date(scheduledDate);
    base.setSeconds(0);
    base.setMilliseconds(0);

    const hourCandidate = new Date(base);
    hourCandidate.setHours(hourCandidate.getHours() - 1);

    const minuteCandidate = new Date(base);
    minuteCandidate.setMinutes(minuteCandidate.getMinutes() - 1);

    hourDownBtn.disabled = hourCandidate < min;
    minuteDownBtn.disabled = minuteCandidate < min;
}

function setupInlineSchedule() {
    const applyScheduleSpacing = () => {
        const card = document.querySelector('#view-new-campaign .schedule-panel-card');
        const content = document.querySelector('#view-new-campaign .schedule-panel-content');
        const modeSection = document.querySelector('#view-new-campaign .schedule-mode-section');
        const actions = document.querySelector('#view-new-campaign .schedule-panel-actions');
        const intervalFields = document.getElementById('interval-fields');
        const durationFields = document.getElementById('duration-fields');
        if (!card || !content || !modeSection || !actions || !intervalFields || !durationFields) return;

        const intervalHidden = intervalFields.classList.contains('hidden');
        const durationHidden = durationFields.classList.contains('hidden');
        const previousVisibility = card.style.visibility;
        card.style.visibility = 'hidden';

        const setFieldsVisible = (showInterval) => {
            intervalFields.classList.toggle('hidden', !showInterval);
            durationFields.classList.toggle('hidden', showInterval);
        };

        card.style.setProperty('--schedule-gap', '0px');
        modeSection.style.minHeight = '';

        setFieldsVisible(true);
        const intervalHeight = modeSection.offsetHeight;

        setFieldsVisible(false);
        const durationHeight = modeSection.offsetHeight;

        const useInterval = intervalHeight >= durationHeight;
        const modeHeight = Math.max(intervalHeight, durationHeight);
        setFieldsVisible(useInterval);

        const isVisible = (el) => !el.classList.contains('hidden') && getComputedStyle(el).display !== 'none';
        const countGaps = (container) => {
            const visibleChildren = Array.from(container.children).filter(isVisible);
            return Math.max(0, visibleChildren.length - 1);
        };

        const gapCount = countGaps(card)
            + countGaps(content)
            + Array.from(content.children).filter(isVisible).reduce((sum, section) => sum + countGaps(section), 0)
            + countGaps(modeSection);

        const cardStyles = getComputedStyle(card);
        const paddingTop = parseFloat(cardStyles.paddingTop) || 0;
        const paddingBottom = parseFloat(cardStyles.paddingBottom) || 0;
        const availableHeight = card.clientHeight - paddingTop - paddingBottom;

        const totalBaseHeight = content.offsetHeight + modeHeight + actions.offsetHeight;
        let scheduleGap = gapCount > 0 ? (availableHeight - totalBaseHeight) / gapCount : 0;
        if (!Number.isFinite(scheduleGap) || scheduleGap < 0) scheduleGap = 0;

        card.style.setProperty('--schedule-gap', `${scheduleGap}px`);

        const modeGapCount = countGaps(modeSection);
        if (modeHeight) {
            modeSection.style.minHeight = `${modeHeight + scheduleGap * modeGapCount}px`;
        }

        if (intervalHidden) {
            intervalFields.classList.add('hidden');
        } else {
            intervalFields.classList.remove('hidden');
        }
        if (durationHidden) {
            durationFields.classList.add('hidden');
        } else {
            durationFields.classList.remove('hidden');
        }

        card.style.visibility = previousVisibility;
    };

    renderInlineCalendar();
    renderInlineTime();

    // Month Navigation
    document.getElementById('inline-dp-prev-month').addEventListener('click', () => {
        scheduledDate.setMonth(scheduledDate.getMonth() - 1);
        renderInlineCalendar();
        applyScheduleSpacing();
        updateSendButtonLabel();
    });
    document.getElementById('inline-dp-next-month').addEventListener('click', () => {
        scheduledDate.setMonth(scheduledDate.getMonth() + 1);
        renderInlineCalendar();
        applyScheduleSpacing();
        updateSendButtonLabel();
    });

    // Time Navigation
    document.getElementById('inline-tp-hour-up').addEventListener('click', () => adjustTime('hour', 1));
    document.getElementById('inline-tp-hour-down').addEventListener('click', () => adjustTime('hour', -1));
    document.getElementById('inline-tp-minute-up').addEventListener('click', () => adjustTime('minute', 1));
    document.getElementById('inline-tp-minute-down').addEventListener('click', () => adjustTime('minute', -1));

    document.getElementById('inline-tp-hour').addEventListener('change', (e) => setTimeInput('hour', e.target.value));
    document.getElementById('inline-tp-minute').addEventListener('change', (e) => setTimeInput('minute', e.target.value));

    // Time Presets
    document.querySelectorAll('.time-preset-btn').forEach(btn => {
        btn.onclick = () => selectTimePreset(btn);
    });

    renderInlineCalendar();
    renderInlineTime();

    // Default to Now - find button with data-time="now"
    const nowBtn = document.querySelector('.time-preset-btn[data-time="now"]');
    if (nowBtn) selectTimePreset(nowBtn);

    // Send Mode Tiles
    const tiles = document.querySelectorAll('.schedule-mode-tile');
    tiles.forEach(t => {
        t.addEventListener('click', () => {
            tiles.forEach(x => x.classList.remove('active'));
            t.classList.add('active');
            const mode = t.dataset.mode;
            document.getElementById('interval-fields').classList.toggle('hidden', mode !== 'interval');
            document.getElementById('duration-fields').classList.toggle('hidden', mode !== 'duration');
            renderFileList(); // Update delays
        });
    });

    setupIntervalUnitSelects(renderFileList);
    setupIntervalInputs(renderFileList);

    applyScheduleSpacing();
    window.addEventListener('resize', applyScheduleSpacing);
    updateSendButtonLabel();
}

function adjustTime(unit, delta) {
    const min = getNowRoundedToMinute();
    const candidate = new Date(scheduledDate);
    candidate.setSeconds(0);
    candidate.setMilliseconds(0);
    if (unit === 'hour') candidate.setHours(candidate.getHours() + delta);
    else candidate.setMinutes(candidate.getMinutes() + delta);
    candidate.setSeconds(0);
    candidate.setMilliseconds(0);

    if (delta < 0 && candidate < min) {
        updateSendButtonLabel();
        return;
    }

    const timeSection = document.getElementById('schedule-time-section');
    timeSection?.querySelectorAll('.time-preset-btn').forEach(b => b.classList.remove('active'));
    const beforeDayKey = getScheduleDayKey(scheduledDate);
    if (unit === 'hour') {
        scheduledDate.setHours(scheduledDate.getHours() + delta);
    } else {
        scheduledDate.setMinutes(scheduledDate.getMinutes() + delta);
    }
    scheduledDate.setSeconds(0);
    scheduledDate.setMilliseconds(0);
    if (getScheduleDayKey(scheduledDate) !== beforeDayKey) {
        renderInlineCalendar();
    }
    renderInlineTime();
    updateSendButtonLabel();
}

function setTimeInput(unit, val) {
    const timeSection = document.getElementById('schedule-time-section');
    timeSection?.querySelectorAll('.time-preset-btn').forEach(b => b.classList.remove('active'));
    let v = parseInt(val);
    if (isNaN(v)) return;
    const beforeDayKey = getScheduleDayKey(scheduledDate);
    if (unit === 'hour') {
        v = Math.max(0, Math.min(23, v));
        scheduledDate.setHours(v);
    } else {
        v = Math.max(0, Math.min(59, v));
        scheduledDate.setMinutes(v);
    }
    scheduledDate.setSeconds(0);
    scheduledDate.setMilliseconds(0);
    if (getScheduleDayKey(scheduledDate) !== beforeDayKey) {
        renderInlineCalendar();
    }
    renderInlineTime();
    updateSendButtonLabel();
}

function selectTimePreset(btn) {
    if (!btn) return;
    const timeSection = document.getElementById('schedule-time-section');
    timeSection?.querySelectorAll('.time-preset-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');

    const mode = btn.dataset.time;
    if (mode === 'now') {
        scheduledDate = new Date();
    } else {
        const [h, m] = mode.split(':').map(Number);
        // Use current scheduled date but set time
        scheduledDate.setHours(h, m, 0, 0);

        // If the selected time has passed for today, maybe user means tomorrow? 
        // Current behavior: just set time on selected day. User can change date in calendar.
    }
    scheduledDate.setSeconds(0);
    scheduledDate.setMilliseconds(0);

    renderInlineCalendar();
    renderInlineTime();
    updateSendButtonLabel();
}

function renderInlineTime() {
    const h = String(scheduledDate.getHours()).padStart(2, '0');
    const m = String(scheduledDate.getMinutes()).padStart(2, '0');
    document.getElementById('inline-tp-hour').value = h;
    document.getElementById('inline-tp-minute').value = m;
}

function renderInlineCalendar() {
    const grid = document.getElementById('inline-dp-days-grid');
    const title = document.getElementById('inline-dp-month-year');

    // Polish month names
    const monthNames = ["Styczeń", "Luty", "Marzec", "Kwiecień", "Maj", "Czerwiec", "Lipiec", "Sierpień", "Wrzesień", "Październik", "Listopad", "Grudzień"];

    title.innerText = `${monthNames[scheduledDate.getMonth()]} ${scheduledDate.getFullYear()}`;
    grid.innerHTML = "";

    const year = scheduledDate.getFullYear();
    const month = scheduledDate.getMonth();

    const firstDay = new Date(year, month, 1).getDay(); // 0=Sun
    // Shift so Mon=0, Sun=6
    const startOffset = (firstDay === 0 ? 6 : firstDay - 1);
    const daysInMonth = new Date(year, month + 1, 0).getDate();

    // Empty cells
    for (let i = 0; i < startOffset; i++) {
        const d = document.createElement('div');
        d.className = 'datepicker-day empty';
        grid.appendChild(d);
    }

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    for (let i = 1; i <= daysInMonth; i++) {
        const d = document.createElement('div');
        d.className = 'datepicker-day';
        d.innerText = i;

        const current = new Date(year, month, i);
        const isPast = current < today;
        if (current.getTime() === new Date(scheduledDate.getFullYear(), scheduledDate.getMonth(), scheduledDate.getDate()).getTime()) {
            d.classList.add('selected');
        }

        // Mark today
        if (current.getTime() === today.getTime()) {
            d.classList.add('today');
        }

        if (isPast) {
            d.classList.add('disabled');
        } else {
            d.onclick = () => {
                scheduledDate.setFullYear(year);
                scheduledDate.setMonth(month);
                scheduledDate.setDate(i);

                // If selected date is NOT today, uncheck "Now"
                const now = new Date();
                const isToday = scheduledDate.getDate() === now.getDate() &&
                    scheduledDate.getMonth() === now.getMonth() &&
                    scheduledDate.getFullYear() === now.getFullYear();

                if (!isToday) {
                    document.getElementById('schedule-time-section')
                        ?.querySelector('.time-preset-btn[data-time="now"]')
                        ?.classList.remove('active');
                }

                renderInlineCalendar();
                updateSendButtonLabel();
            };
        }
        grid.appendChild(d);
    }
}

function isNowPresetActive() {
    const timeSection = document.getElementById('schedule-time-section');
    return timeSection?.querySelector('.time-preset-btn[data-time="now"]')?.classList.contains('active') ?? false;
}

function validateScheduleDateTime() {
    const dateSection = document.getElementById('schedule-date-section');
    const timePicker = document.querySelector('#schedule-time-section .inline-timepicker');

    if (!dateSection || !timePicker) return true;

    const now = new Date();
    const nowRounded = getNowRoundedToMinute();
    const nowPresetActive = isNowPresetActive();

    let dateInvalid = false;
    let timeInvalid = false;

    if (!nowPresetActive) {
        const selectedDay = new Date(
            scheduledDate.getFullYear(),
            scheduledDate.getMonth(),
            scheduledDate.getDate()
        );
        const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

        if (selectedDay < today) {
            dateInvalid = true;
        } else if (selectedDay.getTime() === today.getTime() && scheduledDate < nowRounded) {
            timeInvalid = true;
        }
    }

    dateSection.classList.toggle('invalid', dateInvalid);
    timePicker.classList.toggle('invalid', timeInvalid);

    return !(dateInvalid || timeInvalid);
}

function isValidEmail(value) {
    if (!value) return false;
    const trimmed = String(value).trim();
    if (!trimmed) return false;
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
}

function areFileEmailsValid() {
    return selectedFiles.every(file => isValidEmail(file.email));
}

function applySendButtonState() {
    const btn = document.getElementById('btn-send-campaign');
    if (!btn) return true;

    const scheduleValid = validateScheduleDateTime();
    const emailsValid = areFileEmailsValid();
    const uploadsReady = selectedFiles.length > 0 && selectedFiles.every(f => f.status === 'uploaded');
    const isValid = scheduleValid && delayValidationState.isValid && emailsValid && uploadsReady;

    btn.disabled = !isValid;
    btn.setAttribute('aria-disabled', String(!isValid));

    return isValid;
}

function updateSendButtonLabel() {
    const btn = document.getElementById('btn-send-campaign');
    if (!btn) return;
    const now = new Date();
    // Allow small margin (e.g. 1 min) to treat as "now" if close
    if (scheduledDate <= new Date(now.getTime() + 60000)) {
        btn.innerHTML = 'Wyślij teraz';
        btn.classList.remove('btn-scheduled');
    } else {
        btn.innerHTML = 'Zaplanuj wysyłkę';
        btn.classList.add('btn-scheduled');
    }

    syncNowPresetState();
    updateInlineTimeButtonStates();
    applySendButtonState();
}


/* --- Submit Logic --- */

async function submitCampaign() {
    const subject = document.querySelector('input[name="subject"]').value;
    const ccEmails = document.querySelector('input[name="cc_emails"]').value;
    const body = quill.root.innerHTML;

    if (!subject || quill.getText().trim().length === 0) {
        showToast("Uzupełnij temat i treść.", "warning");
        return;
    }

    if (selectedFiles.length === 0) {
        showToast("Dodaj przynajmniej jeden plik.", "warning");
        return;
    }

    const formData = new FormData();
    formData.append("subject", subject);
    formData.append("cc_emails", ccEmails);
    formData.append("body", body);

    // Schedule
    // Check if "now"
    const now = new Date();
    if (scheduledDate > new Date(now.getTime() + 60000)) {
        formData.append("scheduled_for", scheduledDate.toISOString());
    }

    // Send Mode
    const sendMode = document.querySelector('.schedule-mode-tile.active')?.dataset.mode || 'at_once';
    formData.append("send_mode", sendMode);

    if (sendMode === 'interval') {
        const min = getIntervalBaseValue('interval-minutes');
        const vari = getIntervalBaseValue('interval-variance');
        formData.append("interval_minutes", min);
        formData.append("interval_variance_seconds", vari);
    } else if (sendMode === 'duration') {
        const min = getIntervalBaseValue('duration-minutes');
        const vari = getIntervalBaseValue('duration-variance');
        formData.append("duration_minutes", min);
        formData.append("duration_variance_minutes", vari);
    }

    const notUploaded = selectedFiles.filter(f => !f.uploadId);
    if (notUploaded.length) {
        showToast("Poczekaj, aż pliki się wgrają.", "warning");
        return;
    }

    const fileEmails = {};
    const fileDelays = {};
    const preuploadedFiles = [];

    selectedFiles.forEach((f, idx) => {
        fileEmails[f.file.name] = f.email;

        // WYSIWYG Scheduling
        if (cachedDelays[idx]) {
            fileDelays[f.file.name] = cachedDelays[idx].delay_seconds;
        }

        const preFile = {
            upload_id: f.uploadId,
            filename: f.file.name,
            email: f.email
        };
        if (cachedDelays[idx]) {
            preFile.delay_seconds = cachedDelays[idx].delay_seconds;
        }
        preuploadedFiles.push(preFile);
    });

    formData.append("file_emails", JSON.stringify(fileEmails));
    formData.append("file_delays", JSON.stringify(fileDelays));
    formData.append("preuploaded_files", JSON.stringify(preuploadedFiles));

    try {
        const res = await fetch(`${API_URL}/batches`, {
            method: "POST",
            body: formData
        });

        if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.detail || "Server error");
        }

        const data = await res.json();

        showToast("Zadanie zostało utworzone.", "success");
        window.dispatchEvent(new CustomEvent('notifications:refresh', {
            detail: { reason: 'campaign_created', campaignId: data.campaign_id }
        }));

        // Redirect
        navigateTo(`campaign_details.html?id=${data.campaign_id}`);

    } catch (err) {
        console.error(err);
        showToast("Błąd: " + err.message, "error");
    }
}


/* --- Preset Logic --- */

function setupPresets() {
    modal = document.getElementById("preset-modal");
    presetList = document.getElementById("preset-list");
    saveModal = document.getElementById("save-modal");

    const closeModal = document.querySelector(".close-modal");
    if (closeModal) closeModal.onclick = () => modal.classList.add("hidden");

    const closeSaveModal = document.querySelector(".close-save-modal");
    if (closeSaveModal) closeSaveModal.onclick = () => saveModal.classList.add("hidden");

    addGlobalListener(window, 'click', (e) => {
        if (e.target == modal) modal.classList.add("hidden");
        if (e.target == saveModal) saveModal.classList.add("hidden");
    });

    document.getElementById("btn-load-preset").onclick = openPresetModal;
    document.getElementById("btn-save-preset").onclick = openSaveModal;
    document.getElementById("btn-confirm-save").onclick = savePreset;
}

async function loadPresets() {
    try {
        const res = await fetch(`${API_URL}/presets`);
        const presets = await res.json();
        currentPresets = presets;

        if (presets.length === 0) {
            presetList.innerHTML = "<p>Brak zapisanych szablonów.</p>";
            return;
        }

        presetList.innerHTML = presets.map(p => `
            <div class="list-group-item">
                <div onclick="selectPreset(${p.id})" style="flex:1; cursor:pointer;">
                    <strong>${escapeHTML(p.name)}</strong><br/>
                    <small>${escapeHTML(p.subject)}</small>
                </div>
                <button onclick="deletePreset(${p.id})" style="background:none;border:none;cursor:pointer;">🗑</button>
            </div>
        `).join("");

    } catch (err) {
        console.error(err);
    }
}

function openPresetModal() {
    modal.classList.remove("hidden");
    loadPresets();
}

function openSaveModal() {
    saveModal.classList.remove("hidden");
    document.getElementById("preset-name-input").value = "";
}

window.selectPreset = (id) => {
    const p = currentPresets.find(x => x.id === id);
    if (p) {
        document.querySelector('input[name="subject"]').value = p.subject;
        document.querySelector('input[name="cc_emails"]').value = p.cc_emails || '';
        quill.root.innerHTML = p.body;
        modal.classList.add("hidden");
    }
}

window.deletePreset = (id) => {
    showConfirmation("Usuwanie", "Czy usunąć ten szablon?", async () => {
        try {
            await fetch(`${API_URL}/presets/${id}`, { method: 'DELETE' });
            loadPresets();
        } catch (e) { console.error(e); }
    });
}

async function savePreset() {
    const name = document.getElementById("preset-name-input").value;
    if (!name) { showToast("Podaj nazwę", "warning"); return; }

    const subject = document.querySelector('input[name="subject"]').value;
    const body = quill.root.innerHTML;
    const cc = document.querySelector('input[name="cc_emails"]').value;

    try {
        const res = await fetch(`${API_URL}/presets`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name, subject, body, cc_emails: cc })
        });
        if (res.ok) {
            showToast("Zapisano", "success");
            saveModal.classList.add("hidden");
        }
    } catch (e) {
        console.error(e);
    }
}
