const API_URL = '/api';

// Toast Logic
function showToast(message, type = 'info') {
    let container = document.querySelector('.toast-container');
    if (!container) {
        container = document.createElement('div');
        container.className = 'toast-container';
        document.body.appendChild(container);
    }

    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.innerText = message;
    container.appendChild(toast);

    setTimeout(() => {
        toast.classList.add('fade-out');
        toast.addEventListener('animationend', () => toast.remove());
    }, 3000);
}

// State
let quill;
let currentView = "newCampaign";
let modal, presetList;
let updateCampaignInterval = null;
let totalSavedSeconds = 0;
let configuredDomain = "gmail.com";
let updateScheduledInterval = null;

// DOM Elements
const views = {
    dashboard: document.getElementById("view-dashboard"),
    newCampaign: document.getElementById("view-new-campaign"),
    scheduled: document.getElementById("view-scheduled"),
    scheduledDetails: document.getElementById("view-scheduled-details"),
    campaignDetails: document.getElementById("view-campaign-details"),
};

const navItems = document.querySelectorAll(".nav-item");

// Init
document.addEventListener("DOMContentLoaded", () => {
    initQuill();
    setupNavigation();

    switchView("newCampaign");
    fetchConfig();

    // Saved Time Init
    const cachedSaved = localStorage.getItem('savedSeconds');
    if (cachedSaved) {
        totalSavedSeconds = parseInt(cachedSaved, 10);
        renderSavedTime(totalSavedSeconds);
    }
    updateSavedTime();

    setupForms();
    setupCCHistory();
    setupCampaignDetails();
    setupScheduleLogic();
    setupInlineSchedule();  // NEW: Inline schedule panel
    updateScheduledBadge();

    // Init Modal references
    modal = document.getElementById("preset-modal");
    presetList = document.getElementById("preset-list");
    const closeModal = document.querySelector(".close-modal");
    if (closeModal) {
        closeModal.onclick = () => modal.classList.add("hidden");
    }
    window.onclick = (e) => {
        if (e.target == modal) modal.classList.add("hidden");
        if (typeof saveModal !== 'undefined' && e.target == saveModal) saveModal.classList.add("hidden");

        const schedModal = document.getElementById("schedule-modal");
        if (schedModal && e.target == schedModal) schedModal.classList.add("hidden");

        const confModal = document.getElementById("confirmation-modal");
        if (confModal && e.target == confModal) confModal.classList.add("hidden");
    }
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

    window.quillEdit = new Quill('#editor-edit', {
        theme: 'snow',
        placeholder: 'Treść wiadomości...',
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

function setupNavigation() {
    navItems.forEach(item => {
        item.addEventListener("click", (e) => {
            e.preventDefault();
            const target = item.dataset.target;
            switchView(target);
        });
    });
}

function switchView(viewName) {
    // Update Nav
    navItems.forEach(item => {
        if (item.dataset.target === viewName) item.classList.add("active");
        else item.classList.remove("active");
    });

    // Update View
    Object.values(views).forEach(el => el.classList.add("hidden"));
    views[viewName].classList.remove("hidden");

    currentView = viewName;

    if (updateCampaignInterval) {
        clearInterval(updateCampaignInterval);
        updateCampaignInterval = null;
    }

    if (viewName === "dashboard") loadDashboard();
    if (viewName === "scheduled") {
        loadScheduled();
        updateScheduledBadge();
    }
}

async function loadDashboard() {
    try {
        const res = await fetch(`${API_URL}/dashboard`);
        const campaigns = await res.json();

        const tbody = document.querySelector("#campaigns-table tbody");
        tbody.innerHTML = campaigns.map(c => `
      <tr onclick="switchView('campaignDetails'); loadCampaignDetails(${c.id})" style="cursor: pointer; transition: background 0.2s;" onmouseover="this.style.background='var(--bg)'" onmouseout="this.style.background='transparent'">
        <td>${c.id}</td>
        <td>${escapeHTML(c.subject)}</td>
        <td>${new Date(c.created_at).toLocaleString()}</td>
        <td><span class="badge badge-success">${c.sent_jobs}</span></td>
        <td><span class="badge badge-failed">${c.failed_jobs}</span></td>
        <td>${c.total_jobs}</td>
      </tr>
    `).join("");

        updateSavedTime(campaigns);

    } catch (err) {
        console.error("Failed to load campaigns", err);
    }
}

function escapeHTML(str) {
    if (!str) return "";
    return String(str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");
}

async function loadPresets() {
    try {
        const res = await fetch(`${API_URL}/presets`);
        const presets = await res.json();

        if (presets.length === 0) {
            presetList.innerHTML = "<p style='color:var(--text-muted)'>Brak zapisanych szablonów.</p>";
            return;
        }

        presetList.innerHTML = presets.map(p => `
            <div class="list-group-item" onclick="selectPreset(${p.id})">
                <div>
                    <strong>${escapeHTML(p.name)}</strong><br/>
                    <small>${escapeHTML(p.subject)}</small>
                </div>
                <button class="btn-icon-delete" onclick="event.stopPropagation(); deletePreset(${p.id})" style="background: none; border: none; cursor: pointer; color: #9ca3af; display: flex; align-items: center; padding: 0.5rem;">
                  <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16">
                    <path d="M5.5 5.5A.5.5 0 0 1 6 6v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5m2.5 0a.5.5 0 0 1 .5.5v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5m3 .5a.5.5 0 0 0-1 0v6a.5.5 0 0 0 1 0z"/>
                    <path d="M14.5 3a1 1 0 0 1-1 1H13v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V4h-.5a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1H6a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1h3.5a1 1 0 0 1 1 1zM4.118 4 4 4.059V13a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1V4.059L11.882 4zM2.5 3h11V2h-11z"/>
                  </svg>
                </button>
            </div>
        `).join("");

        window.currentPresets = presets;

    } catch (err) {
        console.error("Failed to load presets", err);
        presetList.innerHTML = "<p>Błąd ładowania.</p>";
    }
}

async function fetchConfig() {
    try {
        const res = await fetch(`${API_URL}/config`);
        if (res.ok) {
            const data = await res.json();
            if (data.domain) {
                configuredDomain = data.domain;
            }
        }
    } catch (err) {
        console.error("Failed to fetch config, using default domain", err);
    }
}

window.deletePreset = (id) => {
    window.showConfirmation("Usuwanie szablonu", "Czy na pewno chcesz usunąć ten szablon?", async () => {
        try {
            const res = await fetch(`${API_URL}/presets/${id}`, { method: "DELETE" });
            if (!res.ok) throw new Error("Delete failed");
            loadPresets();
            showToast("Szablon został usunięty.", "success");
        } catch (err) {
            console.error(err);
            showToast("Nie udało się usunąć szablonu.", "error");
        }
    });
};

window.selectPreset = (id) => {
    const p = window.currentPresets.find(x => x.id === id);
    if (p) {
        document.querySelector('input[name="subject"]').value = p.subject;
        document.querySelector('input[name="cc_emails"]').value = p.cc_emails || '';
        quill.root.innerHTML = p.body;
        modal.classList.add("hidden");
    }
};

// Save Modal Elements
const saveModal = document.getElementById("save-modal");
const presetNameInput = document.getElementById("preset-name-input");
const btnConfirmSave = document.getElementById("btn-confirm-save");

const closeSaveModal = document.querySelector(".close-save-modal");
if (closeSaveModal) {
    closeSaveModal.onclick = () => saveModal.classList.add("hidden");
}

function openSaveModal() {
    saveModal.classList.remove("hidden");
    presetNameInput.value = "";
    presetNameInput.focus();
}

if (btnConfirmSave) {
    btnConfirmSave.onclick = async () => {
        const name = presetNameInput.value;
        if (!name) {
            showToast("Podaj nazwę!", "warning");
            return;
        }

        const subject = document.querySelector('input[name="subject"]').value;
        const ccEmails = document.querySelector('input[name="cc_emails"]').value;
        const body = quill.root.innerHTML;

        try {
            const res = await fetch(`${API_URL}/presets`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name, subject, body, cc_emails: ccEmails })
            });

            if (!res.ok) throw new Error("Server error");
            showToast("Szablon zapisany!", "success");
            saveModal.classList.add("hidden");
            loadPresets();

        } catch (err) {
            console.error(err);
            showToast("Błąd zapisu szablonu", "error");
        }
    };
}

function openPresetModal() {
    modal.classList.remove("hidden");
    loadPresets();
}

// Confirmation Modal Function
window.showConfirmation = (title, message, onConfirm) => {
    const modal = document.getElementById("confirmation-modal");
    if (!modal) {
        if (confirm(message)) onConfirm();
        return;
    }
    const titleEl = document.getElementById("confirmation-title");
    const msgEl = document.getElementById("confirmation-message");
    const btnOk = document.getElementById("btn-confirm-ok");
    const btnCancel = document.getElementById("btn-confirm-cancel");

    titleEl.innerText = title;
    msgEl.innerText = message;
    modal.classList.remove("hidden");

    // Clean listeners by cloning
    const newBtnOk = btnOk.cloneNode(true);
    btnOk.parentNode.replaceChild(newBtnOk, btnOk);

    const newBtnCancel = btnCancel.cloneNode(true);
    btnCancel.parentNode.replaceChild(newBtnCancel, btnCancel);

    newBtnOk.onclick = () => {
        modal.classList.add("hidden");
        onConfirm();
    };

    newBtnCancel.onclick = () => {
        modal.classList.add("hidden");
    };
};

function setupForms() {
    const formCampaign = document.getElementById("form-campaign");
    const fileInput = document.getElementById("file-input");
    const fileListContainer = document.getElementById("file-list-container");
    let selectedFiles = [];

    fileInput.addEventListener("change", (e) => {
        handleFiles(e.target.files);
        fileInput.value = "";
    });

    // Upload queue state
    let uploadQueue = [];
    let isUploading = false;

    async function handleFiles(files) {
        // Add files to queue with pending status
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

            // Small delay between uploads to avoid overwhelming the server
            await new Promise(resolve => setTimeout(resolve, 100));
        }

        isUploading = false;
    }



    window.removeFile = (id) => {
        selectedFiles = selectedFiles.filter(f => f.id !== id);
        renderFileList();
    };

    window.updateFileEmail = (id, newEmail) => {
        const f = selectedFiles.find(f => f.id === id);
        if (f) f.email = newEmail;
    };

    // Cached delay data from backend
    let cachedDelays = [];
    let delayFetchTimeout = null;

    // Fetch delays from backend with debouncing
    async function fetchDelays() {
        const sendMode = window.inlineSendMode || 'at_once';

        // Clear validation state
        const intervalFields = document.getElementById('interval-fields');
        const durationFields = document.getElementById('duration-fields');
        intervalFields?.classList.remove('invalid');
        durationFields?.classList.remove('invalid');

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

                // Handle validation
                if (!data.is_valid) {
                    if (sendMode === 'interval') {
                        intervalFields?.classList.add('invalid');
                    } else if (sendMode === 'duration') {
                        durationFields?.classList.add('invalid');
                    }
                }

                renderFileListWithDelays();
            }
        } catch (err) {
            console.error('Failed to fetch delays:', err);
            cachedDelays = [];
            renderFileListWithDelays();
        }
    }

    // Debounced delay fetch
    function requestDelayUpdate() {
        if (delayFetchTimeout) clearTimeout(delayFetchTimeout);
        delayFetchTimeout = setTimeout(fetchDelays, 150);
    }

    window.renderFileList = function () {
        if (selectedFiles.length === 0) {
            fileListContainer.innerHTML = "";
            cachedDelays = [];
            return;
        }

        // Render immediately with cached delays (for upload animation)
        renderFileListWithDelays();

        // Then request fresh delay calculation from backend
        requestDelayUpdate();
    }

    function renderFileListWithDelays() {
        if (selectedFiles.length === 0) {
            fileListContainer.innerHTML = "";
            return;
        }

        const sendMode = window.inlineSendMode || 'at_once';
        let html = '';

        selectedFiles.forEach((f, idx) => {
            // Add green tick for uploaded files
            const tickIcon = f.status === 'uploaded'
                ? '<span style="color: #10b981; margin-left: 0.5rem;">✓</span>'
                : '';

            // Show uploading indicator - only during upload, not after
            const uploadingClass = f.status === 'uploading' ? 'uploading' : '';
            const progressStyle = f.status === 'uploading' ? `--progress: ${f.progress}%` : '';

            // File row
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

            // Add delay separator row AFTER this file (except for the last one)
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

        fileListContainer.innerHTML = `
            <table class="file-list-table">
                <tbody>
                    ${html}
                </tbody>
            </table>
        `;
    }

    // Update custom delay for a file
    window.updateFileDelay = (id, delay) => {
        const f = selectedFiles.find(f => f.id === id);
        if (f) f.customDelay = parseInt(delay) || 0;
    };

    window.submitCampaign = async (scheduledFor = null) => {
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

        if (scheduledFor) {
            formData.append("scheduled_for", scheduledFor);
        }

        const fileEmails = {};
        selectedFiles.forEach(f => {
            formData.append("files", f.file);
            fileEmails[f.file.name] = f.email;
            updateFileStatus(f.id, "uploading", 10);
        });

        formData.append("file_emails", JSON.stringify(fileEmails));

        try {
            selectedFiles.forEach(f => updateFileStatus(f.id, "uploading", 50));

            const res = await fetch(`${API_URL}/batches`, {
                method: "POST",
                body: formData
            });

            if (!res.ok) {
                const errData = await res.json().catch(() => ({}));
                throw new Error(errData.detail || "Server error");
            }

            const data = await res.json();

            if (ccEmails) saveCCHistory(ccEmails);

            if (data.status === 'scheduled') {
                showToast("Wiadomość została zaplanowana!", "success");
                switchView("scheduled");
                updateScheduledBadge();
            } else {
                switchView("campaignDetails");
                loadCampaignDetails(data.campaign_id);
            }

            selectedFiles = [];
            renderFileList();
            document.querySelector('input[name="subject"]').value = "";
            document.querySelector('input[name="cc_emails"]').value = "";
            quill.setContents([]);
        } catch (err) {
            console.error(err);
            showToast("Błąd podczas wysyłania: " + err.message, "error");
        }
    };

    // New function for inline schedule panel with mode parameters
    window.submitCampaignWithParams = async (params) => {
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

        // Schedule params
        if (params.scheduledFor) {
            formData.append("scheduled_for", params.scheduledFor);
        }

        // Send mode params
        formData.append("send_mode", params.sendMode || 'at_once');

        if (params.intervalMinutes !== null) {
            formData.append("interval_minutes", params.intervalMinutes);
        }
        if (params.intervalVarianceSeconds !== null) {
            formData.append("interval_variance_seconds", params.intervalVarianceSeconds);
        }
        if (params.durationMinutes !== null) {
            formData.append("duration_minutes", params.durationMinutes);
        }
        if (params.durationVarianceMinutes !== null) {
            formData.append("duration_variance_minutes", params.durationVarianceMinutes);
        }

        const fileEmails = {};
        selectedFiles.forEach(f => {
            formData.append("files", f.file);
            fileEmails[f.file.name] = f.email;
            updateFileStatus(f.id, "uploading", 10);
        });

        formData.append("file_emails", JSON.stringify(fileEmails));

        try {
            selectedFiles.forEach(f => updateFileStatus(f.id, "uploading", 50));

            const res = await fetch(`${API_URL}/batches`, {
                method: "POST",
                body: formData
            });

            if (!res.ok) {
                const errData = await res.json().catch(() => ({}));
                throw new Error(errData.detail || "Server error");
            }

            const data = await res.json();

            if (ccEmails) saveCCHistory(ccEmails);

            if (data.status === 'scheduled') {
                showToast("Wiadomość została zaplanowana!", "success");
                switchView("scheduled");
                updateScheduledBadge();
            } else {
                showToast("Wiadomości są wysyłane!", "success");
                switchView("campaignDetails");
                loadCampaignDetails(data.campaign_id);
            }

            selectedFiles = [];
            renderFileList();
            document.querySelector('input[name="subject"]').value = "";
            document.querySelector('input[name="cc_emails"]').value = "";
            quill.setContents([]);
        } catch (err) {
            console.error(err);
            showToast("Błąd podczas wysyłania: " + err.message, "error");
        }
    };


    formCampaign.addEventListener("submit", async (e) => {
        e.preventDefault();
        window.submitCampaign(null);
    });

    function updateFileStatus(id, status, progress) {
        const row = document.getElementById(`file-${id}`);
        if (!row) return;

        if (status === 'uploading') {
            row.style.setProperty('--progress', `${progress}%`);
            row.classList.add('uploading');
        } else if (status === 'done') {
            row.style.setProperty('--progress', `100%`);
            row.classList.remove('uploading');
            row.classList.add('done');
        }
    }

    document.getElementById("btn-save-preset").addEventListener("click", openSaveModal);
    document.getElementById("btn-load-preset").addEventListener("click", openPresetModal);
}


function setupScheduleLogic() {
    const modal = document.getElementById("schedule-modal");
    const openBtn = document.getElementById("btn-open-schedule");
    const confirmBtn = document.getElementById("btn-confirm-schedule");
    const closeBtn = document.querySelector(".close-schedule-modal");
    const cancelBtn = document.querySelector(".close-schedule-modal-btn");
    const errorMsg = document.getElementById("schedule-error-msg");
    const errorText = document.getElementById("schedule-error-text");

    // Datepicker state
    let currentMonth = new Date().getMonth();
    let currentYear = new Date().getFullYear();
    let selectedDate = new Date();

    // Timepicker state
    let selectedHour = 12;
    let selectedMinute = 0;

    // DOM elements
    const monthYearEl = document.getElementById("dp-month-year");
    const daysGrid = document.getElementById("dp-days-grid");
    const prevMonthBtn = document.getElementById("dp-prev-month");
    const nextMonthBtn = document.getElementById("dp-next-month");
    const hourEl = document.getElementById("tp-hour");
    const minuteEl = document.getElementById("tp-minute");
    const hourUpBtn = document.getElementById("tp-hour-up");
    const hourDownBtn = document.getElementById("tp-hour-down");
    const minuteUpBtn = document.getElementById("tp-minute-up");
    const minuteDownBtn = document.getElementById("tp-minute-down");

    const MONTHS_PL = [
        'Styczeń', 'Luty', 'Marzec', 'Kwiecień', 'Maj', 'Czerwiec',
        'Lipiec', 'Sierpień', 'Wrzesień', 'Październik', 'Listopad', 'Grudzień'
    ];

    function renderCalendar() {
        if (!monthYearEl || !daysGrid) return;

        monthYearEl.textContent = `${MONTHS_PL[currentMonth]} ${currentYear}`;

        // Clear grid
        daysGrid.innerHTML = '';

        // First day of month (0 = Sunday, we want Monday = 0)
        const firstDay = new Date(currentYear, currentMonth, 1);
        let startDay = firstDay.getDay() - 1;
        if (startDay < 0) startDay = 6; // Sunday becomes 6

        // Days in current month
        const daysInMonth = new Date(currentYear, currentMonth + 1, 0).getDate();

        // Days in previous month
        const daysInPrevMonth = new Date(currentYear, currentMonth, 0).getDate();

        // Today for comparison
        const today = new Date();
        today.setHours(0, 0, 0, 0);

        // Create day buttons
        // Previous month days
        for (let i = startDay - 1; i >= 0; i--) {
            const day = daysInPrevMonth - i;
            const btn = createDayButton(day, true, true);
            daysGrid.appendChild(btn);
        }

        // Current month days
        for (let i = 1; i <= daysInMonth; i++) {
            const date = new Date(currentYear, currentMonth, i);
            date.setHours(0, 0, 0, 0);
            const isDisabled = date < today;
            const isToday = date.getTime() === today.getTime();
            const isSelected = selectedDate &&
                date.getDate() === selectedDate.getDate() &&
                date.getMonth() === selectedDate.getMonth() &&
                date.getFullYear() === selectedDate.getFullYear();

            const btn = createDayButton(i, false, isDisabled, isToday, isSelected, date);
            daysGrid.appendChild(btn);
        }

        // Next month days (fill remaining slots)
        const totalCells = daysGrid.children.length;
        const remaining = (7 - (totalCells % 7)) % 7;
        for (let i = 1; i <= remaining; i++) {
            const btn = createDayButton(i, true, true);
            daysGrid.appendChild(btn);
        }
    }

    function createDayButton(day, isOtherMonth, isDisabled, isToday = false, isSelected = false, date = null) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'datepicker-day';
        btn.textContent = day;

        if (isOtherMonth) btn.classList.add('other-month');
        if (isDisabled) btn.classList.add('disabled');
        if (isToday) btn.classList.add('today');
        if (isSelected) btn.classList.add('selected');

        if (!isDisabled && !isOtherMonth && date) {
            btn.addEventListener('click', () => {
                selectedDate = date;
                renderCalendar();
                validateDateTime();
            });
        }

        return btn;
    }

    function updateTimeDisplay() {
        if (hourEl) hourEl.value = String(selectedHour).padStart(2, '0');
        if (minuteEl) minuteEl.value = String(selectedMinute).padStart(2, '0');
    }

    function handleHourInput() {
        let val = parseInt(hourEl.value, 10);
        if (isNaN(val)) val = 0;
        if (val < 0) val = 0;
        if (val > 23) val = 23;
        selectedHour = val;
        updateTimeDisplay();
        validateDateTime();
    }

    function handleMinuteInput() {
        let val = parseInt(minuteEl.value, 10);
        if (isNaN(val)) val = 0;
        if (val < 0) val = 0;
        if (val > 59) val = 59;
        selectedMinute = val;
        updateTimeDisplay();
        validateDateTime();
    }

    // Add keyboard input handlers
    if (hourEl) {
        hourEl.addEventListener('blur', handleHourInput);
        hourEl.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                handleHourInput();
                hourEl.blur();
            }
        });
    }

    if (minuteEl) {
        minuteEl.addEventListener('blur', handleMinuteInput);
        minuteEl.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                handleMinuteInput();
                minuteEl.blur();
            }
        });
    }

    function changeHour(delta) {
        selectedHour = (selectedHour + delta + 24) % 24;
        updateTimeDisplay();
        validateDateTime();
    }

    function changeMinute(delta) {
        selectedMinute = (selectedMinute + delta + 60) % 60;
        updateTimeDisplay();
        validateDateTime();
    }

    function validateDateTime() {
        if (!selectedDate) {
            showError("Wybierz datę!");
            return false;
        }

        const combined = new Date(selectedDate);
        combined.setHours(selectedHour);
        combined.setMinutes(selectedMinute);
        combined.setSeconds(0);
        combined.setMilliseconds(0);

        const now = new Date();
        const diff = combined - now;

        if (diff < 120 * 1000) {
            showError("Wybierz czas co najmniej 2 minuty w przyszłość.");
            if (confirmBtn) {
                confirmBtn.disabled = true;
                confirmBtn.style.opacity = "0.5";
            }
            return false;
        }

        hideError();
        if (confirmBtn) {
            confirmBtn.disabled = false;
            confirmBtn.style.opacity = "1";
        }
        return combined;
    }

    function showError(msg) {
        if (errorMsg && errorText) {
            errorText.textContent = msg;
            errorMsg.classList.remove("hidden");
        }
    }

    function hideError() {
        if (errorMsg) errorMsg.classList.add("hidden");
    }

    // Navigation buttons
    if (prevMonthBtn) {
        prevMonthBtn.addEventListener('click', () => {
            currentMonth--;
            if (currentMonth < 0) {
                currentMonth = 11;
                currentYear--;
            }
            renderCalendar();
        });
    }

    if (nextMonthBtn) {
        nextMonthBtn.addEventListener('click', () => {
            currentMonth++;
            if (currentMonth > 11) {
                currentMonth = 0;
                currentYear++;
            }
            renderCalendar();
        });
    }

    // Time buttons
    if (hourUpBtn) hourUpBtn.addEventListener('click', () => changeHour(1));
    if (hourDownBtn) hourDownBtn.addEventListener('click', () => changeHour(-1));
    if (minuteUpBtn) minuteUpBtn.addEventListener('click', () => changeMinute(5));
    if (minuteDownBtn) minuteDownBtn.addEventListener('click', () => changeMinute(-5));

    // Open modal
    if (openBtn) {
        openBtn.onclick = () => {
            modal.classList.remove("hidden");

            // Reset to current date/time + 1 hour
            const now = new Date();
            const nextHour = new Date(now.getTime() + 60 * 60 * 1000);

            currentMonth = now.getMonth();
            currentYear = now.getFullYear();
            selectedDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
            selectedHour = nextHour.getHours();
            selectedMinute = 0;

            renderCalendar();
            updateTimeDisplay();
            validateDateTime();
        };
    }

    const closeModalFunc = () => modal.classList.add("hidden");

    if (closeBtn) closeBtn.onclick = closeModalFunc;
    if (cancelBtn) cancelBtn.onclick = closeModalFunc;

    if (confirmBtn) {
        confirmBtn.onclick = async () => {
            const validDate = validateDateTime();
            if (!validDate) {
                if (!selectedDate) {
                    showError("Wybierz datę i godzinę!");
                }
                return;
            }

            const isoTime = validDate.toISOString();

            if (window.reschedulingId) {
                try {
                    const formData = new FormData();
                    formData.append("start_date", isoTime);
                    const r = await fetch(`${API_URL}/campaigns/${window.reschedulingId}/reschedule`, {
                        method: 'PUT',
                        body: formData
                    });
                    if (r.ok) {
                        showToast("Zmieniono czas wysyłki!", "success");
                        modal.classList.add("hidden");
                        loadScheduledDetails(window.reschedulingId);
                        window.reschedulingId = null;
                    } else {
                        showToast("Błąd zmiany czasu.", "error");
                    }
                } catch (e) {
                    showToast("Błąd: " + e, "error");
                }
            } else {
                window.submitCampaign(isoTime);
                modal.classList.add("hidden");
            }
        };
    }
}

