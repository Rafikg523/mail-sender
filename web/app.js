const API_URL = '/api';

// State
let quill;
let currentView = "newCampaign";
let modal, presetList;
let updateCampaignInterval = null;
let totalSavedSeconds = 0;
let configuredDomain = "gmail.com"; // default fallback

// DOM Elements
const views = {
    dashboard: document.getElementById("view-dashboard"),
    newCampaign: document.getElementById("view-new-campaign"),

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

    // loadPresets();
    setupForms();
    setupCCHistory(); // Init CC history
    setupCampaignDetails();

    // Init Modal references
    modal = document.getElementById("preset-modal");
    presetList = document.getElementById("preset-list");
    const closeModal = document.querySelector(".close-modal");
    if (closeModal) {
        closeModal.onclick = () => modal.classList.add("hidden");
    }
    window.onclick = (e) => {
        if (e.target == modal) modal.classList.add("hidden");
        // saveModal is defined later, but effectively available when this runs
        if (typeof saveModal !== 'undefined' && e.target == saveModal) saveModal.classList.add("hidden");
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
    // if (viewName === "newCampaign") loadPresets();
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

window.deletePreset = async (id) => {
    if (!confirm("Czy na pewno chcesz usunąć ten szablon?")) return;

    try {
        const res = await fetch(`${API_URL}/presets/${id}`, { method: "DELETE" });
        if (!res.ok) throw new Error("Delete failed");
        loadPresets();
    } catch (err) {
        console.error(err);
        alert("Nie udało się usunąć szablonu.");
    }
};

window.selectPreset = (id) => {
    const p = window.currentPresets.find(x => x.id === id);
    if (p) {
        document.querySelector('input[name="subject"]').value = p.subject;
        quill.root.innerHTML = p.body;
        modal.classList.add("hidden");
    }
};

// Save Modal Elements
const saveModal = document.getElementById("save-modal");
const presetNameInput = document.getElementById("preset-name-input");
const btnConfirmSave = document.getElementById("btn-confirm-save");

// Close save modal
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
            alert("Podaj nazwę!");
            return;
        }

        const subject = document.querySelector('input[name="subject"]').value;
        const body = quill.root.innerHTML;

        try {
            const res = await fetch(`${API_URL}/presets`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name, subject, body })
            });

            if (!res.ok) throw new Error("Server error");

            alert("Szablon zapisany!");
            saveModal.classList.add("hidden");
        } catch (err) {
            console.error(err);
            alert("Błąd zapisu szablonu");
        }
    };
} else {
    console.error("Save button not found in DOM");
}

function openPresetModal() {
    modal.classList.remove("hidden");
    loadPresets();
}



function setupForms() {
    // Campaign Form
    const formCampaign = document.getElementById("form-campaign");
    const fileInput = document.getElementById("file-input");
    const fileListContainer = document.getElementById("file-list-container");
    let selectedFiles = []; // Array of { id, file, email, status, progress }

    // File Input Change
    fileInput.addEventListener("change", (e) => {
        handleFiles(e.target.files);
        fileInput.value = ""; // reset to allow selecting same file again
    });

    function handleFiles(files) {
        Array.from(files).forEach(file => {
            // Generate a unique ID
            const id = Date.now() + Math.random().toString(36).substring(7);
            // Custom email logic: ..._Surname Name.ext -> name.surname@gmail.com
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
                // Fallback to old logic if pattern not found
                const base = file.name.replace(/\.[^/.]+$/, "");
                email = `${base}@${configuredDomain}`;
            }

            selectedFiles.push({
                id,
                file,
                email,
                status: 'pending',
                progress: 0
            });
        });
        renderFileList();
    }

    window.removeFile = (id) => {
        selectedFiles = selectedFiles.filter(f => f.id !== id);
        renderFileList();
    };

    window.updateFileEmail = (id, newEmail) => {
        const f = selectedFiles.find(f => f.id === id);
        if (f) f.email = newEmail;
    };

    function renderFileList() {
        if (selectedFiles.length === 0) {
            fileListContainer.innerHTML = "";
            return;
        }

        // Build Table
        // Using style --progress for loading state
        const rows = selectedFiles.map(f => `
            <tr id="file-${f.id}" style="--progress: ${f.progress}%;">
                <td class="col-name">
                    <div class="file-name-wrapper">
                        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16" style="flex-shrink:0;">
                            <path d="M14 14V4.5L9.5 0H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2zM9.5 3A1.5 1.5 0 0 0 11 4.5h2V14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1h5.5v2z"/>
                        </svg>
                        <span title="${f.file.name}">${f.file.name}</span>
                        <small class="text-muted">(${(f.file.size / 1024).toFixed(1)} KB)</small>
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
            </tr>
        `).join("");

        fileListContainer.innerHTML = `
            <table class="file-list-table">
                <tbody>
                    ${rows}
                </tbody>
            </table>
        `;
    }

    formCampaign.addEventListener("submit", async (e) => {
        e.preventDefault();

        const subject = document.querySelector('input[name="subject"]').value;
        const ccEmails = document.querySelector('input[name="cc_emails"]').value;
        const body = quill.root.innerHTML;

        // Basic validation
        if (!subject || quill.getText().trim().length === 0) {
            alert("Uzupełnij temat i treść.");
            return;
        }

        if (selectedFiles.length === 0) {
            alert("Dodaj przynajmniej jeden plik.");
            return;
        }

        const formData = new FormData();
        formData.append("subject", subject);
        formData.append("cc_emails", ccEmails);
        formData.append("body", body);

        const fileEmails = {};
        selectedFiles.forEach(f => {
            formData.append("files", f.file);
            fileEmails[f.file.name] = f.email;
            updateFileStatus(f.id, "uploading", 10);
        });

        formData.append("file_emails", JSON.stringify(fileEmails));

        try {
            // Because fetch doesn't report granular upload progress easily, 
            // we'll just set it to 'uploading' 50% then 'done'.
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
            // alert(`Zlecono wysyłanie! Zakolejkowano: ${data.created_jobs}, Pominięto: ${data.skipped_jobs}`);

            // Save CC to history
            if (ccEmails) saveCCHistory(ccEmails);

            // Switch to details view
            switchView("campaignDetails");
            loadCampaignDetails(data.campaign_id);

            // Clear form
            selectedFiles = [];
            renderFileList();
            document.querySelector('input[name="subject"]').value = "";
            document.querySelector('input[name="cc_emails"]').value = "";
            quill.setContents([]);
        } catch (err) {
            console.error(err);
            alert("Błąd podczas wysyłania: " + err.message);
        }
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
            row.classList.add('done'); // Could change color green
        }
    }

    // History Search

    document.getElementById("btn-save-preset").addEventListener("click", openSaveModal);
    document.getElementById("btn-load-preset").addEventListener("click", openPresetModal);
}

