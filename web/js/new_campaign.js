import { API_URL, escapeHTML, showToast, showConfirmation } from './utils.js';
import { updateScheduledBadge, fetchConfig } from './shared.js';

let quill;
let selectedFiles = [];
let uploadQueue = [];
let isUploading = false;
let currentPresets = [];
let modal, presetList, saveModal;

// Inline Schedule State
let scheduledDate = new Date();
scheduledDate.setSeconds(0);
scheduledDate.setMilliseconds(0);
// Default to tomorrow 12:00
scheduledDate.setDate(scheduledDate.getDate() + 1);
scheduledDate.setHours(12, 0, 0, 0);

// Init
document.addEventListener("DOMContentLoaded", () => {
    initQuill();
    setupForms();
    setupInlineSchedule();
    setupPresets();
    fetchConfig();
    updateScheduledBadge(); // still useful to show badge on nav
});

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

function setupForms() {
    const fileInput = document.getElementById("file-input");
    const fileListContainer = document.getElementById("file-list-container");
    const dropArea = document.getElementById("drop-area");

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
            path: null,
            sha256: null
        };
        selectedFiles.push(fileItem);
        uploadQueue.push(fileItem);
    });

    renderFileList();
    processUploadQueue();
}

async function processUploadQueue() {
    if (isUploading || uploadQueue.length === 0) return;

    isUploading = true;

    while (uploadQueue.length > 0) {
        const fileItem = uploadQueue.shift();

        fileItem.status = 'uploading';
        fileItem.progress = 10;
        renderFileList();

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
                fileItem.path = data.path;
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

        renderFileList();
        await new Promise(resolve => setTimeout(resolve, 100));
    }

    isUploading = false;
}

// Cached delay data
let cachedDelays = [];
let delayFetchTimeout = null;

function requestDelayUpdate() {
    if (delayFetchTimeout) clearTimeout(delayFetchTimeout);
    delayFetchTimeout = setTimeout(fetchDelays, 150);
}

async function fetchDelays() {
    const sendMode = document.querySelector('.schedule-mode-tile.active')?.dataset.mode || 'at_once';
    const container = document.getElementById("file-list-container");

    if (sendMode === 'at_once' || selectedFiles.length <= 1) {
        cachedDelays = [];
        renderFileListWithDelays();
        return;
    }

    const intervalMin = parseInt(document.getElementById('interval-minutes')?.value || 2);
    const intervalVariance = parseInt(document.getElementById('interval-variance')?.value || 30);
    const durationMin = parseInt(document.getElementById('duration-minutes')?.value || 40);
    const durationVariance = parseInt(document.getElementById('duration-variance')?.value || 30);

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
            renderFileListWithDelays();
        }
    } catch (err) {
        console.error('Failed to fetch delays:', err);
        cachedDelays = [];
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
    const container = document.getElementById("file-list-container");
    if (selectedFiles.length === 0) {
        container.innerHTML = "";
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
                <input type="email" class="file-email-input" value="${f.email}" placeholder="Email..." onchange="updateFileEmail('${f.id}', this.value)">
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
}


/* --- Inline Schedule Panel Logic --- */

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
    });
    document.getElementById('inline-dp-next-month').addEventListener('click', () => {
        scheduledDate.setMonth(scheduledDate.getMonth() + 1);
        renderInlineCalendar();
        applyScheduleSpacing();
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

    // Inputs for interval
    ['interval-minutes', 'interval-variance', 'duration-minutes', 'duration-variance'].forEach(id => {
        document.getElementById(id).addEventListener('change', renderFileList);
    });

    applyScheduleSpacing();
    window.addEventListener('resize', applyScheduleSpacing);
    updateSendButtonLabel();
}

function adjustTime(unit, delta) {
    document.querySelectorAll('.time-preset-btn').forEach(b => b.classList.remove('active'));
    if (unit === 'hour') {
        scheduledDate.setHours(scheduledDate.getHours() + delta);
    } else {
        scheduledDate.setMinutes(scheduledDate.getMinutes() + delta);
    }
    renderInlineTime();
    updateSendButtonLabel();
}

function setTimeInput(unit, val) {
    document.querySelectorAll('.time-preset-btn').forEach(b => b.classList.remove('active'));
    let v = parseInt(val);
    if (isNaN(v)) return;
    if (unit === 'hour') {
        scheduledDate.setHours(v);
    } else {
        scheduledDate.setMinutes(v);
    }
    renderInlineTime();
    updateSendButtonLabel();
}

function selectTimePreset(btn) {
    if (!btn) return;
    document.querySelectorAll('.time-preset-btn').forEach(b => b.classList.remove('active'));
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
        if (current.getTime() === new Date(scheduledDate.getFullYear(), scheduledDate.getMonth(), scheduledDate.getDate()).getTime()) {
            d.classList.add('selected');
        }

        // Mark today
        if (current.getTime() === today.getTime()) {
            d.classList.add('today');
        }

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
                document.querySelector('.time-preset-btn[data-time="now"]')?.classList.remove('active');
            }

            renderInlineCalendar();
            updateSendButtonLabel();
        };
        grid.appendChild(d);
    }
}

function updateSendButtonLabel() {
    const btn = document.getElementById('btn-send-campaign');
    const now = new Date();
    // Allow small margin (e.g. 1 min) to treat as "now" if close
    if (scheduledDate <= new Date(now.getTime() + 60000)) {
        btn.innerHTML = 'Wyślij teraz';
        btn.classList.remove('btn-scheduled');
    } else {
        btn.innerHTML = 'Zaplanuj wysyłkę';
        btn.classList.add('btn-scheduled');
    }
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
        const min = document.getElementById('interval-minutes').value;
        const vari = document.getElementById('interval-variance').value;
        formData.append("interval_minutes", min);
        formData.append("interval_variance_seconds", vari);
    } else if (sendMode === 'duration') {
        const min = document.getElementById('duration-minutes').value;
        const vari = document.getElementById('duration-variance').value;
        formData.append("duration_minutes", min);
        formData.append("duration_variance_minutes", 0); // Assuming simplified for now or field name mismatch
        formData.append("duration_variance_seconds", vari);
    }

    const fileEmails = {};
    const fileDelays = {};

    selectedFiles.forEach((f, idx) => {
        formData.append("files", f.file);
        fileEmails[f.file.name] = f.email;

        // WYSIWYG Scheduling
        if (cachedDelays[idx]) {
            fileDelays[f.file.name] = cachedDelays[idx].delay_seconds;
        }
    });

    formData.append("file_emails", JSON.stringify(fileEmails));
    formData.append("file_delays", JSON.stringify(fileDelays));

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

        // Redirect
        if (data.status === 'scheduled') {
            window.location.href = 'scheduled.html';
        } else {
            window.location.href = `campaign_details.html?id=${data.campaign_id}`;
        }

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

    window.onclick = (e) => {
        if (e.target == modal) modal.classList.add("hidden");
        if (e.target == saveModal) saveModal.classList.add("hidden");
    }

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