// Inline Schedule Panel for New Campaign
function setupInlineSchedule() {
    // State
    let inlineMonth = new Date().getMonth();
    let inlineYear = new Date().getFullYear();
    let inlineSelectedDate = null;  // null = "now" mode
    let inlineHour = new Date().getHours();
    let inlineMinute = 0;
    let isNowMode = true;
    let sendMode = 'at_once';  // 'at_once' | 'interval' | 'duration'

    // DOM Elements
    const monthYearEl = document.getElementById("inline-dp-month-year");
    const daysGrid = document.getElementById("inline-dp-days-grid");
    const prevMonthBtn = document.getElementById("inline-dp-prev-month");
    const nextMonthBtn = document.getElementById("inline-dp-next-month");
    const hourEl = document.getElementById("inline-tp-hour");
    const minuteEl = document.getElementById("inline-tp-minute");
    const hourUpBtn = document.getElementById("inline-tp-hour-up");
    const hourDownBtn = document.getElementById("inline-tp-hour-down");
    const minuteUpBtn = document.getElementById("inline-tp-minute-up");
    const minuteDownBtn = document.getElementById("inline-tp-minute-down");
    const nowBtn = document.getElementById("btn-now");
    const sendBtn = document.getElementById("btn-send-campaign");
    const modeTiles = document.querySelectorAll(".schedule-mode-tile");
    const intervalFields = document.getElementById("interval-fields");
    const durationFields = document.getElementById("duration-fields");

    if (!monthYearEl || !daysGrid) return;

    const MONTHS_PL = [
        'Styczeń', 'Luty', 'Marzec', 'Kwiecień', 'Maj', 'Czerwiec',
        'Lipiec', 'Sierpień', 'Wrzesień', 'Październik', 'Listopad', 'Grudzień'
    ];

    function renderCalendar() {
        monthYearEl.textContent = `${MONTHS_PL[inlineMonth]} ${inlineYear}`;
        daysGrid.innerHTML = '';

        const firstDay = new Date(inlineYear, inlineMonth, 1);
        let startDay = firstDay.getDay() - 1;
        if (startDay < 0) startDay = 6;

        const daysInMonth = new Date(inlineYear, inlineMonth + 1, 0).getDate();
        const daysInPrevMonth = new Date(inlineYear, inlineMonth, 0).getDate();

        const today = new Date();
        today.setHours(0, 0, 0, 0);

        // Previous month days
        for (let i = startDay - 1; i >= 0; i--) {
            const day = daysInPrevMonth - i;
            const btn = createDayButton(day, true, true);
            daysGrid.appendChild(btn);
        }

        // Current month days
        for (let i = 1; i <= daysInMonth; i++) {
            const date = new Date(inlineYear, inlineMonth, i);
            date.setHours(0, 0, 0, 0);
            const isPast = date < today;
            const isToday = date.getTime() === today.getTime();
            const isSelected = inlineSelectedDate &&
                date.getDate() === inlineSelectedDate.getDate() &&
                date.getMonth() === inlineSelectedDate.getMonth() &&
                date.getFullYear() === inlineSelectedDate.getFullYear();

            const btn = createDayButton(i, false, isPast, isToday, isSelected, date);
            daysGrid.appendChild(btn);
        }

        // Next month days
        const totalCells = daysGrid.children.length;
        const remaining = (7 - (totalCells % 7)) % 7;
        for (let i = 1; i <= remaining; i++) {
            const btn = createDayButton(i, true, true);
            daysGrid.appendChild(btn);
        }
    }

    function createDayButton(day, isOtherMonth, isDisabled, isToday = false, isSelected = false, date = null) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'datepicker-day';
        btn.textContent = day;

        if (isOtherMonth) btn.classList.add('other-month');
        if (isDisabled) btn.classList.add('disabled');
        if (isToday && !isSelected) btn.classList.add('today');
        if (isSelected) btn.classList.add('selected');

        if (!isDisabled && !isOtherMonth && date) {
            btn.addEventListener('click', () => {
                inlineSelectedDate = date;
                isNowMode = false;
                updateNowButton();
                updateSendButton();
                renderCalendar();
            });
        }

        return btn;
    }

    function updateTimeDisplay() {
        if (hourEl) hourEl.value = String(inlineHour).padStart(2, '0');
        if (minuteEl) minuteEl.value = String(inlineMinute).padStart(2, '0');
    }

    function changeHour(delta) {
        inlineHour = (inlineHour + delta + 24) % 24;
        updateTimeDisplay();
        if (isNowMode) {
            isNowMode = false;
            updateNowButton();
            updateSendButton();
        }
    }

    function changeMinute(delta) {
        inlineMinute = (inlineMinute + delta + 60) % 60;
        updateTimeDisplay();
        if (isNowMode) {
            isNowMode = false;
            updateNowButton();
            updateSendButton();
        }
    }

    function handleHourInput() {
        let val = parseInt(hourEl.value, 10);
        if (isNaN(val)) val = 0;
        if (val < 0) val = 0;
        if (val > 23) val = 23;
        inlineHour = val;
        updateTimeDisplay();
        isNowMode = false;
        updateNowButton();
        updateSendButton();
    }

    function handleMinuteInput() {
        let val = parseInt(minuteEl.value, 10);
        if (isNaN(val)) val = 0;
        if (val < 0) val = 0;
        if (val > 59) val = 59;
        inlineMinute = val;
        updateTimeDisplay();
        isNowMode = false;
        updateNowButton();
        updateSendButton();
    }

    function setNowMode() {
        const now = new Date();
        inlineSelectedDate = null;
        inlineMonth = now.getMonth();
        inlineYear = now.getFullYear();
        inlineHour = now.getHours();
        inlineMinute = now.getMinutes();
        isNowMode = true;
        updateNowButton();
        updateSendButton();
        updateTimeDisplay();
        renderCalendar();
    }

    function updateNowButton() {
        if (nowBtn) {
            if (isNowMode) {
                nowBtn.classList.add('active');
            } else {
                nowBtn.classList.remove('active');
            }
        }
    }

    function updateSendButton() {
        if (!sendBtn) return;

        if (isNowMode) {
            sendBtn.textContent = 'Wyślij wiadomości';
            sendBtn.className = 'btn btn-send-now';
        } else {
            sendBtn.textContent = 'Zaplanuj wiadomości';
            sendBtn.className = 'btn btn-schedule';
        }
    }

    function setMode(mode) {
        sendMode = mode;
        window.inlineSendMode = mode;  // Expose globally for file list

        modeTiles.forEach(tile => {
            if (tile.dataset.mode === mode) {
                tile.classList.add('active');
            } else {
                tile.classList.remove('active');
            }
        });

        // Show/hide interval fields
        if (intervalFields) intervalFields.classList.add('hidden');
        if (durationFields) durationFields.classList.add('hidden');

        if (mode === 'interval' && intervalFields) {
            intervalFields.classList.remove('hidden');
        } else if (mode === 'duration' && durationFields) {
            durationFields.classList.remove('hidden');
        }

        // Re-render file list to show/hide time column
        if (typeof renderFileList === 'function') {
            renderFileList();
        }
    }

    function getScheduleParams() {
        let scheduledFor = null;

        if (!isNowMode && inlineSelectedDate) {
            const dt = new Date(inlineSelectedDate);
            dt.setHours(inlineHour);
            dt.setMinutes(inlineMinute);
            dt.setSeconds(0);
            dt.setMilliseconds(0);
            scheduledFor = dt.toISOString();
        }

        const params = {
            scheduledFor,
            sendMode,
            intervalMinutes: null,
            intervalVarianceSeconds: null,
            durationMinutes: null,
            durationVarianceMinutes: null
        };

        if (sendMode === 'interval') {
            params.intervalMinutes = parseInt(document.getElementById('interval-minutes')?.value || '2', 10);
            params.intervalVarianceSeconds = parseInt(document.getElementById('interval-variance')?.value || '30', 10);
        } else if (sendMode === 'duration') {
            params.durationMinutes = parseInt(document.getElementById('duration-minutes')?.value || '40', 10);
            params.durationVarianceMinutes = parseInt(document.getElementById('duration-variance')?.value || '2', 10);
        }

        return params;
    }

    // Event listeners
    if (prevMonthBtn) {
        prevMonthBtn.addEventListener('click', () => {
            inlineMonth--;
            if (inlineMonth < 0) {
                inlineMonth = 11;
                inlineYear--;
            }
            renderCalendar();
        });
    }

    if (nextMonthBtn) {
        nextMonthBtn.addEventListener('click', () => {
            inlineMonth++;
            if (inlineMonth > 11) {
                inlineMonth = 0;
                inlineYear++;
            }
            renderCalendar();
        });
    }

    if (hourUpBtn) hourUpBtn.addEventListener('click', () => changeHour(1));
    if (hourDownBtn) hourDownBtn.addEventListener('click', () => changeHour(-1));
    if (minuteUpBtn) minuteUpBtn.addEventListener('click', () => changeMinute(5));
    if (minuteDownBtn) minuteDownBtn.addEventListener('click', () => changeMinute(-5));

    if (hourEl) {
        hourEl.addEventListener('blur', handleHourInput);
        hourEl.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { handleHourInput(); hourEl.blur(); }
        });
    }

    if (minuteEl) {
        minuteEl.addEventListener('blur', handleMinuteInput);
        minuteEl.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { handleMinuteInput(); minuteEl.blur(); }
        });
    }

    if (nowBtn) {
        nowBtn.addEventListener('click', setNowMode);
    }

    modeTiles.forEach(tile => {
        tile.addEventListener('click', () => {
            setMode(tile.dataset.mode);
        });
    });

    // Re-render file list when interval/duration values change
    const intervalInputs = [
        document.getElementById('interval-minutes'),
        document.getElementById('interval-variance'),
        document.getElementById('duration-minutes'),
        document.getElementById('duration-variance')
    ];

    intervalInputs.forEach(input => {
        if (input) {
            input.addEventListener('input', () => {
                if (typeof window.renderFileList === 'function') window.renderFileList();
            });
        }
    });

    if (sendBtn) {
        sendBtn.addEventListener('click', () => {
            const params = getScheduleParams();
            window.submitCampaignWithParams(params);
        });
    }

    // Initialize
    setNowMode();
    setMode('at_once');
    renderCalendar();
}