let currentCampaignId = null;

function setupCampaignDetails() {
    document.getElementById("btn-refresh-campaign").onclick = () => {
        if (currentCampaignId) loadCampaignDetails(currentCampaignId);
    };
}

async function loadCampaignDetails(id) {
    currentCampaignId = id;

    // Clear previous state only if it's a fresh load (not a background update)
    // We can rely on whether updateCampaignInterval is set or we can just always clear if we are starting polling
    // But better UX: if this is called from switchView, clear. If from interval, don't clear.
    // However, simplest logic: always clear initially if we are switching to it.
    // The interval will just call 'fetch' part.

    // Let's split this. internalLoadCampaignDetails that doesn't clear UI

    if (updateCampaignInterval) clearInterval(updateCampaignInterval);
    updateCampaignInterval = setInterval(() => internalLoadCampaignDetails(id), 2000);

    // Initial load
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

        const { campaign, jobs } = data; // jobs is array

        document.getElementById("campaign-detail-subject").innerText = campaign.subject;
        document.getElementById("campaign-detail-body").innerHTML = campaign.body;

        // Calculate stats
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

        // Count all sent jobs
        const totalSent = campaigns.reduce((acc, c) => acc + (c.sent_jobs || 0), 0);

        // Calculate saved seconds (20s per email)
        totalSavedSeconds = totalSent * 20;

        // Save to variable/storage as requested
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
el.innerText = text;


// CC History Functions
function setupCCHistory() {
    const datalist = document.getElementById("cc-history");
    if (!datalist) return;

    const history = JSON.parse(localStorage.getItem("cc_history") || "[]");

    // Sort by most recently used (although simple array push puts new at end, we might want to reverse)
    // Let's just show all unique ones.
    datalist.innerHTML = history.map(email => `<option value="${email}">`).join("");
}

function saveCCHistory(newEmailStr) {
    if (!newEmailStr) return;

    // Split by comma in case user typed multiple matching ones manually, 
    // but usually user types one string. 
    // We treat the whole string as one "entry" if it's a combo, 
    // OR we can split and save individual emails. 
    // The requirement says "proponowało w postaci listy". 
    // Often CC is a specific group. Let's save the *string* entered if it's not too long, 
    // or better, split and save unique emails?
    // If user types "a@b.com, c@d.com", next time they might want just "a@b.com".
    // Let's save the exact string they typed as a "preset" AND individual emails? 
    // Simplest approach: Save the exact string as a suggestion.

    let history = JSON.parse(localStorage.getItem("cc_history") || "[]");

    // Remove if exists to push to top
    history = history.filter(e => e !== newEmailStr);
    history.unshift(newEmailStr);

    // Limit to 20
    if (history.length > 20) history = history.slice(0, 20);

    localStorage.setItem("cc_history", JSON.stringify(history));
    setupCCHistory(); // refresh datalist
}
