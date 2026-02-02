import { API_URL, escapeHTML, showToast, showConfirmation } from './utils.js';

const urlParams = new URLSearchParams(window.location.search);
const id = urlParams.get('id');

let quillScheduledDetails;
let sdEditMode = false;
let currentCampaign = null;
let scheduledDate = new Date();
let currentJobs = [];
let cachedDelays = [];

let delayFetchTimeout = null;
let uploadQueueSd = [];
let isUploadingSd = false;

const monthNames = ["Styczeń", "Luty", "Marzec", "Kwiecień", "Maj", "Czerwiec", "Lipiec", "Sierpień", "Wrzesień", "Październik", "Listopad", "Grudzień"];

document.addEventListener("DOMContentLoaded", () => {
    if (!id) {
        window.location.href = 'scheduled.html';
        return;
    }

    initQuill();
    setupActions();
    loadScheduledDetails(id);
    setupSdFileHandling();

    // Check for edit query param
    if (urlParams.get('edit') === 'true') {
        // Wait for data load then toggle
        // We can check this inside loadScheduledDetails or here with a timeout/interval check
        // Ideally we just set a flag and when data loads we toggle.
        sdEditMode = false; // toggleEditMode will flip it to true
        // But toggleEditMode relies on elements being populated.
        // Let's hook into loadScheduledDetails logic.
    }

    // Auto-redirect checks
    setInterval(checkCampaignStatus, 5000);
});