async function loadScheduled() {
    const tbody = document.querySelector("#scheduled-table tbody");
    tbody.innerHTML = '<tr><td colspan="5">Ładowanie...</td></tr>';

    if (updateScheduledInterval) clearInterval(updateScheduledInterval);

    try {
        const res = await fetch(`${API_URL}/scheduled`);
        const campaigns = await res.json();

        if (campaigns.length === 0) {
            tbody.innerHTML = '<tr><td colspan="5">Brak zaplanowanych wiadomości.</td></tr>';
            return;
        }

        tbody.innerHTML = campaigns.map(c => `
            <tr onclick="switchView('scheduledDetails'); loadScheduledDetails(${c.id})" style="cursor: pointer; transition: background 0.2s;" onmouseover="this.style.background='var(--bg)'" onmouseout="this.style.background='transparent'">
                <td>${c.id}</td>
                <td>${escapeHTML(c.subject)}</td>
                <td style="min-width: 180px;">
                    ${new Date(c.scheduled_for).toLocaleString([], { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}
                    <div class="countdown" data-target="${c.scheduled_for}" style="font-size:0.85em; color:var(--primary); font-weight:bold; min-width: 140px;">...</div>
                </td>
                <td>${c.total_jobs}</td>
                <td>
                    ${c.status === 'cancelled'
                ? '<span class="badge badge-failed">Anulowano</span>'
                : '<span class="badge badge-warning">Oczekuje</span>'}
                </td>
            </tr>
        `).join("");

        updateCountdowns();
        updateScheduledInterval = setInterval(updateCountdowns, 1000);

    } catch (e) {
        console.error(e);
        tbody.innerHTML = '<tr><td colspan="5" style="color:red">Błąd ładowania.</td></tr>';
    }
}

