const API_URL = "http://localhost:8080/api";

// State
let quill;
let currentView = "newCampaign";

// DOM Elements
const views = {
    dashboard: document.getElementById("view-dashboard"),
    newCampaign: document.getElementById("view-new-campaign"),
    history: document.getElementById("view-history"),
};

const navItems = document.querySelectorAll(".nav-item");

// Init
document.addEventListener("DOMContentLoaded", () => {
    initQuill();
    setupNavigation();
    switchView("newCampaign");
    // loadPresets();
    setupForms();

    // Init Modal references
    modal = document.getElementById("preset-modal");
    presetList = document.getElementById("preset-list");
    const closeModal = document.querySelector(".close-modal");
    if (closeModal) {
        closeModal.onclick = () => modal.classList.add("hidden");
    }
    window.onclick = (e) => {
        if (e.target == modal) modal.classList.add("hidden");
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

    if (viewName === "dashboard") loadDashboard();
    // if (viewName === "newCampaign") loadPresets();
}

async function loadDashboard() {
    try {
        const res = await fetch(`${API_URL}/campaigns`);
        const campaigns = await res.json();

        const tbody = document.querySelector("#campaigns-table tbody");
        tbody.innerHTML = campaigns.map(c => `
      <tr>
        <td>${c.id}</td>
        <td>${c.subject}</td>
        <td>${new Date(c.created_at).toLocaleString()}</td>
        <td><span class="badge badge-success">${c.sent_jobs}</span></td>
        <td><span class="badge badge-failed">${c.failed_jobs}</span></td>
        <td>${c.total_jobs}</td>
      </tr>
    `).join("");
    } catch (err) {
        console.error("Failed to load campaigns", err);
    }
}

const modal = document.getElementById("preset-modal");
const presetList = document.getElementById("preset-list");
const closeModal = document.querySelector(".close-modal");

closeModal.onclick = () => modal.classList.add("hidden");
window.onclick = (e) => {
    if (e.target == modal) modal.classList.add("hidden");
    if (saveModal && e.target == saveModal) saveModal.classList.add("hidden");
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
                    <strong>${p.name}</strong><br/>
                    <small>${p.subject}</small>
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

async function searchHistory() {
    const email = document.getElementById("history-search").value;
    if (!email) return;

    try {
        const res = await fetch(`${API_URL}/history?email=${encodeURIComponent(email)}`);
        const jobs = await res.json();

        const tbody = document.querySelector("#history-table tbody");
        if (jobs.length === 0) {
            tbody.innerHTML = '<tr><td colspan="5" style="text-align:center">Brak wyników</td></tr>';
            return;
        }

        tbody.innerHTML = jobs.map(j => `
      <tr>
        <td>${j.id}</td>
        <td>${j.subject}</td>
        <td>
          <span class="badge badge-${j.status === 'sent' ? 'success' : (j.status === 'failed' ? 'failed' : 'pending')}">
            ${j.status}
          </span>
        </td>
        <td>${j.sent_at ? new Date(j.sent_at).toLocaleString() : '-'}</td>
        <td>${new Date(j.created_at).toLocaleString()}</td>
      </tr>
    `).join("");
    } catch (err) {
        console.error("Search failed", err);
    }
}

function setupForms() {
    // Campaign Form
    document.getElementById("form-campaign").addEventListener("submit", async (e) => {
        e.preventDefault();
        const btn = e.target.querySelector('button[type="submit"]');
        btn.disabled = true;
        btn.textContent = "Wysyłanie...";

        const fd = new FormData(e.target);
        fd.append("body", quill.root.innerHTML);

        try {
            const res = await fetch(`${API_URL}/email-job`, { method: "POST", body: fd });
            const data = await res.json();
            alert(`Kampania utworzona! ID: ${data.campaign_id}, Utworzono: ${data.created_jobs}, Pominięto: ${data.skipped_jobs}`);
            e.target.reset();
            quill.setContents([]);
            switchView("dashboard");
        } catch (err) {
            alert("Wystąpił błąd podczas tworzenia kampanii.");
            console.error(err);
        } finally {
            btn.disabled = false;
            btn.textContent = "Wyślij Kampanię";
        }
    });

    // History Search
    // History Search
    document.getElementById("btn-search").addEventListener("click", searchHistory);
    document.getElementById("btn-save-preset").addEventListener("click", openSaveModal);
    document.getElementById("btn-load-preset").addEventListener("click", openPresetModal);
}