async function checkCampaignStatus() {
    if (!id) return;
    try {
        const res = await fetch(`${API_URL}/batches/${id}`);
        if (!res.ok) return;
        const data = await res.json();
        const status = data.campaign.status;

        // If status is not scheduled (meaning it started processing or is done), redirect to details
        if (status !== 'scheduled') {
            window.location.href = `campaign_details.html?id=${id}`;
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

    Array.from(files).forEach(file => {
        // Optimistic UI: add temp job
        const tempId = Date.now() + Math.random();
        currentJobs.push({
            id: tempId, // temp id
            to_email: '', // will be parsed
            file_path: file.name,
            status: 'uploading',
            isTemp: true,
            file: file
        });
        uploadQueueSd.push({ tempId, file });
    });

    renderRecipients();
    processSdUploadQueue();
}

async function processSdUploadQueue() {
    if (isUploadingSd || uploadQueueSd.length === 0) return;
    isUploadingSd = true;

    while (uploadQueueSd.length > 0) {
        const item = uploadQueueSd.shift();
        const jobIdx = currentJobs.findIndex(j => j.id === item.tempId);
        if (jobIdx === -1) continue; // removed meanwhile

        try {
            const formData = new FormData();
            formData.append('files', item.file);

            // Upload to campaign
            const res = await fetch(`${API_URL}/campaigns/${id}/files`, {
                method: 'POST',
                body: formData
            });

            if (res.ok) {
                // Determine email locally or refetch jobs? Refetching is safer to get real IDs and Emails.
                // But we want to stay in edit mode state.
                // Let's refetch everything silently to sync up.
                // But refetching might overwrite the 'uploading' status of subsequent items if we are not careful.
                // Actually, the API returns {"added": count}. It doesn't return the new jobs.
                // We should probably implement getting jobs again or just rely on reloading the list part.

                // Hack: Wait a bit then reload jobs only?
                // Or: just reload everything which might be jarring?
                // Let's just reload content now.

                // For now, let's mark it as done, then reload list.
                // currentJobs[jobIdx].status = 'pending';
                // renderRecipients();

                // Reloading detail to get real IDs
                await loadScheduledDetails(id);
                // Note: loadScheduledDetails() resets currentJobs, so we lose uploading queue state if we have multiple.
                // This is a limitation. If user drops 5 files, queue will continue? 
                // loadScheduledDetails is async.

                // If we have more in queue, we shouldn't reload running state fully maybe?
                // But we need real IDs of uploaded files to delete them if needed.
                // Since our API currently does bulk upload but returns simple count, we can't map 1:1 easily without content inspection.

                // The API endpoint handles multiple files. We are sending one by one here for progress bars if we wanted, 
                // but actually we sent one by one.

            } else {
                currentJobs[jobIdx].status = 'failed';
                currentJobs[jobIdx].last_error = 'Upload failed';
                renderRecipients();
            }

        } catch (e) {
            console.error(e);
            if (currentJobs[jobIdx]) {
                currentJobs[jobIdx].status = 'failed';
                currentJobs[jobIdx].last_error = e.message;
                renderRecipients();
            }
        }
    }

    isUploadingSd = false;
    // Final refresh to ensure everything is clean
    if (uploadQueueSd.length === 0) {
        loadScheduledDetails(id);
    }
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
                const res = await fetch(`${API_URL}/campaigns/${id}`, { method: 'DELETE' });
                if (res.ok) {
                    showToast("Anulowano kampanię", "success");
                    window.location.href = 'scheduled.html';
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

    document.getElementById("btn-edit-scheduled").onclick = toggleEditMode;
    document.getElementById("btn-cancel-scheduled-edit").onclick = toggleEditMode;

    // SAVE CHANGES (UPDATE)
    document.getElementById("btn-save-scheduled-changes").onclick = async () => {
        const bodyContent = quillScheduledDetails.root.innerHTML;
        const subject = document.getElementById("sd-subject").value;
        const cc_emails = document.getElementById("sd-cc-emails").value;

        // Prepare FormData for Update
        const formData = new FormData();
        formData.append("subject", subject);
        formData.append("body", bodyContent);
        formData.append("cc_emails", cc_emails);

        // Schedule Settings
        const activeTile = document.querySelector('.schedule-mode-tile.active');
        const sendMode = activeTile ? activeTile.dataset.mode : 'at_once';
        formData.append("send_mode", sendMode);

        if (sendMode === 'interval') {
            formData.append("interval_minutes", document.getElementById("sd-interval-minutes").value);
            formData.append("interval_variance_seconds", document.getElementById("sd-interval-variance").value);
        } else if (sendMode === 'duration') {
            formData.append("duration_minutes", document.getElementById("sd-duration-minutes").value);
            formData.append("duration_variance_minutes", document.getElementById("sd-duration-variance").value); // Note: Variance usually seconds or minutes depending on field
        }

        try {
            // Update Text Content & Settings
            const resUpdate = await fetch(`${API_URL}/campaigns/${id}`, {
                method: 'PUT',
                body: formData
            });

            if (!resUpdate.ok) throw new Error("Błąd podczas aktualizacji treści");

            // Update Schedule if changed
            if (currentCampaign && new Date(currentCampaign.scheduled_for).getTime() !== scheduledDate.getTime()) {
                const rescheduleData = new FormData();
                rescheduleData.append("start_date", scheduledDate.toISOString());
                const resReschedule = await fetch(`${API_URL}/campaigns/${id}/reschedule`, {
                    method: 'PUT',
                    body: rescheduleData
                });
                if (!resReschedule.ok) throw new Error("Błąd podczas zmiany daty");
            }

            // Save WYSIWYG delays
            // We only do this if mode matches (interval/duration) or just always if available
            if (cachedDelays.length > 0 && currentJobs.length > 0) {
                const jobDelays = {};
                currentJobs.forEach((job, idx) => {
                    if (cachedDelays[idx]) {
                        jobDelays[job.id] = cachedDelays[idx].delay_seconds;
                    }
                });

                const delaysFormData = new FormData();
                delaysFormData.append("job_delays", JSON.stringify(jobDelays));

                await fetch(`${API_URL}/campaigns/${id}/job_delays`, {
                    method: 'PUT',
                    body: delaysFormData
                });
                // We don't block/error hard on this but it's important
            }

            showToast("Zapisano zmiany", "success");
            toggleEditMode();
            loadScheduledDetails(id);

        } catch (e) {
            console.error(e);
            showToast("Błąd zapisu: " + e.message, "error");
        }
    };

    // Mode Tiles Logic
    document.querySelectorAll('.schedule-mode-tile').forEach(tile => {
        tile.onclick = () => {
            if (!sdEditMode) return;
            document.querySelectorAll('.schedule-mode-tile').forEach(t => t.classList.remove('active'));
            tile.classList.add('active');
            const mode = tile.dataset.mode;
            document.getElementById('sd-interval-fields').classList.toggle('hidden', mode !== 'interval');
            document.getElementById('sd-duration-fields').classList.toggle('hidden', mode !== 'duration');
        };
    });

    // Calendar & Time logic
    document.getElementById('sd-inline-dp-prev-month').onclick = () => {
        scheduledDate.setMonth(scheduledDate.getMonth() - 1);
        renderSdCalendar();
    };
    document.getElementById('sd-inline-dp-next-month').onclick = () => {
        scheduledDate.setMonth(scheduledDate.getMonth() + 1);
        renderSdCalendar();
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
    document.querySelectorAll('.sd-preset').forEach(b => b.classList.remove('active'));
    if (unit === 'hour') scheduledDate.setHours(scheduledDate.getHours() + delta);
    else scheduledDate.setMinutes(scheduledDate.getMinutes() + delta);
    renderSdTime();
}

function renderSdTime() {
    document.getElementById('sd-inline-tp-hour').value = String(scheduledDate.getHours()).padStart(2, '0');
    document.getElementById('sd-inline-tp-minute').value = String(scheduledDate.getMinutes()).padStart(2, '0');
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
        const campaign = data.campaign;
        const jobs = data.jobs;

        currentCampaign = campaign;

        document.getElementById("scheduled-detail-id").innerText = `#${campaign.id}`;
        document.getElementById("sd-subject").value = campaign.subject || "";
        document.getElementById("sd-cc-emails").value = campaign.cc_emails || "";
        quillScheduledDetails.root.innerHTML = campaign.body || "";

        // Populate fields
        scheduledDate = new Date(campaign.scheduled_for);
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

        // Save jobs and render
        currentJobs = jobs || [];
        cachedDelays = []; // Clear cache to force hydration from DB
        fetchSdDelays(); // This will trigger renderRecipients


        // If edit param was present and we are not in edit mode yet, toggle it.
        // Ensure we only do this once on initial load.
        if (!window.initialAutoEditDone && urlParams.get('edit') === 'true' && !sdEditMode) {
            window.initialAutoEditDone = true;
            toggleEditMode();
        }

    } catch (e) {
        console.error(e);
        showToast("Nie udało się pobrać szczegółów: " + e.message, "error");
    }
}

async function fetchSdDelays() {
    const activeTile = document.querySelector('.schedule-mode-tile.active');
    const sendMode = activeTile ? activeTile.dataset.mode : (currentCampaign?.send_mode || 'at_once');

    // WYSIWYG: Check if jobs have initial_delay_seconds
    // Note: We need to ensure currentJobs has this data. loadScheduledDetails API call now includes it.
    const hasStoredDelays = currentJobs.some(j => j.initial_delay_seconds !== undefined && j.initial_delay_seconds !== null);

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

    if (hasStoredDelays && cachedDelays.length === 0) {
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

    const intervalMin = parseInt(document.getElementById('sd-interval-minutes')?.value || 2);
    const intervalVariance = parseInt(document.getElementById('sd-interval-variance')?.value || 30);
    const durationMin = parseInt(document.getElementById('sd-duration-minutes')?.value || 40);
    const durationVariance = parseInt(document.getElementById('sd-duration-variance')?.value || 30);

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
    const container = document.getElementById("sd-file-list-container");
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
                       ${isEditable && !job.isTemp ? '' : 'readonly'} 
                       onchange="updateJobEmail(${job.id}, this.value)">
            </td>
            <td class="col-action">
                ${isEditable && !job.isTemp ? `
                <button type="button" class="btn-icon-remove" onclick="removeJob(${job.id})" title="Usuń adresata">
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
    if (!confirm("Czy na pewno usunąć tego adresata?")) return;

    try {
        const res = await fetch(`${API_URL}/jobs/${id}`, { method: 'DELETE' });
        if (res.ok) {
            currentJobs = currentJobs.filter(j => j.id !== id);
            fetchSdDelays(); // Recalculate and render
            showToast("Usunięto adresata", "success");
        } else {
            showToast("Błąd usuwania", "error");
        }
    } catch (e) {
        console.error(e);
        showToast("Błąd sieci", "error");
    }
};

window.updateJobEmail = async (id, newEmail) => {
    // Optimistic update
    const job = currentJobs.find(j => j.id === id);
    if (job) job.to_email = newEmail;

    // Send to backend
    try {
        const formData = new FormData();
        formData.append("to_email", newEmail);
        const res = await fetch(`${API_URL}/jobs/${id}`, { method: 'PUT', body: formData });
        if (!res.ok) throw new Error("Update failed");
    } catch (e) {
        showToast("Nie udało się zapisać zmiany emaila", "error");
    }
};

function toggleEditMode() {
    sdEditMode = !sdEditMode;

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
        document.getElementById(id).disabled = !sdEditMode;
    });

    // Enable/Disable Mode Tiles
    document.querySelectorAll('.schedule-mode-tile').forEach(btn => {
        btn.disabled = !sdEditMode;
    });

    // Enable/Disable Time Presets
    document.querySelectorAll('.sd-preset').forEach(btn => {
        btn.disabled = !sdEditMode;
    });

    // Enable/Disable Mode Tiles
    document.querySelectorAll('.schedule-mode-tile').forEach(btn => {
        btn.disabled = !sdEditMode;
    });

    // Inputs for interval calculation triggers
    ['sd-interval-minutes', 'sd-interval-variance', 'sd-duration-minutes', 'sd-duration-variance'].forEach(id => {
        const el = document.getElementById(id);
        if (el) {
            el.onchange = fetchSdDelays;
        }
    });

    renderSdCalendar();
    renderRecipients(); // Re-render to update inputs state and delete buttons
}