// Update scheduled messages count badge in navigation
async function updateScheduledBadge() {
    const badge = document.getElementById("scheduled-count-badge");
    if (!badge) return;

    try {
        const res = await fetch(`${API_URL}/scheduled`);
        const campaigns = await res.json();

        // Count only pending (not cancelled) scheduled campaigns
        const pendingCount = campaigns.filter(c => c.status !== 'cancelled').length;

        if (pendingCount > 0) {
            badge.textContent = pendingCount;
            badge.classList.remove("hidden");
        } else {
            badge.classList.add("hidden");
        }
    } catch (e) {
        console.error("Failed to update scheduled badge", e);
        badge.classList.add("hidden");
    }
}

async function handleAddFiles(files) {
    if (!currentScheduledId) return;

    const fileEmails = {};
    const formData = new FormData();

    Array.from(files).forEach(file => {
        const nameStart = file.name.lastIndexOf(' ');
        const surnameStart = file.name.lastIndexOf('_', nameStart);
        let email = '';

        if (nameStart > -1 && surnameStart > -1 && surnameStart < nameStart) {
            const rawName = file.name.substring(nameStart + 1, file.name.lastIndexOf('.'));
            const rawSurname = file.name.substring(surnameStart + 1, nameStart);
            const normalize = (str) => str.toLowerCase()
                .replace(/ą/g, 'a').replace(/ć/g, 'c').replace(/ę/g, 'e')
                .replace(/ł/g, 'l').replace(/ń/g, 'n').replace(/ó/g, 'o')
                .replace(/ś/g, 's').replace(/ź/g, 'z').replace(/ż/g, 'z');
            email = `${normalize(rawName)}.${normalize(rawSurname)}@${configuredDomain}`;
        } else {
            const base = file.name.replace(/\.[^/.]+$/, "");
            email = `${base}@${configuredDomain}`;
        }

        formData.append("files", file);
        fileEmails[file.name] = email;
    });

    formData.append("file_emails", JSON.stringify(fileEmails));

    try {
        const res = await fetch(`${API_URL}/campaigns/${currentScheduledId}/files`, {
            method: "POST",
            body: formData
        });

        if (res.ok) {
            showToast("Dodano pliki!", "success");
            loadScheduledDetails(currentScheduledId);
        } else {
            showToast("Błąd dodawania plików", "error");
        }
    } catch (e) {
        console.error(e);
        showToast("Błąd: " + e, "error");
    }
}

// Scheduled Details & Editing
let currentScheduledId = null;

async function loadScheduledDetails(id) {
    currentScheduledId = id;
    document.getElementById("scheduled-detail-id").innerText = `#${id}`;

    // Load data
    try {
        const res = await fetch(`${API_URL}/batches/${id}`);
        if (!res.ok) throw new Error("Fetch error");
        const data = await res.json();
        const c = data.campaign;

        // Populate Form
        document.getElementById("edit-subject").value = c.subject;
        document.getElementById("edit-cc").value = c.cc_emails || "";
        window.quillEdit.root.innerHTML = c.body;

        // Display Scheduled Time
        let timeDisplay = document.getElementById("scheduled-time-display");
        if (!timeDisplay) {
            const h1 = document.querySelector("#view-scheduled-details h1");
            timeDisplay = document.createElement("span");
            timeDisplay.id = "scheduled-time-display";
            timeDisplay.style.fontSize = "0.6em";
            timeDisplay.style.marginLeft = "1rem";
            timeDisplay.style.color = "var(--primary)";
            if (h1) h1.appendChild(timeDisplay);
        }

        const dt = new Date(c.scheduled_for);
        timeDisplay.innerText = `Wysyłka: ${dt.toLocaleString([], { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}`;

        // Setup Send Mode UI
        const currentMode = c.send_mode || 'at_once';
        const detailModeTiles = document.querySelectorAll('#detail-mode-tiles .schedule-mode-tile');
        const detailIntervalFields = document.getElementById('detail-interval-fields');
        const detailDurationFields = document.getElementById('detail-duration-fields');
        const detailTimeEstimate = document.getElementById('detail-time-estimate-value');

        let detailSendMode = currentMode;

        function updateDetailModeUI(mode) {
            detailSendMode = mode;
            detailModeTiles.forEach(tile => {
                tile.classList.toggle('active', tile.dataset.mode === mode);
            });
            detailIntervalFields.classList.toggle('hidden', mode !== 'interval');
            detailDurationFields.classList.toggle('hidden', mode !== 'duration');
            updateTimeEstimate();
        }

        function updateTimeEstimate() {
            const jobCount = data.jobs.filter(j => j.status !== 'cancelled').length;
            let estimate = '';

            if (detailSendMode === 'at_once') {
                // Assume ~3 seconds per email
                const totalSec = jobCount * 3;
                estimate = `~${Math.ceil(totalSec / 60)} min (${jobCount} wiad.)`;
            } else if (detailSendMode === 'interval') {
                const intervalMin = parseInt(document.getElementById('detail-interval-minutes')?.value || c.interval_minutes || 2);
                const totalMin = (jobCount - 1) * intervalMin;
                estimate = `~${totalMin} min`;
            } else if (detailSendMode === 'duration') {
                const durationMin = parseInt(document.getElementById('detail-duration-minutes')?.value || c.duration_minutes || 40);
                estimate = `~${durationMin} min`;
            }

            if (detailTimeEstimate) detailTimeEstimate.textContent = estimate;
        }

        // Set initial values
        if (c.interval_minutes) document.getElementById('detail-interval-minutes').value = c.interval_minutes;
        if (c.interval_variance_seconds) document.getElementById('detail-interval-variance').value = c.interval_variance_seconds;
        if (c.duration_minutes) document.getElementById('detail-duration-minutes').value = c.duration_minutes;
        if (c.duration_variance_minutes) document.getElementById('detail-duration-variance').value = c.duration_variance_minutes;

        updateDetailModeUI(currentMode);

        // Event listeners for mode tiles
        detailModeTiles.forEach(tile => {
            tile.onclick = () => updateDetailModeUI(tile.dataset.mode);
        });

        // Update estimate on input changes
        ['detail-interval-minutes', 'detail-duration-minutes'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.oninput = updateTimeEstimate;
        });

        // Render Jobs with scheduled send times
        const tbody = document.querySelector("#scheduled-jobs-table tbody");
        tbody.innerHTML = data.jobs.map((j, idx) => {
            const isCancelled = j.status === 'cancelled';
            const style = isCancelled ? 'text-decoration: line-through; opacity: 0.5;' : '';

            // Calculate delay display
            let delayText = '-';
            if (currentMode !== 'at_once' && j.scheduled_send_at) {
                const sendAt = new Date(j.scheduled_send_at);
                const diff = Math.max(0, Math.round((sendAt - dt) / 1000 / 60));
                delayText = diff === 0 ? 'natychmiast' : `+${diff} min`;
            } else if (currentMode === 'at_once') {
                delayText = 'natychmiast';
            }

            return `
             <tr style="${style}">
                 <td>
                     <input type="email" class="form-control" value="${escapeHTML(j.to_email)}" 
                        onchange="updateJobEmail(${j.id}, this.value)" 
                        style="width:100%; min-width:200px;"
                        ${isCancelled ? 'disabled' : ''}>
                 </td>
                 <td>${j.file_path.split('/').pop()}</td>
                 <td style="color: var(--text-muted); font-size: 0.85rem;">${delayText}</td>
                 <td>
                     ${!isCancelled ? `<button class="btn-icon-remove" onclick="deleteJob(${j.id})">&times;</button>` : ''}
                 </td>
             </tr>
        `}).join("");

        // Setup Buttons
        document.getElementById("btn-reschedule-campaign").onclick = () => {
            window.reschedulingId = id;
            document.getElementById("schedule-modal").classList.remove("hidden");
        };

        document.getElementById("btn-cancel-campaign").onclick = () => window.cancelCampaign(id);

        document.getElementById("btn-save-campaign-changes").onclick = async () => {
            const subject = document.getElementById("edit-subject").value;
            const body = window.quillEdit.root.innerHTML;
            const cc = document.getElementById("edit-cc").value;

            const formData = new FormData();
            formData.append("subject", subject);
            formData.append("body", body);
            formData.append("cc_emails", cc);

            // Send mode params
            formData.append("send_mode", detailSendMode);
            if (detailSendMode === 'interval') {
                formData.append("interval_minutes", document.getElementById('detail-interval-minutes').value);
                formData.append("interval_variance_seconds", document.getElementById('detail-interval-variance').value);
            } else if (detailSendMode === 'duration') {
                formData.append("duration_minutes", document.getElementById('detail-duration-minutes').value);
                formData.append("duration_variance_seconds", document.getElementById('detail-duration-variance').value);
            }

            try {
                const r = await fetch(`${API_URL}/campaigns/${id}`, {
                    method: 'PUT',
                    body: formData
                });
                if (r.ok) {
                    showToast("Zapisano zmiany!", "success");
                    exitEditMode();
                    loadScheduledDetails(id);  // Reload to show updated data
                }
                else showToast("Błąd zapisu", "error");
            } catch (e) {
                showToast("Błąd: " + e, "error");
            }
        };

        // Edit Mode Functions
        const container = document.getElementById('scheduled-details-container');
        const subjectInput = document.getElementById('edit-subject');
        const ccInput = document.getElementById('edit-cc');
        const addFilesBtn = document.querySelector('.add-files-btn');
        const actionsCol = document.querySelector('#scheduled-jobs-table .actions-col');

        function enterEditMode() {
            container.classList.add('edit-mode');
            subjectInput.removeAttribute('readonly');
            ccInput.removeAttribute('readonly');
            if (addFilesBtn) addFilesBtn.classList.remove('hidden');
            if (actionsCol) actionsCol.classList.remove('hidden');
            // Enable Quill editor
            if (window.quillEdit) window.quillEdit.enable(true);
        }

        function exitEditMode() {
            container.classList.remove('edit-mode');
            subjectInput.setAttribute('readonly', true);
            ccInput.setAttribute('readonly', true);
            if (addFilesBtn) addFilesBtn.classList.add('hidden');
            if (actionsCol) actionsCol.classList.add('hidden');
            // Disable Quill editor
            if (window.quillEdit) window.quillEdit.enable(false);
        }

        // Edit button handler
        const btnEdit = document.getElementById('btn-edit-scheduled');
        if (btnEdit) {
            btnEdit.onclick = () => enterEditMode();
        }

        // Cancel edit button handler
        const btnCancelEdit = document.getElementById('btn-cancel-edit');
        if (btnCancelEdit) {
            btnCancelEdit.onclick = () => {
                exitEditMode();
                loadScheduledDetails(id);  // Reload to restore original data
            };
        }

        // Start in view mode (not edit mode)
        exitEditMode();

        const addFilesInput = document.getElementById("add-files-input");
        addFilesInput.onchange = (e) => {
            if (e.target.files.length > 0) {
                handleAddFiles(e.target.files);
                e.target.value = "";
            }
        };

    } catch (e) {
        console.error(e);
        showToast("Błąd ładowania szczegółów", "error");
    }
}

window.deleteJob = async (id) => {
    window.showConfirmation("Anulowanie odbiorcy", "Czy na pewno chcesz anulować tego odbiorcę?", async () => {
        try {
            await fetch(`${API_URL}/jobs/${id}`, { method: "DELETE" });
            showToast("Odbiorca anulowany", "success");
            loadScheduledDetails(currentScheduledId);
        } catch (e) {
            console.error(e);
            showToast("Błąd: " + e, "error");
        }
    });
};

window.updateJobEmail = async (id, newEmail) => {
    if (!newEmail || !newEmail.includes("@")) {
        showToast("Podaj poprawny email", "warning");
        return;
    }
    const formData = new FormData();
    formData.append("to_email", newEmail);

    try {
        const res = await fetch(`${API_URL}/jobs/${id}`, {
            method: "PUT",
            body: formData
        });
        if (res.ok) {
            console.log("Email updated");
        } else {
            showToast("Błąd aktualizacji emaila", "error");
            loadScheduledDetails(currentScheduledId);
        }
    } catch (e) {
        console.error(e);
        showToast("Błąd: " + e, "error");
    }
};

function updateCountdowns() {
    document.querySelectorAll(".countdown").forEach(el => {
        const target = new Date(el.dataset.target);
        const now = new Date();
        const diff = target - now;

        if (diff <= 0) {
            el.innerText = "Wysyłanie...";
        } else {
            const d = Math.floor(diff / (1000 * 60 * 60 * 24));
            const h = Math.floor((diff % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
            const m = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
            const s = Math.floor((diff % (1000 * 60)) / 1000);
            // Build time string only with non-zero units
            const parts = [];
            if (d > 0) parts.push(`${d}d`);
            if (h > 0) parts.push(`${h}h`);
            if (m > 0) parts.push(`${m}m`);
            if (s > 0 || parts.length === 0) parts.push(`${s}s`);
            el.innerText = `Pozostało: ${parts.join(' ')}`;
        }
    });
}

window.cancelCampaign = async (id) => {
    window.showConfirmation("Anulowanie wysyłki", "Czy na pewno chcesz anulować tę wysyłkę?", async () => {
        try {
            await fetch(`${API_URL}/campaigns/${id}`, { method: "DELETE" });
            showToast("Wysyłka anulowana", "success");
            if (currentView === 'scheduledDetails') {
                switchView('scheduled');
            } else {
                loadScheduled();
            }
            updateScheduledBadge();
        } catch (e) {
            showToast("Błąd anulowania", "error");
        }
    });
};

let currentCampaignId = null;

function setupCampaignDetails() {
    document.getElementById("btn-refresh-campaign").onclick = () => {
        if (currentCampaignId) loadCampaignDetails(currentCampaignId);
    };
}

async function loadCampaignDetails(id) {
    currentCampaignId = id;

    if (updateCampaignInterval) clearInterval(updateCampaignInterval);
    updateCampaignInterval = setInterval(() => internalLoadCampaignDetails(id), 2000);

    document.querySelector("#campaign-jobs-table tbody").innerHTML = '<tr><td colspan="6" style="text-align:center">Ładowanie...</td></tr>';
    document.getElementById("campaign-detail-id").innerText = `#${id}`;
    document.getElementById("campaign-detail-subject").innerText = "Ładowanie...";
    document.getElementById("campaign-detail-stats").innerText = "";

    internalLoadCampaignDetails(id);
}

async function internalLoadCampaignDetails(id) {
    try {
        const res = await fetch(`${API_URL}/batches/${id}`);
        if (!res.ok) throw new Error("Campaign fetch error");
        const data = await res.json();

        const { campaign, jobs } = data;

        document.getElementById("campaign-detail-subject").innerText = campaign.subject;
        document.getElementById("campaign-detail-body").innerHTML = campaign.body;

        const total = jobs.length;
        const sent = jobs.filter(j => j.status === 'sent').length;
        const failed = jobs.filter(j => j.status === 'failed').length;
        const pending = jobs.filter(j => j.status === 'pending').length;

        document.getElementById("campaign-detail-stats").innerText =
            `Wysłano: ${sent} | Błędy: ${failed} | Oczekuje: ${pending} | Razem: ${total}`;

        const tbody = document.querySelector("#campaign-jobs-table tbody");
        if (jobs.length === 0) {
            tbody.innerHTML = '<tr><td colspan="6" style="text-align:center">Brak zadań w tej kampanii</td></tr>';
            return;
        }

        tbody.innerHTML = jobs.map(j => {
            let statusLabel = j.status;
            let badgeClass = "pending";

            if (j.status === 'sent') {
                statusLabel = "Wysłano";
                badgeClass = "success";
            } else if (j.status === 'failed') {
                statusLabel = "Błąd";
                badgeClass = "failed";
            } else if (j.status === 'sending') {
                statusLabel = "Wysyłanie...";
                badgeClass = "warning";
            } else if (j.status === 'cancelled') {
                statusLabel = "Anulowano";
                badgeClass = "failed"; // or a dedicated class if preferred
            } else {
                statusLabel = "Oczekuje";
                badgeClass = "pending";
            }

            return `
            <tr>
                <td>${j.id}</td>
                <td>${escapeHTML(j.to_email)}</td>
                <td>
                    <span class="badge badge-${badgeClass}">
                        ${statusLabel}
                    </span>
                    ${j.status === 'sending' || j.status === 'failed' ? `<small style="display:block; font-size:0.7em">Próba: ${j.attempts}</small>` : ''}
                </td>
                <td style="font-size:0.8rem;">
                    <a href="${API_URL}/download/${j.id}" target="_blank" title="Pobierz plik" style="color: var(--primary); text-decoration: none; display: inline-flex; align-items: center; gap: 4px;">
                        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" fill="currentColor" viewBox="0 0 16 16">
                            <path d="M.5 9.9a.5.5 0 0 1 .5.5v2.5a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-2.5a.5.5 0 0 1 1 0v2.5a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2v-2.5a.5.5 0 0 1 .5-.5z"/>
                            <path d="M7.646 11.854a.5.5 0 0 0 .708 0l3-3a.5.5 0 0 0-.708-.708L8.5 10.293V1.5a.5.5 0 0 0-1 0v8.793L5.354 8.146a.5.5 0 1 0-.708.708l3 3z"/>
                        </svg>
                        ${j.file_path.split('/').pop()}
                    </a>
                </td>
                <td style="color:var(--danger); font-size:0.85rem;">${j.last_error || '-'}</td>
                <td>${j.sent_at ? new Date(j.sent_at).toLocaleTimeString() : '-'}</td>
            </tr>
        `;
        }).join("");

    } catch (err) {
        console.error(err);
        document.querySelector("#campaign-jobs-table tbody").innerHTML = '<tr><td colspan="6" style="text-align:center; color:red">Błąd ładowania danych kampanii</td></tr>';
    }
}

async function updateSavedTime(campaignsData = null) {
    try {
        let campaigns = campaignsData;
        if (!campaigns) {
            const res = await fetch(`${API_URL}/dashboard`);
            if (!res.ok) return;
            campaigns = await res.json();
        }

        const totalSent = campaigns.reduce((acc, c) => acc + (c.sent_jobs || 0), 0);
        totalSavedSeconds = totalSent * 20;

        localStorage.setItem('savedSeconds', totalSavedSeconds);
        renderSavedTime(totalSavedSeconds);
    } catch (err) {
        console.error("Failed to update saved time", err);
    }
}

function renderSavedTime(seconds) {
    const el = document.getElementById("saved-time-value");
    if (!el) return;

    let text = "";
    if (seconds < 60) {
        text = `${seconds} s`;
    } else if (seconds < 3600) {
        text = `${Math.floor(seconds / 60)} min`;
    } else if (seconds < 86400) {
        text = `${Math.floor(seconds / 3600)} h`;
    } else {
        text = `${Math.floor(seconds / 86400)} dni`;
    }
    el.innerText = text;
}

function setupCCHistory() {
    const datalist = document.getElementById("cc-history");
    if (!datalist) return;

    const history = JSON.parse(localStorage.getItem("cc_history") || "[]");
    datalist.innerHTML = history.map(email => `<option value="${email}">`).join("");
}

function saveCCHistory(newEmailStr) {
    if (!newEmailStr) return;

    let history = JSON.parse(localStorage.getItem("cc_history") || "[]");
    history = history.filter(e => e !== newEmailStr);
    history.unshift(newEmailStr);

    if (history.length > 20) history = history.slice(0, 20);

    localStorage.setItem("cc_history", JSON.stringify(history));
    setupCCHistory();
}
